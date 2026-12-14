import { projectPmcSections } from './pmc-sections.mjs';
import { findWordingEvidence } from './passage-link.mjs';
import { arxivId, doiFromUrl } from './paper-identifiers.mjs';
/**
 * @fileoverview Explicit external OA reader for bear_read.
 *
 * DOI lookups use the public OpenAlex record. Full text is obtained only from a
 * listed open PDF for the DOI, or from verified open PMC full text
 * for a known PMCID. Arbitrary publisher URLs are not fetched and paywalls are
 * never probed, redirected around, or retried with credentials.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeDoi } from '../src/search/corpus-query.mjs';
import { selectCorpusPassages } from '../src/search/corpus-query.mjs';

const OPENALEX = 'https://api.openalex.org/works/https://doi.org/';
const EUROPE_PMC_METADATA = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search';
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 32 * 1024 * 1024;
const MAX_PARSE_CHARS = 400_000;
const digest = value => createHash('sha256').update(value).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : null;

function failure(status, code, message, degradations = []) {
  return {
    ok: true, status, source: null, passages: [], anchors: [], candidates: [], next: null,
    cache: { hit: false, source_verified_by: null, parser: null, artifact_sha256: null },
    degradations: [{ capability: 'read.external', reason_code: code, impact: bounded(message, 600) ?? code, retryable: false }],
    evidence_cards: [],
  };
}

/** 全文不可用时：有摘要就作为 abstract_only 交付并保留失败原因；都没有才 unavailable。 */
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

function pmcidFromUrl(value) {
  try {
    const url = new URL(value);
    if (!['europepmc.org', 'www.europepmc.org', 'pmc.ncbi.nlm.nih.gov', 'www.ncbi.nlm.nih.gov'].includes(url.hostname)) return null;
    const match = /\/articles\/(?:PMC)?([1-9]\d{0,9})(?:\/|$)/i.exec(url.pathname);
    return match ? 'PMC' + match[1] : null;
  } catch { return null; }
}

async function readMetadata(url, signal, request, html = false) {
  const response = await request(url, { signal, redirect: 'error', headers: { accept: html ? 'text/html' : 'application/json' } });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw Object.assign(new Error(`OA metadata HTTP ${response.status}`), { code: response.status === 429 ? 'OA_RATE_LIMITED' : 'OA_METADATA_HTTP_ERROR' });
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
  const record = sourceFromMetadata(await readMetadata(OPENALEX + encodeURIComponent(doi), signal, request), doi);
  return record.pmcid === pmcid ? record : null;
}

