import { projectPmcSections } from './pmc-sections.mjs';
import { findWordingEvidence } from './passage-link.mjs';
import { arxivId, doiFromUrl, pmcIdFromUrl } from './paper-identifiers.mjs';
/**
 * @fileoverview Explicit external reader for bear_read.
 *
 * Primary zero-cost paths: PMC / Europe PMC JATS XML & HTML, arXiv PDFs, and
 * OpenAlex-listed open PDF copies. When the user optionally configures
 * BEAR_FIRECRAWL_API_KEY, falls back to Firecrawl (/v2/scrape, markdown +
 * onlyMainContent) on public HTTPS article URLs while rejecting paywall/login stubs.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { validateParseArtifact } from '../src/core/corpus-schema.mjs';
import { normalizeDoi, selectCorpusPassages } from '../src/search/corpus-query.mjs';
import { extractEmbeddedIdentifiers } from '../src/search/parallel-mcp.mjs';
import { isSafeHttpsArticleUrl, scrapeViaFirecrawl } from './firecrawl-reader.mjs';

const OPENALEX = 'https://api.openalex.org/works/https://doi.org/';
const EUROPE_PMC_METADATA = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search';
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 32 * 1024 * 1024;
const MAX_PARSE_CHARS = 400_000;
const SESSION_META_TTL_MS = 15 * 60_000;
const DISK_CACHE_VERSION = 1;

const digest = value => createHash('sha256').update(value).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : null;

const openAlexEmail = () => (process.env.BEAR_POLITE_CONTACT || process.env.BEAR_CONTACT_EMAIL || '').trim();
const openAlexKey = () => (process.env.BEAR_OPENALEX_API_KEYS || process.env.OPENALEX_API_KEYS || process.env.OPENALEX_API_KEY || '').split(',')[0]?.trim() || '';

const metadataInflight = new Map();
const requestFlightIds = new WeakMap();
let nextRequestFlightId = 1;
function requestFlightTag(req) {
  if (!req || req === fetch) return 'default';
  let id = requestFlightIds.get(req);
  if (!id) { id = nextRequestFlightId++; requestFlightIds.set(req, id); }
  return `custom_${id}`;
}

function singleflightMetadata(flightKey, fetcher, signal) {
  let entry = metadataInflight.get(flightKey);
  if (!entry) {
    const ctrl = new AbortController();
    entry = {
      refs: 0,
      ctrl,
      promise: Promise.resolve().then(() => fetcher(ctrl.signal)).finally(() => {
        if (metadataInflight.get(flightKey) === entry) metadataInflight.delete(flightKey);
      }),
    };
    metadataInflight.set(flightKey, entry);
  }
  entry.refs += 1;
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      entry.refs = Math.max(0, entry.refs - 1);
      if (entry.refs === 0) entry.ctrl.abort();
      rejectPromise(signal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      val => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.refs = Math.max(0, entry.refs - 1);
        resolvePromise(val);
      },
      err => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.refs = Math.max(0, entry.refs - 1);
        rejectPromise(err);
      },
    );
  });
}

function failure(status, code, message, degradations = []) {
  return {
    ok: true, status, source: null, passages: [], anchors: [], candidates: [], next: null,
    cache: { hit: false, source_verified_by: null, parser: null, artifact_sha256: null },
    degradations: degradations.length ? degradations : [{ capability: 'read.external', reason_code: code, impact: bounded(message, 600) ?? code, retryable: false }],
    evidence_cards: [],
  };
}

function abstractFallback(source, code, message, args) {
  const hasAbstract = typeof source?.abstract === 'string' && source.abstract.trim().length > 0;
  const result = {
    ...failure(hasAbstract ? 'abstract_only' : 'unavailable', code, message),
    source: { ...source, document_url: source.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${source.pmid}/` : source.url, read_scope: hasAbstract ? 'abstract_only' : 'unavailable' },
  };
  if (hasAbstract && args.query && !args.quote) {
    result.passages = findWordingEvidence(source.abstract, args).map(p => ({ ...p, read_scope: 'abstract_only' }));
    if (!result.passages.length) return { ...result, status: 'not_found' };
    return result;
  }
  if (hasAbstract) {
    result.passages = [{ passage_id: `${source.source_id}:abstract`, text: source.abstract.slice(0, args.max_chars ?? 6_000), start: null, end: null, offset_unit: 'utf16', pdf_page: null, pdf_page_end: null, block_ids: [], context_before: '', context_after: '', candidate_only: false, read_scope: 'abstract_only' }];
  }
  return result;
}

async function readMetadata(url, signal, request, html = false, extraHeaders = {}) {
  const response = await request(url, { signal, redirect: 'error', headers: { accept: html ? 'text/html' : 'application/json', ...extraHeaders } });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error(`OA metadata HTTP ${response.status}`), {
      code: response.status === 429 ? 'OA_RATE_LIMITED' : 'OA_METADATA_HTTP_ERROR',
      httpStatus: response.status,
    });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_METADATA_BYTES) {
      await response.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error('OA metadata exceeds byte limit'), { code: 'OA_METADATA_TOO_LARGE' });
    }
    chunks.push(Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks).toString('utf8');
  return html ? body : JSON.parse(body);
}

async function readOpenAlexMetadata(doi, signal, request) {
  const mailto = openAlexEmail();
  const key = openAlexKey();
  const baseUrl = `${OPENALEX}${encodeURIComponent(doi)}${mailto ? `?mailto=${encodeURIComponent(mailto)}` : ''}`;
  if (key) {
    try {
      return await readMetadata(baseUrl, signal, request, false, { authorization: `Bearer ${key}` });
    } catch (err) {
      if (signal?.aborted || ![401, 402, 403].includes(err?.httpStatus)) throw err;
    }
  }
  return readMetadata(baseUrl, signal, request, false);
}

function abstractFromIndex(index) {
  if (!index?.abstract_inverted_index) return null;
  const words = [];
  for (const [word, offsets] of Object.entries(index.abstract_inverted_index)) {
    if (!Array.isArray(offsets)) continue;
    for (const offset of offsets) if (Number.isSafeInteger(offset) && offset >= 0 && offset < 50_000) words[offset] = word;
  }
  return words.filter(Boolean).join(' ').slice(0, 20_000) || null;
}

function stripMarkup(value) {
  return typeof value === 'string' ? value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : null;
}

async function readEuropePmcMetadata(pmcid, signal, request) {
  const url = `${EUROPE_PMC_METADATA}?query=${encodeURIComponent(`PMCID:${pmcid}`)}&format=json&resultType=core`;
  const payload = await readMetadata(url, signal, request);
  const row = payload?.resultList?.result?.find(item => String(item?.pmcid ?? '').toUpperCase() === pmcid);
  if (!row) return null;
  return {
    title: bounded(stripMarkup(row.title), 1_000),
    authors: typeof row.authorString === 'string' ? row.authorString.split(',').map(name => name.trim()).filter(Boolean).slice(0, 50) : [],
    year: Number.isSafeInteger(Number(row.pubYear)) ? Number(row.pubYear) : null,
    doi: normalizeDoi(row.doi),
    pmid: row.pmid ? String(row.pmid) : null,
    pmcid,
    abstract: bounded(stripMarkup(row.abstractText), 20_000),
    open_access: row.isOpenAccess === 'Y',
    pdf_url: row.isOpenAccess === 'Y' ? `https://europepmc.org/articles/${pmcid}?pdf=render` : null,
  };
}

async function readPmcMetadata(pmcid, signal, request) {
  try {
    const record = await readEuropePmcMetadata(pmcid, AbortSignal.any([signal, AbortSignal.timeout(6000)]), request);
    if (record) return record;
  } catch (error) { if (signal.aborted) throw error; }
  const html = await readMetadata(`https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`, signal, request, true);
  const { extractHtmlHeadIdentifiers } = await import('../src/search/html-evidence.mjs');
  const [doi] = extractHtmlHeadIdentifiers(html).dois;
  if (!doi) return null;
  const record = sourceFromMetadata(await readOpenAlexMetadata(doi, signal, request), doi);
  return record.pmcid === pmcid ? record : null;
}

function sourceFromMetadata(metadata, doi) {
  const locations = Array.isArray(metadata?.locations) ? metadata.locations : [];
  const best = metadata?.best_oa_location && isObject(metadata.best_oa_location) ? metadata.best_oa_location : null;
  const candidates = [best, ...locations].filter(Boolean);
  const pdfUrls = [...new Set(candidates.filter(row => row?.is_oa === true && typeof row.pdf_url === 'string').map(row => row.pdf_url))].slice(0, 3);
  const landing = candidates.find(row => row?.is_oa === true && typeof row?.landing_page_url === 'string')
    ?? candidates.find(row => typeof row?.landing_page_url === 'string');
  return {
    source_id: `ext_${digest(`${doi ?? ''}\n${metadata?.id ?? ''}`).slice(0, 32)}`,
    title: bounded(metadata?.title, 1_000),
    authors: Array.isArray(metadata?.authorships) ? metadata.authorships.slice(0, 50).map(row => row?.author?.display_name).filter(Boolean) : [],
    year: Number.isSafeInteger(metadata?.publication_year) ? metadata?.publication_year : null,
    doi: normalizeDoi(doi ?? metadata?.doi),
    url: `https://doi.org/${normalizeDoi(doi ?? metadata?.doi) ?? ''}`,
    abstract: abstractFromIndex(metadata),
    open_access: metadata?.open_access?.is_oa === true,
    pdf_url: pdfUrls[0] ?? null, pdf_urls: pdfUrls,
    landing_page_url: landing?.landing_page_url ?? null,
    pmid: String(metadata?.ids?.pmid ?? '').replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\//, '').replace(/\/$/, '') || null,
    pmcid: String(metadata?.ids?.pmcid ?? '').match(/PMC\d+/i)?.[0]?.toUpperCase() ?? pmcIdFromUrl(metadata?.ids?.pmcid) ?? candidates.map(row => pmcIdFromUrl(row?.landing_page_url)).find(Boolean) ?? null,
  };
}

async function atomicWriteJson(filePath, payload) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  try { await rename(tmp, filePath); } catch (err) { await rm(tmp, { force: true }).catch(() => {}); throw err; }
}

function dehydrateArtifact(artifact) {
  if (!isObject(artifact)) return null;
  if (Array.isArray(artifact.pages) && Array.isArray(artifact.blocks)) {
    return {
      version: DISK_CACHE_VERSION,
      kind: 'pdf',
      schema_version: artifact.schema_version ?? 1,
      doc_id: artifact.doc_id,
      source_id: artifact.source_id,
      source_sha256: artifact.source_sha256,
      text_sha256: artifact.text_sha256,
      parser: artifact.parser,
      page_count: artifact.page_count,
      full_text: artifact.full_text,
      pages: artifact.pages.map(({ text: _t, ...rest }) => rest),
      blocks: artifact.blocks.map(({ text: _t, ...rest }) => rest),
      warnings: artifact.warnings ?? [],
      truncated: Boolean(artifact.truncated),
    };
  }
  return {
    version: DISK_CACHE_VERSION,
    kind: 'markup',
    full_text: artifact.full_text,
    text_sha256: artifact.text_sha256,
    source_sha256: artifact.source_sha256,
    parser: artifact.parser,
    ...(Array.isArray(artifact.sections) ? { sections: artifact.sections } : {}),
    ...(Array.isArray(artifact.table_locations) ? { table_locations: artifact.table_locations } : {}),
  };
}

function hydrateArtifact(disk) {
  if (!isObject(disk) || disk.version !== DISK_CACHE_VERSION || typeof disk.full_text !== 'string') return null;
  const fullText = disk.full_text;
  if (disk.kind === 'pdf' && Array.isArray(disk.pages) && Array.isArray(disk.blocks)) {
    const hydrated = {
      schema_version: disk.schema_version ?? 1,
      doc_id: disk.doc_id,
      source_id: disk.source_id,
      source_sha256: disk.source_sha256,
      text_sha256: disk.text_sha256,
      parser: disk.parser,
      page_count: disk.page_count,
      full_text: fullText,
      pages: disk.pages.map(p => ({ ...p, printed_page: p.printed_page !== undefined ? p.printed_page : null, text: fullText.slice(p.start, p.end) })),
      blocks: disk.blocks.map(b => ({ ...b, text: fullText.slice(b.start, b.end) })),
      warnings: Array.isArray(disk.warnings) ? disk.warnings : [],
      truncated: Boolean(disk.truncated),
    };
    return validateParseArtifact(hydrated).ok ? hydrated : null;
  }
  if (disk.kind === 'markup') {
    return {
      full_text: fullText,
      text_sha256: disk.text_sha256,
      source_sha256: disk.source_sha256,
      parser: disk.parser,
      ...(Array.isArray(disk.sections) ? { sections: disk.sections } : {}),
      ...(Array.isArray(disk.table_locations) ? { table_locations: disk.table_locations } : {}),
    };
  }
  return null;
}

function selectText(text, args) {
  if (typeof args.quote === 'string' && args.quote) {
    const start = text.indexOf(args.quote);
    if (start < 0) return { passages: [], quote_not_found: true };
    return { passages: [{ text: args.quote, start, end: start + args.quote.length }] };
  }
  if (Number.isSafeInteger(args.offset)) {
    if (args.offset >= text.length) return { passages: [], offset_out_of_range: true };
    const end = Math.min(text.length, args.offset + (args.max_chars ?? 6_000));
    return { passages: [{ text: text.slice(args.offset, end), start: args.offset, end }], next: end < text.length ? end : null };
  }
  const end = Math.min(text.length, args.max_chars ?? 6_000);
  return { passages: text.length ? [{ text: text.slice(0, end), start: 0, end }] : [], next: end < text.length ? end : null };
}

function textResult({ source, text, artifact, args, cacheHit }) {
  if (!text) return { ...failure('unavailable', 'OA_NO_TEXT', 'The OA source has no extractable text; its abstract may still be available'), source: { ...source, read_scope: 'abstract_only' }, status: source.abstract ? 'abstract_only' : 'unavailable', abstract: source.abstract };
  const artifactSha = source.artifact_sha256 ?? artifact?.artifact_sha256 ?? (artifact ? digest(JSON.stringify(artifact)) : null);
  const cache = { hit: cacheHit, source_verified_by: 'sha256', parser: artifact?.parser ?? null, artifact_sha256: artifactSha };
  const hasPagesArg = Array.isArray(args.pages) ? args.pages.length > 0 : Boolean(args.pages);
  const isPaginated = Array.isArray(artifact?.pages);
  const unpaginatedPageDeg = {
    capability: 'read.external',
    reason_code: 'OA_PAGE_UNVERIFIED_NON_PAGINATED',
    impact: 'This OA full text (HTML/JATS XML/Markdown) has no physical pagination; matched passages were searched across full text without page verification',
    retryable: false,
  };

  if (args.query && !args.quote) {
    const queryArgs = hasPagesArg && !isPaginated ? { ...args, pages: undefined } : args;
    const passages = findWordingEvidence(text, queryArgs, artifact?.pages ?? artifact?.sections);
    if (hasPagesArg && !isPaginated) {
      return {
        ok: true,
        status: passages.length ? 'partial' : 'not_found',
        page_verified: false,
        source: { ...source, read_scope: 'full_text' },
        passages,
        anchors: [],
        candidates: [],
        next: null,
        cache,
        artifact,
        evidence_cards: [],
        degradations: [unpaginatedPageDeg],
      };
    }
    return { ok: true, status: passages.length ? 'ready' : 'not_found', source: { ...source, read_scope: 'full_text' },
      passages, anchors: [], candidates: [], next: null, cache, artifact, evidence_cards: [], degradations: [] };
  }
  if (isPaginated && Array.isArray(artifact?.blocks)) {
    const selected = selectCorpusPassages(artifact, {
      query: args.query, quote: args.quote, offset: args.offset, pages: args.pages,
      maxChars: args.max_chars ?? 6_000, contextChars: args.context_chars ?? 200,
      source_id: source.source_id, artifact_sha256: artifactSha,
    });
    if (!selected.passages.length) {
      const status = args.quote ? 'quote_not_found' : args.pages ? 'page_unavailable' : 'not_found';
      return { ...failure(status, status.toUpperCase(), 'The requested passage was not found in the OA full text'), source: { ...source, read_scope: 'full_text' }, cache };
    }
    return {
      ok: true, status: selected.next !== null || selected.truncated ? 'partial' : 'ready',
      source: { ...source, read_scope: 'full_text' }, passages: selected.passages,
      anchors: selected.anchors, candidates: [], next: selected.next ?? null,
      cache, artifact, evidence_cards: [], degradations: [],
    };
  }
  if (hasPagesArg && !args.quote) {
    return { ...failure('page_unavailable', 'OA_PAGE_UNAVAILABLE', 'This OA full text (JATS XML/HTML/Markdown) has no physical pagination; read it with query, quote, or offset instead of page numbers'), source: { ...source, read_scope: 'full_text' }, cache };
  }
  const selected = selectText(text, args);
  if (selected.quote_not_found) return { ...failure('quote_not_found', 'OA_QUOTE_NOT_FOUND', 'The requested quote was not found in the OA full text'), source };
  if (selected.offset_out_of_range) return { ...failure('offset_out_of_range', 'OA_OFFSET_OUT_OF_RANGE', 'The requested offset is outside the OA full text'), source };
  const passages = selected.passages.map((passage, index) => {
    const beforeStart = Math.max(0, passage.start - (args.context_chars ?? 200));
    const afterEnd = Math.min(text.length, passage.end + (args.context_chars ?? 200));
    const sec = artifact?.sections?.find(s => s.start <= passage.start && s.end > passage.start);
    return {
      ...passage,
      section: sec?.title ?? sec?.id,
      ...(sec?.title && sec?.id ? { html_anchor: sec.id } : {}),
      passage_id: `${source.source_id}:${index}`, offset_unit: 'utf16',
      pdf_page: null, pdf_page_end: null, block_ids: [],
      context_before: text.slice(beforeStart, passage.start), context_after: text.slice(passage.end, afterEnd),
      candidate_only: false,
    };
  });
  const anchors = passages.map(passage => ({
    source_id: source.source_id, source_sha256: source.source_sha256 ?? artifact?.source_sha256 ?? null,
    artifact_sha256: artifactSha, method: 'exact', overlap: 1,
    start: passage.start, end: passage.end, offset_unit: 'utf16',
    pdf_page: null, pdf_page_end: null, printed_page: null, block_id: null,
    page_start: null, page_end: null, bbox: null,
    context_before: passage.context_before, context_after: passage.context_after,
  }));
  const partialFromPages = hasPagesArg && !isPaginated;
  return {
    ok: true,
    status: partialFromPages || selected.next != null ? 'partial' : 'ready',
    ...(partialFromPages ? { page_verified: false } : {}),
    source: { ...source, read_scope: 'full_text' },
    passages, anchors, candidates: [], next: selected.next ?? null,
    cache, artifact, evidence_cards: [],
    degradations: partialFromPages ? [unpaginatedPageDeg] : [],
  };
}

async function acquireListedCopy(candidates, { acquire, directory, request, signal }) {
  let lastError;
  for (let pdfUrl of candidates) {
    const pdfArxiv = arxivId(pdfUrl);
    if (pdfArxiv) {
      pdfUrl = 'https://arxiv.org/pdf/' + pdfArxiv;
      if (!/v\d+$/i.test(pdfArxiv)) {
        try {
          const html = await readMetadata('https://arxiv.org/abs/' + pdfArxiv, AbortSignal.any([signal, AbortSignal.timeout(6000)]), request, true);
          const history = html.match(/class=["']submission-history["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? '';
          const versions = [...history.matchAll(/\[v(\d+)\]/g)].map(m => Number(m[1]));
          if (versions.length) pdfUrl += 'v' + Math.max(...versions);
        } catch (error) { if (signal.aborted) throw error; }
      }
    }
    try {
      const attempt = candidates.length > 1 ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : signal;
      const acquired = await acquire(pdfUrl, directory, attempt, MAX_PDF_BYTES, { request, maxChars: MAX_PARSE_CHARS });
      return { acquired, pdfUrl, pdfArxiv };
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

async function readPmcBody(source, { fetchXml, signal, request }) {
  const documentUrl = `https://pmc.ncbi.nlm.nih.gov/articles/${source.pmcid}/`;
  try {
    const xml = await fetchXml(source, { signal, request, contactEmail: openAlexEmail() });
    if (xml?.text) {
      return {
        text: xml.text,
        sections: Array.isArray(xml.sections) && xml.sections.length ? xml.sections : undefined,
        table_locations: Array.isArray(xml.table_locations) && xml.table_locations.length ? xml.table_locations : undefined,
        parser: 'europepmc-jats',
        documentUrl,
      };
    }
  } catch (error) { if (signal.aborted) throw error; }
  if (source.doi) {
    try {
      const html = await readMetadata(documentUrl, AbortSignal.any([signal, AbortSignal.timeout(6500)]), request, true);
      const { extractHtmlHeadIdentifiers } = await import('../src/search/html-evidence.mjs');
      if (extractHtmlHeadIdentifiers(html).dois.includes(normalizeDoi(source.doi))) {
        const body = projectPmcSections(html);
        if (body) return { ...body, parser: 'pmc-html', documentUrl };
      }
    } catch (error) { if (signal.aborted) throw error; }
  }
  return null;
}

export function createOpenAccessReader({
  stateRoot,
  acquirePdf,
  fetchOpenArticle,
  parsePdfBytes,
  resolveFirecrawlKey = null,
  firecrawlBaseUrl = process.env.BEAR_FIRECRAWL_BASE_URL || 'https://api.firecrawl.dev',
  request = fetch,
} = {}) {
  const cache = new Map();
  const byKeyDir = stateRoot ? join(stateRoot, 'open-access', 'by-key') : null;
  const artifactsDir = stateRoot ? join(stateRoot, 'open-access', 'artifacts') : null;

  async function loadShardedCache(key) {
    if (!byKeyDir || !artifactsDir) return null;
    try {
      const keyFile = join(byKeyDir, `${digest(key)}.json`);
      const pointer = JSON.parse(await readFile(keyFile, 'utf8'));
      if (!pointer?.artifact_sha256 || !isObject(pointer.source)) return null;
      const artFile = join(artifactsDir, `${pointer.artifact_sha256}.json`);
      const diskArt = JSON.parse(await readFile(artFile, 'utf8'));
      const artifact = hydrateArtifact(diskArt);
      if (!artifact || typeof artifact.full_text !== 'string') return null;
      return { source: pointer.source, text: artifact.full_text, artifact };
    } catch {
      return null;
    }
  }

  async function saveShardedCache(key, { source, artifact }) {
    if (!byKeyDir || !artifactsDir || !source?.artifact_sha256) return;
    const dehydrated = dehydrateArtifact(artifact);
    if (!dehydrated) return;
    try {
      const artPath = join(artifactsDir, `${source.artifact_sha256}.json`);
      const keyPath = join(byKeyDir, `${digest(key)}.json`);
      await atomicWriteJson(artPath, dehydrated);
      const { text: _dropText, ...compactSource } = source;
      await atomicWriteJson(keyPath, {
        version: DISK_CACHE_VERSION,
        key,
        artifact_sha256: source.artifact_sha256,
        source_sha256: source.source_sha256 ?? null,
        source: compactSource,
        updated_at: new Date().toISOString(),
      });
    } catch { /* best-effort disk cache */ }
  }

  function rememberMemory(key, entry) {
    cache.delete(key);
    cache.set(key, { ...entry, metaVerifiedAt: Date.now() });
    if (cache.size > 16) cache.delete(cache.keys().next().value);
  }

  async function pdfModule() {
    const [acquisition, parser] = await Promise.all([import('../src/search/pdf-acquisition.mjs'), import('../src/search/corpus-pdf.mjs')]);
    return { acquirePdf: acquirePdf ?? acquisition.acquirePdf, parsePdfBytes: parsePdfBytes ?? parser.parsePdfBytes };
  }
  async function xmlModule() {
    if (fetchOpenArticle) return { fetchOpenArticle };
    return import('../src/search/public-literature.mjs');
  }
  async function currentFirecrawlKey() {
    if (typeof resolveFirecrawlKey !== 'function') return '';
    return String((await resolveFirecrawlKey()) || '').trim();
  }

  async function readOpenAccess(args = {}) {
    const timeoutSignal = AbortSignal.timeout(45_000);
    const signal = args.signal ? AbortSignal.any([args.signal, timeoutSignal]) : timeoutSignal;
    const firecrawlKey = await currentFirecrawlKey();
    const embeddedFromUrl = typeof args.url === 'string' && args.url.trim() ? extractEmbeddedIdentifiers(args.url) : {};
    const doi = normalizeDoi(args.doi ?? doiFromUrl(args.url) ?? (firecrawlKey ? embeddedFromUrl.doi : null));
    const pmcid = String(args.pmcid ?? '').toUpperCase() || pmcIdFromUrl(args.url);
    const arxiv = arxivId(args.url, doi);
    const directFirecrawlUrl = (!doi && !pmcid && !arxiv && firecrawlKey && isSafeHttpsArticleUrl(args.url))
      ? new URL(args.url.trim()).href
      : null;

    if (!doi && !pmcid && !arxiv && !directFirecrawlUrl) {
      return failure('unavailable', 'OA_SOURCE_NOT_IDENTIFIED', 'Only a DOI, arXiv paper or Europe PMC/PMC OA URL can be read unless BEAR_FIRECRAWL_API_KEY is configured for a public HTTPS article URL');
    }

    const key = arxiv ? `arxiv:${arxiv}` : (doi ?? pmcid ?? `url:${directFirecrawlUrl}`);
    const memHit = cache.get(key);
    if (memHit && Date.now() - memHit.metaVerifiedAt < SESSION_META_TTL_MS && (!args.check_doi || memHit.source?.doi === args.check_doi)) {
      if (!(memHit.artifact?.parser?.name === 'firecrawl-markdown' && !firecrawlKey)) {
        cache.delete(key);
        cache.set(key, memHit);
        return textResult({ source: memHit.source, text: memHit.text, artifact: memHit.artifact, args, cacheHit: true });
      }
    }

    let source = {
      source_id: `ext_${digest(`${doi ?? ''}\n${pmcid ?? ''}\n${directFirecrawlUrl ?? ''}`).slice(0, 32)}`,
      title: null,
      authors: [],
      year: null,
      doi,
      url: doi ? `https://doi.org/${doi}` : (directFirecrawlUrl ?? args.url),
      abstract: null,
      pmid: embeddedFromUrl.pmid ?? null,
      pmcid: pmcid || null,
    };
    const reqTag = requestFlightTag(request);
    if (arxiv) {
      const url = `https://arxiv.org/abs/${arxiv}`;
      if (args.check_doi) {
        let reported = [];
        try {
          const html = await singleflightMetadata(
            `${reqTag}:arxiv:${arxiv}`,
            sfSig => readMetadata(url, AbortSignal.any([sfSig, AbortSignal.timeout(6500)]), request, true),
            signal,
          );
          const { extractHtmlHeadIdentifiers } = await import('../src/search/html-evidence.mjs');
          reported = extractHtmlHeadIdentifiers(html).dois;
        } catch (error) { if (signal.aborted) throw error; }
        if (!reported.includes(args.check_doi)) {
          const explanation = reported.length ? 'The arXiv record lists ' + reported.join(', ') : 'No matching journal DOI could be verified from the arXiv record';
          return failure('needs_selection', 'OA_IDENTIFIERS_NOT_CONFIRMED', explanation + '. Select one paper identifier and retry.');
        }
        source.doi = args.check_doi;
      }
      source = { ...source, source_id: `ext_${digest(url).slice(0, 32)}`, url, open_access: true, pdf_url: `https://arxiv.org/pdf/${arxiv}` };
    } else if (doi) {
      try {
        const metadata = await singleflightMetadata(
          `${reqTag}:openalex:${doi}`,
          sfSig => readOpenAlexMetadata(doi, sfSig, request),
          signal,
        );
        source = sourceFromMetadata(metadata, doi);
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!pmcid && !firecrawlKey) {
          return { ...failure('unavailable', 'OA_METADATA_UNAVAILABLE', 'OA metadata could not be verified; no publisher or paywall URL was tried'), source };
        }
      }
    }
    if (!doi && pmcid) {
      try {
        const metadata = await singleflightMetadata(
          `${reqTag}:pmc:${pmcid}`,
          sfSig => readPmcMetadata(pmcid, sfSig, request),
          signal,
        );
        if (!metadata) return failure('unavailable', 'OA_METADATA_UNAVAILABLE', 'The PMC identifier could not be verified; no full-text URL was tried');
        if (args.check_doi && metadata.doi && normalizeDoi(metadata.doi) !== args.check_doi) {
          return failure('needs_selection', 'OA_IDENTIFIERS_NOT_CONFIRMED', `The PMC record (${pmcid}) lists DOI ${metadata.doi}, which does not match ${args.check_doi}. Select one paper identifier and retry.`);
        }
        source = { ...source, ...metadata };
      } catch (error) {
        if (signal?.aborted) throw error;
        return failure('unavailable', 'OA_METADATA_UNAVAILABLE', 'PMC access metadata could not be verified; no full-text URL was tried');
      }
    }

    if (source.open_access === false && !firecrawlKey) {
      cache.delete(key);
      return abstractFallback(source, 'OA_NOT_OPEN_ACCESS', 'No verified OA full text is available; only the supplied abstract may be used', args);
    }

    const allowCachedEntry = entry => {
      const isFc = entry?.artifact?.parser?.name === 'firecrawl-markdown';
      if (isFc && !firecrawlKey) return false;
      if (source.open_access === false && !isFc) return false;
      return true;
    };

    if (memHit && allowCachedEntry(memHit)) {
      const mergedSource = { ...memHit.source, ...source, open_access: memHit.source.open_access, document_url: memHit.source.document_url, read_scope: memHit.source.read_scope, extraction: memHit.source.extraction, source_sha256: memHit.source.source_sha256, artifact_sha256: memHit.source.artifact_sha256 };
      rememberMemory(key, { source: mergedSource, text: memHit.text, artifact: memHit.artifact });
      return textResult({ source: mergedSource, text: memHit.text, artifact: memHit.artifact, args, cacheHit: true });
    }

    const diskHit = await loadShardedCache(key);
    if (diskHit && allowCachedEntry(diskHit)) {
      const mergedSource = { ...diskHit.source, ...source, open_access: diskHit.source.open_access, document_url: diskHit.source.document_url, read_scope: diskHit.source.read_scope, extraction: diskHit.source.extraction, source_sha256: diskHit.source.source_sha256, artifact_sha256: diskHit.source.artifact_sha256 };
      rememberMemory(key, { source: mergedSource, text: diskHit.text, artifact: diskHit.artifact });
      return textResult({ source: mergedSource, text: diskHit.text, artifact: diskHit.artifact, args, cacheHit: true });
    }

    if ((source.pmcid || pmcid) && source.open_access !== false) {
      try {
        const { fetchOpenArticle: fetchXml } = await xmlModule();
        const body = await readPmcBody({ ...source, pmcid: source.pmcid ?? pmcid }, { fetchXml, signal, request });
        const text = body?.text;
        if (text) {
          const textHash = digest(text);
          const artifact = {
            full_text: text,
            ...(body.sections ? { sections: body.sections } : {}),
            ...(body.table_locations ? { table_locations: body.table_locations } : {}),
            text_sha256: textHash,
            source_sha256: textHash,
            parser: { name: body.parser, version: 'v1', options_sha256: null },
          };
          const artifactSha = digest(JSON.stringify(artifact));
          artifact.artifact_sha256 = artifactSha;
          const sourceValue = { ...source, read_scope: 'full_text', extraction: 'html', document_url: body.documentUrl, source_sha256: textHash, artifact_sha256: artifactSha };
          const result = textResult({ source: sourceValue, text, artifact, args, cacheHit: false });
          rememberMemory(key, { source: sourceValue, text, artifact });
          await saveShardedCache(key, { source: sourceValue, artifact });
          return result;
        }
      } catch (error) { if (signal?.aborted) throw error; }
    }

    let pdfFailCode = source.open_access === false ? 'OA_NOT_OPEN_ACCESS' : 'OA_FULLTEXT_UNAVAILABLE';
    if ((source.pdf_url || source.pdf_urls?.length || source.pmcid || pmcid) && source.open_access !== false) {
      try {
        const { acquirePdf: acquire, parsePdfBytes: parse } = await pdfModule();
        const directory = join(stateRoot, 'open-access');
        const candidates = source.pdf_urls?.length ? source.pdf_urls : [source.pdf_url ?? `https://europepmc.org/articles/${source.pmcid ?? pmcid}?pdf=render`];
        const { acquired, pdfUrl, pdfArxiv } = await acquireListedCopy(candidates, { acquire, directory, request, signal });
        const rawArtifact = (acquired._parsed && !acquired._parsed.truncated)
          ? acquired._parsed
          : await parse(await readFile(acquired.path), { signal, maxPages: 200, maxChars: MAX_PARSE_CHARS });
        const normalizedPages = Array.isArray(rawArtifact.pages)
          ? rawArtifact.pages.map(p => ({ ...p, printed_page: p.printed_page !== undefined ? p.printed_page : null }))
          : rawArtifact.pages;
        const fullArtifact = { ...rawArtifact, pages: normalizedPages, schema_version: 1, doc_id: source.source_id, source_id: source.source_id, source_sha256: acquired.sha256 };
        const artifactSha = digest(JSON.stringify(fullArtifact));
        let documentUrl = pdfUrl;
        if (pdfArxiv && !/v\d+$/i.test(pdfUrl)) {
          const stamp = [...fullArtifact.full_text.matchAll(/arXiv:\s*([^\s]+?v\d+)\b/gi)].map(m => m[1]).find(id => id.replace(/v\d+$/i, '') === pdfArxiv);
          documentUrl = stamp ? 'https://arxiv.org/pdf/' + stamp : null;
        }
        const sourceValue = { ...source, document_url: documentUrl, read_scope: 'full_text', source_sha256: acquired.sha256, extraction: 'pdf', artifact_sha256: artifactSha };
        const result = textResult({
          source: sourceValue,
          text: fullArtifact.full_text, artifact: fullArtifact, args, cacheHit: false,
        });
        rememberMemory(key, { source: sourceValue, text: fullArtifact.full_text, artifact: fullArtifact });
        await saveShardedCache(key, { source: sourceValue, artifact: fullArtifact });
        return result;
      } catch (error) {
        if (signal?.aborted) throw error;
        pdfFailCode = /too large|byte limit/i.test(String(error?.message)) ? 'OA_PDF_TOO_LARGE' : 'OA_PDF_UNAVAILABLE';
      }
    }

    if (firecrawlKey) {
      const fcCandidates = [...new Set([
        directFirecrawlUrl,
        typeof args.url === 'string' && isSafeHttpsArticleUrl(args.url) ? new URL(args.url.trim()).href : null,
        typeof source.landing_page_url === 'string' && isSafeHttpsArticleUrl(source.landing_page_url) ? source.landing_page_url : null,
        doi ? `https://doi.org/${doi}` : null,
      ].filter(Boolean))];
      if (fcCandidates.length > 0) {
        const fc = await scrapeViaFirecrawl(fcCandidates, {
          firecrawlKey,
          firecrawlBaseUrl,
          signal,
          request,
          abstractLen: typeof source.abstract === 'string' ? source.abstract.length : 0,
        });
        if (fc.ok && fc.text) {
          const textHash = digest(fc.text);
          const artifact = {
            full_text: fc.text,
            ...(fc.sections.length ? { sections: fc.sections } : {}),
            text_sha256: textHash,
            source_sha256: textHash,
            parser: { name: 'firecrawl-markdown', version: 'v2', options_sha256: null },
          };
          const artifactSha = digest(JSON.stringify(artifact));
          artifact.artifact_sha256 = artifactSha;
          const sourceValue = {
            ...source,
            title: source.title ?? fc.title,
            open_access: source.open_access === false ? null : source.open_access,
            read_scope: 'full_text',
            extraction: 'html',
            document_url: fc.documentUrl,
            source_sha256: textHash,
            artifact_sha256: artifactSha,
          };
          const result = textResult({ source: sourceValue, text: fc.text, artifact, args, cacheHit: false });
          rememberMemory(key, { source: sourceValue, text: fc.text, artifact });
          await saveShardedCache(key, { source: sourceValue, artifact });
          return result;
        }
        pdfFailCode = fc.code || pdfFailCode;
      }
    }

    return abstractFallback(source, pdfFailCode, 'No verified full text could be extracted; only the supplied abstract is available', args);
  }
  return { readOpenAccess, dispose() { cache.clear(); } };
}