function sourceFromMetadata(metadata, doi) {
  const locations = Array.isArray(metadata?.locations) ? metadata.locations : [];
  const best = metadata?.best_oa_location && isObject(metadata.best_oa_location) ? metadata.best_oa_location : null;
  const candidates = [best, ...locations].filter(Boolean);
  const pdfUrls = [...new Set(candidates.filter(row => row?.is_oa === true && typeof row.pdf_url === 'string').map(row => row.pdf_url))].slice(0, 3);
  const landing = candidates.find(row => row?.is_oa === true && typeof row?.landing_page_url === 'string');
  return {
    source_id: `ext_${digest(`${doi ?? ''}\n${metadata?.id ?? ''}`).slice(0, 32)}`,
    title: bounded(metadata?.title, 1_000),
    authors: Array.isArray(metadata?.authorships) ? metadata.authorships.slice(0, 50).map(row => row?.author?.display_name).filter(Boolean) : [],
    year: Number.isSafeInteger(metadata?.publication_year) ? metadata.publication_year : null,
    doi: normalizeDoi(doi ?? metadata?.doi),
    url: `https://doi.org/${normalizeDoi(doi ?? metadata?.doi) ?? ''}`,
    abstract: abstractFromIndex(metadata),
    open_access: metadata?.open_access?.is_oa === true,
    pdf_url: pdfUrls[0] ?? null, pdf_urls: pdfUrls,
    landing_page_url: landing?.landing_page_url ?? null,
    pmid: String(metadata?.ids?.pmid ?? '').replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\//, '').replace(/\/$/, '') || null,
    pmcid: String(metadata?.ids?.pmcid ?? '').match(/PMC\d+/i)?.[0]?.toUpperCase() ?? pmcidFromUrl(metadata?.ids?.pmcid) ?? candidates.map(row => pmcidFromUrl(row?.landing_page_url)).find(Boolean) ?? null,
  };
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
  const cache = { hit: cacheHit, source_verified_by: 'sha256', parser: artifact?.parser ?? null, artifact_sha256: artifact ? digest(JSON.stringify(artifact)) : null };
  if (args.query && !args.quote) {
    if (args.pages && !artifact?.pages) return { ...failure('page_unavailable', 'OA_PAGE_UNAVAILABLE', 'XML has no physical pages'), source, cache };
    const passages = findWordingEvidence(text, args, artifact?.pages ?? artifact?.sections);
    return { ok: true, status: passages.length ? 'ready' : 'not_found', source: { ...source, read_scope: 'full_text' },
      passages, anchors: [], candidates: [], next: null, cache, artifact, evidence_cards: [], degradations: [] };
  }
  if (Array.isArray(artifact?.pages) && Array.isArray(artifact?.blocks)) {
    const selected = selectCorpusPassages(artifact, {
      query: args.query, quote: args.quote, offset: args.offset, pages: args.pages,
      maxChars: args.max_chars ?? 6_000, contextChars: args.context_chars ?? 200,
      source_id: source.source_id, artifact_sha256: cache.artifact_sha256,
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
  // XML/HTML 全文没有物理分页：按 UTF-16 偏移阅读有意义，但页码请求无法满足。
  if (Array.isArray(args.pages) && args.pages.length) {
    return { ...failure('page_unavailable', 'OA_PAGE_UNAVAILABLE', 'This OA full text (JATS XML) has no physical pagination; read it with offset or quote instead of page numbers'), source: { ...source, read_scope: 'full_text' }, cache };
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
    artifact_sha256: cache.artifact_sha256, method: 'exact', overlap: 1,
    start: passage.start, end: passage.end, offset_unit: 'utf16',
    pdf_page: null, pdf_page_end: null, printed_page: null, block_id: null,
    page_start: null, page_end: null, bbox: null,
    context_before: passage.context_before, context_after: passage.context_after,
  }));
  return {
    ok: true, status: selected.next != null ? 'partial' : 'ready', source: { ...source, read_scope: 'full_text' },
    passages, anchors, candidates: [], next: selected.next ?? null,
    cache, artifact, evidence_cards: [], degradations: [],
  };
}

// Try only copies explicitly listed as open for this DOI. Record the copy actually read.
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
      const acquired = await acquire(pdfUrl, directory, attempt, MAX_PDF_BYTES, { request });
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
  if (source.doi) {
    try {
      const html = await readMetadata(documentUrl, AbortSignal.any([signal, AbortSignal.timeout(8500)]), request, true);
      const { extractHtmlHeadIdentifiers } = await import('../src/search/html-evidence.mjs');
      if (extractHtmlHeadIdentifiers(html).dois.includes(normalizeDoi(source.doi))) {
        const body = projectPmcSections(html);
        if (body) return { ...body, parser: 'pmc-html', documentUrl };
      }
    } catch (error) { if (signal.aborted) throw error; }
  }
  const xml = await fetchXml(source, { signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]), request });
  return xml?.text ? { text: xml.text, parser: 'europepmc-jats', documentUrl } : null;
}

export function createOpenAccessReader({ stateRoot, acquirePdf, fetchOpenArticle, parsePdfBytes, request = fetch } = {}) {
  const cache = new Map();
  async function pdfModule() {
    const [acquisition, parser] = await Promise.all([import('../src/search/pdf-acquisition.mjs'), import('../src/search/corpus-pdf.mjs')]);
    return { acquirePdf: acquirePdf ?? acquisition.acquirePdf, parsePdfBytes: parsePdfBytes ?? parser.parsePdfBytes };
  }
  async function xmlModule() {
    if (fetchOpenArticle) return { fetchOpenArticle };
    return import('../src/search/public-literature.mjs');
  }
  async function readOpenAccess(args = {}) {
    const timeoutSignal = AbortSignal.timeout(45_000);
    const signal = args.signal ? AbortSignal.any([args.signal, timeoutSignal]) : timeoutSignal;
    const doi = normalizeDoi(args.doi ?? doiFromUrl(args.url));
    const pmcid = String(args.pmcid ?? '').toUpperCase() || pmcidFromUrl(args.url);
    const arxiv = arxivId(args.url, doi);
    if (!doi && !pmcid && !arxiv) return failure('unavailable', 'OA_SOURCE_NOT_IDENTIFIED', 'Only a DOI, arXiv paper or Europe PMC/PMC OA URL can be read; arbitrary publisher URLs are not fetched');
    let source = { source_id: `ext_${digest(`${doi ?? ''}\n${pmcid ?? ''}`).slice(0, 32)}`, title: null, authors: [], year: null, doi, url: doi ? `https://doi.org/${doi}` : args.url, abstract: null, pmid: null, pmcid };
    if (arxiv) {
      const url = `https://arxiv.org/abs/${arxiv}`;
      if (args.check_doi) {
        let reported = [];
        try {
          const html = await readMetadata(url, AbortSignal.any([signal, AbortSignal.timeout(6500)]), request, true);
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
        const metadata = await readMetadata(`${OPENALEX}${encodeURIComponent(doi)}`, signal, request);
        source = sourceFromMetadata(metadata, doi);
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!pmcid) return { ...failure('unavailable', 'OA_METADATA_UNAVAILABLE', 'OA metadata could not be verified; no publisher or paywall URL was tried'), source };
      }
    }
    if (!doi && pmcid) {
      try {
        const metadata = await readPmcMetadata(pmcid, signal, request);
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
    const key = arxiv ? `arxiv:${arxiv}` : doi ?? pmcid;
    if (cache.has(key)) {
      const hit = cache.get(key);
      cache.delete(key);
      cache.set(key, hit);
      // 本次元数据优先：来源状态可能已收紧（open_access 变为 false），旧缓存不得
      // 继续按开放全文交付。收紧时使缓存条目失效并走元数据判定路径。
      const freshClosed = source.open_access === false;
      if (!freshClosed) {
        const mergedSource = { ...hit.source, ...source, document_url: hit.source.document_url, read_scope: hit.source.read_scope, extraction: hit.source.extraction, source_sha256: hit.source.source_sha256, artifact_sha256: hit.source.artifact_sha256, text: hit.source.text };
        return textResult({ source: mergedSource, text: hit.text, artifact: hit.artifact, args, cacheHit: true });
      }
      cache.delete(key);
      // 落到下方：按本次 closed/abstract 判定返回摘要，不再使用旧全文缓存。
    }
    if ((source.pmcid || pmcid) && source.open_access !== false) {
      try {
        const { fetchOpenArticle: fetchXml } = await xmlModule();
        const body = await readPmcBody({ ...source, pmcid: source.pmcid ?? pmcid }, { fetchXml, signal, request });
        const text = body?.text;
        if (text) {
          const sourceValue = { ...source, read_scope: 'full_text', extraction: 'html', document_url: body.documentUrl, source_sha256: digest(text), text };
          const artifact = { full_text: text, sections: body.sections, text_sha256: digest(text), source_sha256: digest(text), parser: { name: body.parser, version: 'v1', options_sha256: null } };
          const result = textResult({ source: sourceValue, text, artifact, args, cacheHit: false });
          cache.set(key, { source: sourceValue, text, artifact });
          if (cache.size > 16) cache.delete(cache.keys().next().value);
          return result;
        }
      } catch (error) { if (signal?.aborted) throw error; }
    }
    if ((!source.pdf_url && !source.pmcid && !pmcid) || source.open_access === false) {
      return abstractFallback(source, source.open_access === false ? 'OA_NOT_OPEN_ACCESS' : 'OA_FULLTEXT_UNAVAILABLE', 'No verified OA full text is available; only the supplied abstract may be used', args);
    }
    try {
      const { acquirePdf: acquire, parsePdfBytes: parse } = await pdfModule();
      const directory = join(stateRoot, 'open-access');
      const candidates = source.pdf_urls?.length ? source.pdf_urls : [source.pdf_url ?? `https://europepmc.org/articles/${source.pmcid ?? pmcid}?pdf=render`];
      const { acquired, pdfUrl, pdfArxiv } = await acquireListedCopy(candidates, { acquire, directory, request, signal });
      const rawArtifact = (acquired._parsed && !acquired._parsed.truncated)
        ? acquired._parsed
        : await parse(await readFile(acquired.path), { signal, maxPages: 200, maxChars: MAX_PARSE_CHARS });
      // 规范化页记录：OA PDF 解析器不保证 printed_page 字段存在，补 null 对齐本地语料适配器。
      const normalizedPages = Array.isArray(rawArtifact.pages)
        ? rawArtifact.pages.map(p => ({ ...p, printed_page: p.printed_page !== undefined ? p.printed_page : null }))
        : rawArtifact.pages;
      const artifact = { ...rawArtifact, pages: normalizedPages };
      const fullArtifact = { ...artifact, schema_version: 1, doc_id: source.source_id, source_id: source.source_id, source_sha256: acquired.sha256 };
      let documentUrl = pdfUrl;
      if (pdfArxiv && !/v\d+$/i.test(pdfUrl)) {
        const stamp = [...artifact.full_text.matchAll(/arXiv:\s*([^\s]+?v\d+)\b/gi)].map(m => m[1]).find(id => id.replace(/v\d+$/i, '') === pdfArxiv);
        documentUrl = stamp ? 'https://arxiv.org/pdf/' + stamp : null;
      }
      const result = textResult({
        source: { ...source, document_url: documentUrl, read_scope: 'full_text', source_sha256: acquired.sha256, extraction: 'pdf', artifact_sha256: digest(JSON.stringify(fullArtifact)) },
        text: artifact.full_text, artifact: fullArtifact, args, cacheHit: false,
      });
      cache.set(key, { source: result.source, text: artifact.full_text, artifact: fullArtifact });
      if (cache.size > 16) cache.delete(cache.keys().next().value);
      return result;
    } catch (error) {
      if (signal?.aborted) throw error;
      const code = /too large|byte limit/i.test(String(error?.message)) ? 'OA_PDF_TOO_LARGE' : 'OA_PDF_UNAVAILABLE';
      return abstractFallback(source, code, 'The listed open PDF copies could not be read; only the supplied abstract is available', args);
    }
  }
  return { readOpenAccess, dispose() { cache.clear(); } };
}
