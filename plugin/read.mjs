import { passageUrl, pdfPageCards } from './passage-link.mjs';
import { selectReadSource, ReadArgumentError } from './read-selector.mjs';
/**
 * @fileoverview Unified local/OA reading and bounded evidence cards for bear_read.
 *
 * This module is deliberately transport-free. Local reads go through the injected
 * corpus service; explicit DOI/URL reads go through the injected open-access
 * adapter. A local miss never falls through to the network, and this module never
 * tries alternate URLs, publisher bypasses, credentials, or paywall workarounds.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../src/core/corpus-schema.mjs';
import { normalizeDoi } from '../src/search/corpus-query.mjs';

export const READ_LIMITS = Object.freeze({
  maxChars: 12_000,
  contextChars: 600,
  quoteChars: 12_000,
  abstractChars: 12_000,
  passages: 8,
  anchors: 8,
  candidates: 10,
  evidenceCards: 8,
  degradations: 20,
  authors: 50,
});

const HASH_RE = /^[a-f0-9]{64}$/;
const CLOSED_ACCESS_RE = /^(?:closed|paywall|paywalled|subscription|restricted|not_open_access|no_open_access)$/i;
const ABORT_CODES = new Set(['ABORT_ERR', 'ABORTED', 'FS_ABORTED']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, limit = 300) => typeof value === 'string' ? value.slice(0, limit) : null;
const trimmedText = (value, limit = 300) => text(value, limit)?.trim() || null;
const hash = value => createHash('sha256').update(value).digest('hex');
const validHash = value => typeof value === 'string' && HASH_RE.test(value) ? value : null;
const isOffset = value => Number.isSafeInteger(value) && value >= 0;
const isPage = value => Number.isSafeInteger(value) && value > 0;

function degradation(capability, reasonCode, impact, retryable = false) {
  return {
    capability: text(capability, 120) || 'read',
    reason_code: text(reasonCode, 120) || 'read_degraded',
    impact: text(impact, 600) || 'The read result is incomplete',
    retryable: Boolean(retryable),
  };
}
function normalizeDegradations(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).slice(0, READ_LIMITS.degradations).map(item => ({
    capability: trimmedText(item.capability, 120) ?? 'read',
    reason_code: trimmedText(item.reason_code, 120) ?? 'read_degraded',
    impact: trimmedText(item.impact, 600) ?? 'The provider reported an unspecified degradation',
    retryable: item.retryable === true,
  }));
}
function emptyCache() {
  return { hit: false, source_verified_by: null, parser: null, artifact_sha256: null };
}
function emptyResult(status = 'unavailable', degradations = []) {
  return {
    ok: false,
    status,
    source: null,
    passages: [],
    anchors: [],
    candidates: [],
    next: null,
    cache: emptyCache(),
    degradations: normalizeDegradations(degradations),
    evidence_cards: [],
  };
}
function cancelledResult(degradations = []) {
  return {
    ...emptyResult('cancelled', [
      ...degradations,
      degradation('read', 'cancelled', 'The read was cancelled before a complete result was returned', true),
    ]),
  };
}
function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('Read aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}
function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

/** Race even an injected provider that forgets to honour its AbortSignal. */
async function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    throw abortError(signal);
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      rejectPromise(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      value => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) rejectPromise(abortError(signal));
        else resolvePromise(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(error);
      },
    );
  });
}
function parsePages(value) {
  if (value === undefined || value === null) return undefined;
  const raw = Array.isArray(value) ? value : String(value).split(',');
  if (raw.length > 4) throw new ReadArgumentError('pages accepts at most 4 physical page numbers');
  const pages = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(entry);
      if (!match) throw new ReadArgumentError('pages must contain positive page numbers or ranges');
      const from = Number(match[1]);
      const to = Number(match[2] ?? match[1]);
      if (!isPage(from) || !isPage(to) || to < from || to - from > 3) {
        throw new ReadArgumentError('pages contains an invalid or oversized range; at most 4 pages total');
      }
      for (let page = from; page <= to; page += 1) pages.push(page);
    } else {
      if (!isPage(entry)) throw new ReadArgumentError('pages must contain positive page numbers');
      pages.push(entry);
    }
  }
  const unique = [...new Set(pages)].sort((a, b) => a - b);
  if (unique.length > 4) throw new ReadArgumentError('pages accepts at most 4 physical page numbers');
  return unique.length ? unique : undefined;
}
function normalizeArguments(args) {
  if (!isObject(args)) throw new ReadArgumentError('args must be an object');
  const source = selectReadSource(args);

  let quote;
  if (args.quote !== undefined && args.quote !== null) {
    if (typeof args.quote !== 'string' || !args.quote.trim()) throw new ReadArgumentError('quote must be a non-empty string');
    quote = args.quote.trim();
    if (quote.length > READ_LIMITS.quoteChars) throw new ReadArgumentError(`quote exceeds ${READ_LIMITS.quoteChars} characters`);
  }
  let offset;
  if (args.offset !== undefined && args.offset !== null) {
    if (!isOffset(args.offset)) throw new ReadArgumentError('offset must be a non-negative safe integer');
    offset = args.offset;
  }
  // quote 与 offset 互斥：契约声明二者不可同传，双定位会产生歧义。
  if (quote !== undefined && offset !== undefined) {
    throw new ReadArgumentError('quote and offset are mutually exclusive; provide at most one of them');
  }
  const requestedMax = args.max_chars ?? 6_000;
  const requestedContext = args.context_chars ?? 200;
  if (!Number.isSafeInteger(requestedMax) || requestedMax < 1) throw new ReadArgumentError('max_chars must be a positive safe integer');
  if (!Number.isSafeInteger(requestedContext) || requestedContext < 0) throw new ReadArgumentError('context_chars must be a non-negative safe integer');
  const maxChars = Math.min(requestedMax, READ_LIMITS.maxChars);
  const contextChars = Math.min(requestedContext, READ_LIMITS.contextChars);
  const degradations = [];
  if (maxChars !== requestedMax) degradations.push(degradation('read.limit', 'max_chars_clamped', `max_chars was clamped from ${requestedMax} to ${maxChars}`));
  if (contextChars !== requestedContext) degradations.push(degradation('read.limit', 'context_chars_clamped', `context_chars was clamped from ${requestedContext} to ${contextChars}`));
  const pages = parsePages(args.pages);
  return {
    ...source,
    quote,
    offset,
    pages,
    maxChars,
    contextChars,
    degradations,
  };
}
function requestFor(normalized, signal) {
  const request = {
    ...normalized.selector,
    max_chars: normalized.maxChars,
    context_chars: normalized.contextChars,
    signal,
  };
  if (normalized.pages) request.pages = normalized.pages;
  if (normalized.quote !== undefined) request.quote = normalized.quote;
  if (normalized.offset !== undefined) request.offset = normalized.offset;
  return request;
}
function boundedDoi(value) {
  const doi = normalizeDoi(value);
  return doi && doi.length <= 512 ? doi : null;
}
function authorsOf(authors) {
  if (!Array.isArray(authors)) return [];
  return authors.slice(0, READ_LIMITS.authors).map(author => {
    if (typeof author === 'string') return author.slice(0, 300);
    if (isObject(author) && typeof author.name === 'string') return author.name.slice(0, 300);
    return null;
  }).filter(Boolean);
}
function safeUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4_096) return null;
  try {
    const parsed = new URL(value.trim());
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch { return null; }
}
function sourceIdentity(rawSource, { mode, selector, artifact, cache }) {
  const source = isObject(rawSource) ? rawSource : {};
  const metadata = isObject(source.metadata) ? source.metadata : source;
  const docId = trimmedText(source.doc_id ?? metadata.doc_id, 200);
  const normalizedDoi = normalizeDoi(metadata.doi ?? source.doi ?? selector.doi);
  const doi = normalizedDoi && normalizedDoi.length <= 512 ? normalizedDoi : null;
  const requestedUrl = safeUrl(selector.url);
  let sourceId = trimmedText(source.source_id ?? source.id, 200);
  const derivedId = !sourceId && (doi || requestedUrl);
  if (!sourceId && derivedId) sourceId = `ext_${hash(`${doi ?? ''}\n${requestedUrl ?? ''}`).slice(0, 32)}`;
  const rawLocalPath = source.local_path ?? source.path ?? null;
  const localPath = text(rawLocalPath, 4_096);
  const rawAuthors = Array.isArray(metadata.authors) ? metadata.authors : source.authors;
  const rawTitle = metadata.title ?? source.title;
  const rawAbstract = metadata.abstract ?? source.abstract;
  const rawVenue = metadata.venue ?? source.venue;
  const provenance = isObject(source.provenance) ? source.provenance : {};
  const parse = isObject(source.parse) ? source.parse : {};
  const file = isObject(source.file) ? source.file : {};
  const sourceHash = validHash(source.source_sha256 ?? metadata.source_sha256 ?? file.sha256 ?? provenance.source_sha256)
    ?? validHash(artifact?.source_sha256) ?? validHash(cache?.source_sha256);
  const artifactHash = validHash(source.artifact_sha256 ?? parse.artifact?.sha256 ?? cache?.artifact_sha256);
  const explicitExtraction = ['pdf', 'html'].includes(source.extraction) ? source.extraction : null;
  const parserName = trimmedText(source.parser?.name ?? parse.parser?.name ?? (typeof cache?.parser === 'string' ? cache.parser : cache?.parser?.name), 120);
  const format = trimmedText(source.format ?? source.content_type, 120);
  const urlHint = requestedUrl ?? safeUrl(source.url ?? source.canonical_url ?? source.oa_url ?? provenance.source_uri);
  const extraction = explicitExtraction
    ?? (parserName && /pdf|pymupdf|pdftotext/i.test(parserName) ? 'pdf'
      : parserName && /html|xml/i.test(parserName) ? 'html'
        : format && /pdf/i.test(format) ? 'pdf'
          : format && /html|xml/i.test(format) ? 'html'
            : urlHint && /\.pdf(?:[?#]|$)/i.test(urlHint) ? 'pdf' : 'unknown');
  const value = {
    source_id: sourceId,
    doc_id: docId,
    title: trimmedText(rawTitle, 1_000),
    authors: authorsOf(rawAuthors),
    year: Number.isSafeInteger(metadata.year ?? source.year) ? (metadata.year ?? source.year) : null,
    doi,
    document_url: safeUrl(source.document_url),
    url: urlHint ?? (doi ? `https://doi.org/${doi}` : null),
    local_path: localPath,
    origin: trimmedText(source.origin ?? provenance.origin, 80) ?? (mode === 'local' ? 'local_project' : 'external_oa'),
    venue: trimmedText(rawVenue, 300),
    pmid: trimmedText(metadata.pmid ?? source.pmid, 40),
    abstract: text(rawAbstract, READ_LIMITS.abstractChars),
    source_sha256: sourceHash,
    artifact_sha256: artifactHash,
    parse_state: trimmedText(source.parse_state ?? parse.state, 40),
    extraction,
    read_scope: ['full_text', 'excerpt', 'abstract_only', 'unavailable'].includes(source.read_scope) ? source.read_scope : null,
  };
  const flags = [];
  if (derivedId) flags.push('source_id_derived');
  if (!sourceHash) flags.push('missing_source_sha256');
  if (!artifactHash) flags.push('missing_artifact_sha256');
  if (extraction === 'unknown') flags.push('extraction_unknown');
  const metadataTruncated = (typeof rawTitle === 'string' && rawTitle.length > 1_000)
    || (typeof rawAbstract === 'string' && rawAbstract.length > READ_LIMITS.abstractChars)
    || (typeof rawVenue === 'string' && rawVenue.length > 300)
    || (typeof rawLocalPath === 'string' && rawLocalPath.length > 4_096)
    || (normalizedDoi !== null && normalizedDoi.length > 512)
    || (Array.isArray(rawAuthors) && rawAuthors.length > READ_LIMITS.authors)
    || (Array.isArray(rawAuthors) && rawAuthors.some(author => typeof author === 'string' ? author.length > 300 : author?.name?.length > 300));
  if (metadataTruncated) flags.push('metadata_truncated');
  return { value, flags };
}
function closedAccess(source) {
  if (!isObject(source)) return false;
  if (source.open_access === false || source.is_open_access === false || source.oa === false || source.paywall === true) return true;
  return [source.access, source.access_status, source.availability, source.read_scope]
    .some(value => typeof value === 'string' && CLOSED_ACCESS_RE.test(value.trim()));
}
function normalizeCache(cache, artifactHash) {
  const value = isObject(cache) ? cache : {};
  let parser = value.parser ?? null;
  if (isObject(parser)) {
    parser = {
      name: trimmedText(parser.name, 120),
      version: trimmedText(parser.version, 80),
      options_sha256: validHash(parser.options_sha256),
    };
  } else parser = trimmedText(parser, 120);
  return {
    hit: value.hit === true,
    source_verified_by: trimmedText(value.source_verified_by, 200),
    parser,
    artifact_sha256: validHash(value.artifact_sha256) ?? validHash(artifactHash),
  };
}
function normalizeNext(next, { fallbackOffset = null, maxChars, pages, reason = 'more_text', force = false } = {}) {
  let value = next;
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (Number.isSafeInteger(value) && value >= 0) value = { offset: value };
  if (!isObject(value) || !Object.keys(value).length) {
    return fallbackOffset === null && !force ? null : { offset: fallbackOffset, max_chars: maxChars, reason, ...(pages ? { pages } : {}) };
  }
  const offset = isOffset(value.offset) ? value.offset : isOffset(value.start) ? value.start : fallbackOffset;
  const normalized = {
    offset: offset ?? null,
    max_chars: Number.isSafeInteger(value.max_chars) && value.max_chars > 0 ? Math.min(value.max_chars, READ_LIMITS.maxChars) : maxChars,
    reason: trimmedText(value.reason, 120) ?? reason,
  };
  let nextPages = pages;
  try { nextPages = parsePages(value.pages) ?? pages; } catch { /* Ignore malformed provider cursors. */ }
  if (nextPages) normalized.pages = nextPages;
  for (const key of ['kind', 'doc_id', 'path', 'query']) {
    if (typeof value[key] === 'string' && value[key].trim()) normalized[key] = value[key].slice(0, key === 'query' ? 1_200 : 4_096);
  }
  return normalized;
}
function normalizePassages(input, { maxChars, contextChars, sourceId }) {
  const passages = [];
  const flags = [];
  let used = 0;
  let omitted = false;
  let nextOffset = null;
  const values = Array.isArray(input) ? input : [];
  for (const raw of values) {
    if (!isObject(raw) || typeof raw.text !== 'string' || !raw.text.length) continue;
    if (passages.length >= READ_LIMITS.passages || used >= maxChars) { omitted = true; break; }
    const allowed = Math.min(raw.text.length, maxChars - used);
    const clipped = allowed < raw.text.length;
    const start = isOffset(raw.start) ? raw.start : null;
    const originalEnd = isOffset(raw.end) ? raw.end : null;
    let end = originalEnd;
    if (start !== null && originalEnd !== null && originalEnd - start === raw.text.length) end = start + allowed;
    if (start !== null && end !== null && end < start) end = start;
    const pdfPage = isPage(raw.pdf_page) ? raw.pdf_page : null;
    const pdfPageEnd = isPage(raw.pdf_page_end) && (!pdfPage || raw.pdf_page_end >= pdfPage) ? raw.pdf_page_end : pdfPage;
    const passage = {
      passage_id: trimmedText(raw.passage_id, 300) ?? `${sourceId ?? 'doc'}:${start ?? passages.length}:${end ?? start ?? passages.length}`,
      text: raw.text.slice(0, allowed),
      ...(raw.section ? { section: trimmedText(raw.section, 300) } : {}),
      start,
      end,
      offset_unit: 'utf16',
      pdf_page: pdfPage,
      pdf_page_end: pdfPageEnd,
      printed_page: trimmedText(raw.printed_page, 100),
      block_ids: Array.isArray(raw.block_ids) ? [...new Set(raw.block_ids.filter(id => typeof id === 'string').map(id => id.slice(0, 200)))].slice(0, 32) : [],
      context_before: start === 0 ? '' : text(raw.context_before, contextChars) ?? '',
      context_after: text(raw.context_after, contextChars) ?? '',
      truncated: raw.truncated === true || clipped,
      candidate_only: raw.candidate_only === true,
      ...(Array.isArray(raw.search_roles) ? { search_roles: raw.search_roles.filter(role => ['finding', 'qualifier', 'design_context'].includes(role)) } : {}),
    };
    if (raw.section !== undefined || raw.html_anchor !== undefined || raw.page !== undefined) {
      if (raw.section !== undefined) passage.section = trimmedText(raw.section, 300);
      if (raw.html_anchor !== undefined) passage.html_anchor = trimmedText(raw.html_anchor, 300);
      if (raw.page !== undefined) passage.page = typeof raw.page === 'number' && Number.isFinite(raw.page) ? raw.page : trimmedText(raw.page, 100);
    }
    passages.push(passage);
    used += allowed;
    if (clipped) {
      nextOffset = originalEnd ?? (start === null ? null : start + raw.text.length);
      flags.push('truncated');
    }
    if (start !== null && originalEnd !== null && originalEnd - start !== raw.text.length) flags.push('offset_mismatch');
  }
  if (omitted && nextOffset === null) {
    const following = values.slice(passages.length).find(item => isObject(item) && isOffset(item.start));
    nextOffset = following?.start ?? passages.at(-1)?.end ?? null;
  }
  return { passages, flags: [...new Set(flags)], nextOffset };
}
function normalizeAnchors(input, { maxChars, contextChars }) {
  const anchors = [];
  let omitted = false;
  let truncated = false;
  const values = Array.isArray(input) ? input : [];
  for (const raw of values) {
    if (!isObject(raw)) continue;
    if (anchors.length >= READ_LIMITS.anchors) { omitted = true; break; }
    const method = ['exact', 'fuzzy', 'none'].includes(raw.method) ? raw.method : 'none';
    const start = isOffset(raw.start) ? raw.start : 0;
    const end = isOffset(raw.end) && raw.end >= start ? raw.end : start;
    const pdfPage = isPage(raw.pdf_page) ? raw.pdf_page : 1;
    const parser = isObject(raw.parser) ? {
      name: trimmedText(raw.parser.name, 120) ?? 'unknown',
      version: trimmedText(raw.parser.version, 80) ?? 'unknown',
      options_sha256: validHash(raw.parser.options_sha256),
    } : null;
    const anchorText = text(raw.text, Math.min(maxChars, READ_LIMITS.quoteChars)) ?? '';
    if (typeof raw.text === 'string' && raw.text.length > anchorText.length) truncated = true;
    anchors.push({
      doc_id: trimmedText(raw.doc_id, 200) ?? 'doc',
      source_id: trimmedText(raw.source_id, 200) ?? 'source',
      source_sha256: validHash(raw.source_sha256),
      artifact_sha256: validHash(raw.artifact_sha256),
      parser,
      method,
      overlap: typeof raw.overlap === 'number' && Number.isFinite(raw.overlap) ? Math.max(0, Math.min(1, raw.overlap)) : method === 'exact' ? 1 : null,
      start,
      end,
      offset_unit: 'utf16',
      pdf_page: pdfPage,
      pdf_page_end: isPage(raw.pdf_page_end) && raw.pdf_page_end >= pdfPage ? raw.pdf_page_end : pdfPage,
      printed_page: trimmedText(raw.printed_page, 100),
      block_id: trimmedText(raw.block_id, 200) ?? '',
      page_start: isOffset(raw.page_start) ? raw.page_start : 0,
      page_end: isOffset(raw.page_end) ? raw.page_end : end,
      bbox: Array.isArray(raw.bbox) && raw.bbox.length === 4 && raw.bbox.every(Number.isFinite) ? [...raw.bbox] : null,
      context_before: start === 0 ? '' : text(raw.context_before, contextChars) ?? '',
      context_after: text(raw.context_after, contextChars) ?? '',
      text: anchorText,
      ...(raw.ambiguous === true ? { ambiguous: true } : {}),
      ...(Number.isSafeInteger(raw.occurrences) && raw.occurrences > 0 ? { occurrences: raw.occurrences } : {}),
      ...(raw.candidate_only === true ? { candidate_only: true } : {}),
    });
  }
  return { anchors, omitted, truncated };
}
function normalizeCandidates(input) {
  const candidates = [];
  let omitted = false;
  const values = Array.isArray(input) ? input : [];
  for (const raw of values) {
    if (!isObject(raw)) continue;
    if (candidates.length >= READ_LIMITS.candidates) { omitted = true; break; }
    const identity = sourceIdentity(raw.document ?? raw, { mode: 'local', selector: {} });
    candidates.push({
      source_id: identity.value.source_id,
      doc_id: identity.value.doc_id,
      title: identity.value.title,
      authors: identity.value.authors,
      year: identity.value.year,
      doi: identity.value.doi,
      local_path: identity.value.local_path,
      score: typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : null,
      matched_fields: Array.isArray(raw.matched_fields) ? [...new Set(raw.matched_fields.filter(item => typeof item === 'string').map(item => item.slice(0, 120)))].slice(0, 20) : [],
      candidate_only: raw.candidate_only === true || (Array.isArray(raw.matched_fields) && raw.matched_fields.includes('title_fuzzy')),
    });
  }
  return { candidates, omitted };
}
function cardFlags(...groups) {
  return [...new Set(groups.flat().filter(item => typeof item === 'string').map(item => item.slice(0, 120)))].slice(0, 20);
}
function pageValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return trimmedText(value, 100);
}
function cardsFromPassages({ passages, anchors, provided, source, sourceFlags, scope, maxChars, contextChars, quote }) {
  const values = Array.isArray(provided) ? provided : [];
  return passages.slice(0, READ_LIMITS.evidenceCards).map((passage, index) => {
    const anchor = anchors.find(item => item.start === passage.start && item.end === passage.end)
      ?? (anchors.length === passages.length ? anchors[index] : null)
      ?? null;
    const supplied = isObject(values[index]) ? values[index] : {};
    let cardQuote = text(anchor?.text, maxChars) || passage.text.slice(0, maxChars);
    let charStart = anchor?.start ?? passage.start;
    let charEnd = anchor?.end ?? passage.end;
    if (quote && passage.text.includes(quote)) {
      const local = passage.text.indexOf(quote);
      cardQuote = quote.slice(0, maxChars);
      charStart = passage.start === null ? null : passage.start + local;
      charEnd = passage.start === null ? null : charStart + cardQuote.length;
    }
    if (charStart !== null && charEnd !== null && charEnd - charStart !== cardQuote.length) charEnd = charStart + cardQuote.length;
    const page = pageValue(passage.pdf_page ?? passage.page ?? anchor?.pdf_page ?? supplied.page ?? null);
    const section = passage.section ?? supplied.section ?? anchor?.block_id ?? null;
    const contextBefore = anchor?.context_before ?? passage.context_before ?? supplied.context?.before ?? '';
    const contextAfter = anchor?.context_after ?? passage.context_after ?? supplied.context?.after ?? '';
    const flags = cardFlags(
      sourceFlags,
      passage.candidate_only ? ['candidate_only'] : [],
      passage.truncated ? ['truncated'] : [],
      anchor?.method === 'fuzzy' ? ['fuzzy_match'] : [],
      scope === 'abstract_only' ? ['abstract_only'] : [],
      page === null ? ['page_unknown'] : [],
      Array.isArray(supplied.quality_flags) ? supplied.quality_flags : [],
    );
    return {
      source_id: source?.source_id ?? anchor?.source_id ?? null,
      title: source?.title ?? null,
      authors: source?.authors ?? [],
      year: source?.year ?? null,
      doi: source?.doi ?? null,
      url: source?.url ?? null,
      local_path: source?.local_path ?? null,
      origin: source?.origin ?? null,
      read_scope: scope,
      extraction: ['pdf', 'html'].includes(supplied.extraction) ? supplied.extraction : source?.extraction ?? 'unknown',
      quote: cardQuote,
      ...(passage.search_roles ? { search_roles: passage.search_roles } : {}),
      page,
      section: text(section, 300),
      ...(passage.html_anchor ? { html_anchor: trimmedText(passage.html_anchor, 300) } : {}),
      char_start: isOffset(charStart) ? charStart : null,
      char_end: isOffset(charEnd) ? charEnd : null,
      context: {
        before: text(contextBefore, contextChars) ?? '',
        after: text(contextAfter, contextChars) ?? '',
      },
      source_sha256: validHash(source?.source_sha256) ?? validHash(anchor?.source_sha256),
      artifact_sha256: validHash(source?.artifact_sha256) ?? validHash(anchor?.artifact_sha256),
      quality_flags: flags,
    };
  });
}
function abstractPassage(source, maxChars) {
  const abstract = source?.abstract;
  if (typeof abstract !== 'string' || !abstract.trim()) return null;
  const value = abstract.slice(0, maxChars);
  return {
    passage_id: `${source?.source_id ?? 'abstract'}:abstract`,
    text: value,
    start: null,
    end: null,
    offset_unit: 'utf16',
    pdf_page: null,
    pdf_page_end: null,
    printed_page: null,
    block_ids: [],
    context_before: '',
    context_after: '',
    truncated: value.length < abstract.length,
    candidate_only: false,
  };
}
function readScope({ status, source, passages, next, normalized, artifact }) {
  if (status === 'abstract_only') return 'abstract_only';
  if (['unavailable', 'not_found', 'not_indexed', 'cancelled', 'invalid_request'].includes(status)) return 'unavailable';
  if (status === 'needs_selection') return 'unavailable';
  if (next || normalized.quote || normalized.pages || normalized.offset !== undefined) return 'excerpt';
  if (['full_text', 'excerpt', 'abstract_only'].includes(source?.read_scope)) return source.read_scope;
  const fullText = typeof artifact?.full_text === 'string' ? artifact.full_text : typeof artifact?.text === 'string' ? artifact.text : null;
  if (fullText !== null && passages.length && !next) {
    const covered = passages.reduce((total, passage) => total + passage.text.length, 0);
    if (covered >= fullText.length) return 'full_text';
  }
  return 'excerpt';
}
function statusOf(result) {
  const raw = trimmedText(result?.status, 80)?.toLowerCase();
  if (!raw) return result?.passages?.length || result?.evidence_cards?.length ? 'ready' : 'unavailable';
  const aliases = {
    completed: 'ready', success: 'ready', ok: 'ready', empty: 'unavailable', truncated: 'partial',
    paywall: 'abstract_only', closed: 'abstract_only', no_open_access: 'unavailable',
    aborted: 'cancelled', canceled: 'cancelled', invalid: 'invalid_request',
  };
  return aliases[raw] ?? raw;
}

/**
 * Read a local corpus document or an explicitly requested external OA source.
 *
 * @param {object} options
 * @param {object} options.args One local selector (doc_id/path/query) or external selector (doi/url).
 * @param {{search?: Function, read?: Function}} [options.corpus]
 * @param {{readOpenAccess?: Function}} [options.external]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ok:boolean,status:string,source:object|null,passages:array,anchors:array,candidates:array,next:object|null,cache:object,degradations:array,evidence_cards:array}>}
 */
export async function runRead({ args, corpus, external, signal } = {}) {
  let normalized;
  try {
    normalized = normalizeArguments(args);
  } catch (error) {
    return emptyResult('invalid_request', [degradation(
      'read.arguments', 'invalid_request',
      error instanceof ReadArgumentError ? error.message : 'The read arguments are invalid',
    )]);
  }
  const initialDegradations = [...normalized.degradations];
  if (signal?.aborted) return cancelledResult(initialDegradations);

  const local = normalized.mode === 'local';
  const provider = local ? corpus?.read : external?.readOpenAccess;
  if (typeof provider !== 'function') {
    return emptyResult(local ? 'not_indexed' : 'unavailable', [
      ...initialDegradations,
      degradation(
        local ? 'read.local' : 'read.external',
        local ? 'corpus_unavailable' : 'open_access_adapter_unavailable',
        local ? 'No local corpus reader is available; local misses never trigger a network fallback' : 'No open-access reader is available; no alternate URL or paywall bypass was attempted',
      ),
    ]);
  }

  let raw;
  try {
    throwIfAborted(signal);
    raw = await abortable(provider.call(local ? corpus : external, requestFor(normalized, signal)), signal);
    throwIfAborted(signal);
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError' || ABORT_CODES.has(error?.code)) return cancelledResult(initialDegradations);
    const code = trimmedText(error?.code, 120) ?? 'read_failed';
    return emptyResult('unavailable', [
      ...initialDegradations,
      degradation(local ? 'read.local' : 'read.external', code, `The ${local ? 'local corpus' : 'open-access'} reader failed (${code}); no fallback was attempted`, /timeout|network|econn|429|5\d\d/i.test(code)),
    ]);
  }
  if (!isObject(raw)) {
    return emptyResult('unavailable', [...initialDegradations, degradation('read.provider', 'invalid_provider_response', 'The reader returned a non-object result')]);
  }

  const rawSource = raw.source ?? raw.document ?? null;
  let status = statusOf(raw);
  if (!local && status === 'ready' && (rawSource?.read_scope ?? raw.read_scope) === 'abstract_only') status = 'abstract_only';
  const providerDegradations = [...initialDegradations, ...normalizeDegradations(raw.degradations)];
  const sourceInfo = sourceIdentity(rawSource, { mode: normalized.mode, selector: normalized.selector, artifact: raw.artifact, cache: raw.cache });
  const source = sourceInfo.value;
  let sourceFlags = [...sourceInfo.flags, ...(Array.isArray(rawSource?.quality_flags) ? rawSource.quality_flags : [])];

  // Negative/selection responses never carry readable evidence, even if a
  // provider accidentally includes some. Candidates remain available for selection.
  if (['unavailable', 'not_found', 'not_indexed', 'cancelled', 'invalid_request', 'needs_selection'].includes(status)) {
    raw = { ...raw, passages: [], anchors: [], evidence_cards: [] };
  }

  // Defence in depth: even a misbehaving injected adapter cannot turn an explicitly
  // closed source into full-text evidence. We use its abstract, never another URL.
  if (!local && closedAccess(rawSource ?? raw)) {
    status = source.abstract ? 'abstract_only' : 'unavailable';
    raw = { ...raw, status, passages: [], anchors: [], evidence_cards: [] };
    providerDegradations.push(degradation('read.external', 'not_open_access', 'The source is marked closed/paywalled; only its supplied abstract may be used', false));
    sourceFlags.push('paywall', 'not_open_access');
  } else if (!local && status === 'abstract_only') {
    const abstract = source.abstract ?? '';
    const abstractPassages = Array.isArray(raw.passages) ? raw.passages.filter(passage =>
      passage?.read_scope === 'abstract_only' || (abstract && typeof passage?.text === 'string' && abstract.includes(passage.text))) : [];
    raw = { ...raw, passages: abstractPassages, anchors: [], evidence_cards: [] };
    sourceFlags.push('abstract_only');
    if (rawSource?.paywall === true || rawSource?.access_status === 'paywall') sourceFlags.push('paywall');
  }

  let selected = normalizePassages(raw.passages, { maxChars: normalized.maxChars, contextChars: normalized.contextChars, sourceId: source?.source_id });
  const anchored = normalizeAnchors(raw.anchors, { maxChars: normalized.maxChars, contextChars: normalized.contextChars });
  const candidatesResult = normalizeCandidates(raw.candidates);
  const providedCards = Array.isArray(raw.evidence_cards) ? raw.evidence_cards : [];
  let abstractTruncated = false;
  if (status === 'abstract_only' && !selected.passages.length) {
    const passage = abstractPassage(source, normalized.maxChars);
    if (passage) {
      selected = { passages: [passage], flags: passage.truncated ? ['truncated'] : [], nextOffset: null };
      abstractTruncated = passage.truncated;
    }
  }

  let scope = readScope({ status, source: rawSource, passages: selected.passages, next: raw.next, normalized, artifact: raw.artifact });
  if (selected.nextOffset !== null || selected.flags.includes('truncated')) scope = scope === 'abstract_only' ? 'abstract_only' : 'excerpt';
  const artifactSourceHash = validHash(raw.artifact?.source_sha256);
  if (source.source_sha256 && artifactSourceHash && source.source_sha256 !== artifactSourceHash) sourceFlags.push('source_hash_mismatch');
  if (!source.artifact_sha256 && raw.artifact) {
    source.artifact_sha256 = hash(canonicalJson(raw.artifact));
    sourceFlags.push('artifact_hash_computed');
  }
  if (!source.source_sha256 && artifactSourceHash) {
    source.source_sha256 = artifactSourceHash;
    sourceFlags.push('source_hash_from_artifact');
  }
  if (source.source_sha256) sourceFlags = sourceFlags.filter(flag => flag !== 'missing_source_sha256');
  if (source.artifact_sha256) sourceFlags = sourceFlags.filter(flag => flag !== 'missing_artifact_sha256');
  const cache = normalizeCache(raw.cache, source.artifact_sha256);
  if (cache.artifact_sha256 && !source.artifact_sha256) {
    source.artifact_sha256 = cache.artifact_sha256;
    sourceFlags = sourceFlags.filter(flag => flag !== 'missing_artifact_sha256');
  }

  let next = normalizeNext(raw.next, {
    fallbackOffset: selected.nextOffset,
    maxChars: normalized.maxChars,
    pages: normalized.pages,
    reason: selected.nextOffset !== null ? 'passage_budget_exhausted' : 'more_text',
  });
  if (abstractTruncated) {
    if (!next) next = normalizeNext(null, { force: true, maxChars: normalized.maxChars, pages: normalized.pages, reason: 'abstract_budget_exhausted' });
    next.kind = 'abstract';
  }
  if (anchored.truncated && !next) next = normalizeNext(null, { force: true, fallbackOffset: selected.passages.at(-1)?.end ?? null, maxChars: normalized.maxChars, pages: normalized.pages, reason: 'anchor_text_truncated' });
  if (anchored.omitted && !next) next = normalizeNext(null, { force: true, fallbackOffset: selected.passages.at(-1)?.end ?? null, maxChars: normalized.maxChars, pages: normalized.pages, reason: 'anchor_limit' });
  if (candidatesResult.omitted && !next) next = normalizeNext(null, { force: true, fallbackOffset: null, maxChars: normalized.maxChars, pages: normalized.pages, reason: 'candidate_limit' });
  const droppedProvidedCards = selected.passages.length
    ? Math.max(0, providedCards.length - selected.passages.length)
    : Math.max(0, providedCards.length - READ_LIMITS.evidenceCards);
  if (droppedProvidedCards && !next) next = normalizeNext(null, { force: true, fallbackOffset: selected.passages.at(-1)?.end ?? null, maxChars: normalized.maxChars, pages: normalized.pages, reason: 'evidence_card_limit' });
  const providedCardTextTruncated = providedCards.some(card => isObject(card) && typeof card.quote === 'string' && card.quote.length > normalized.maxChars);
  if (providedCardTextTruncated && !next) next = normalizeNext(null, { force: true, maxChars: normalized.maxChars, pages: normalized.pages, reason: 'evidence_card_text_truncated' });

  let evidenceCards = cardsFromPassages({
    passages: selected.passages,
    anchors: anchored.anchors,
    provided: providedCards,
    source,
    sourceFlags,
    scope,
    maxChars: normalized.maxChars,
    contextChars: normalized.contextChars,
    quote: normalized.quote,
  });
  if (!selected.passages.length && providedCards.length && status !== 'unavailable') {
    evidenceCards = providedCards.slice(0, READ_LIMITS.evidenceCards).filter(isObject).map(card => ({
      source_id: text(card.source_id, 200) ?? source?.source_id ?? null,
      title: text(card.title, 1_000) ?? source?.title ?? null,
      authors: Array.isArray(card.authors) ? card.authors.filter(author => typeof author === 'string').slice(0, READ_LIMITS.authors).map(author => author.slice(0, 300)) : source?.authors ?? [],
      year: Number.isInteger(card.year) ? card.year : source?.year ?? null,
      doi: boundedDoi(card.doi) ?? source?.doi ?? null,
      url: safeUrl(card.url) ?? source?.url ?? null,
      local_path: text(card.local_path, 4_096) ?? source?.local_path ?? null,
      read_scope: scope,
      extraction: ['pdf', 'html'].includes(card.extraction) ? card.extraction : source?.extraction ?? 'unknown',
      quote: text(card.quote, normalized.maxChars) ?? '',
      page: typeof card.page === 'number' && Number.isFinite(card.page) ? card.page : text(card.page, 100),
      section: text(card.section, 300),
      char_start: isOffset(card.char_start) ? card.char_start : null,
      char_end: isOffset(card.char_end) ? card.char_end : null,
      context: { before: text(card.context?.before, normalized.contextChars) ?? '', after: text(card.context?.after, normalized.contextChars) ?? '' },
      source_sha256: validHash(card.source_sha256) ?? source?.source_sha256 ?? null,
      artifact_sha256: validHash(card.artifact_sha256) ?? source?.artifact_sha256 ?? null,
      quality_flags: cardFlags(sourceFlags, card.quality_flags),
    }));
  }

  const searchText = [normalized.selector.query, normalized.selector.qualifier_query, normalized.quote].filter(Boolean).join(' ');
  const terms = [...new Set(searchText.toLowerCase().match(/\d+(?:\.\d+)?|[\p{L}]{2,}/gu))];
  const windows = evidenceCards.map(card => pdfPageCards(card, raw.artifact, terms, normalized.offset));
  evidenceCards = windows.flat();
  if (normalized.selector.query && evidenceCards.length > READ_LIMITS.evidenceCards && raw.artifact?.pages?.some(p => p.layout)) {
    const score = part => {
      const body = raw.artifact.full_text.slice(part.char_start, part.char_end).toLowerCase();
      return terms.filter(term => body.includes(term)).length;
    };
    for (const parts of windows) parts.sort((a,b) => score(b) - score(a));
    evidenceCards = windows.flatMap(parts => parts.slice(0, 1)).concat(windows.flatMap(parts => parts.slice(1)));
  }
  if (evidenceCards.length > READ_LIMITS.evidenceCards) {
    const firstOmitted = evidenceCards[READ_LIMITS.evidenceCards];
    if (!normalized.selector.query) next = normalizeNext(null, { force: true, fallbackOffset: firstOmitted.char_start, maxChars: normalized.maxChars, pages: normalized.pages, reason: 'evidence_card_limit' });
    evidenceCards.length = READ_LIMITS.evidenceCards;
  }

  if (status === 'ready' && !selected.passages.length && !evidenceCards.length) {
    status = 'unavailable';
    scope = 'unavailable';
    selected.passages.length = 0;
    anchored.anchors.length = 0;
    next = null;
    providerDegradations.push(degradation('read.provider', 'empty_read', 'The reader reported ready but returned no bounded passages or evidence cards'));
  }
  const ok = ['ready', 'partial', 'abstract_only', 'needs_selection', 'not_found'].includes(status) && raw.ok !== false;
  if (raw.ok === false && ok) providerDegradations.push(degradation('read.provider', 'provider_not_ok', 'The reader returned ok=false; the result is treated as unavailable'));
  if (!ok && ['ready', 'partial', 'abstract_only', 'needs_selection', 'not_found'].includes(status)) {
    status = 'unavailable';
    scope = 'unavailable';
    selected.passages.length = 0;
    anchored.anchors.length = 0;
    evidenceCards = [];
    next = null;
  }
  if (sourceFlags.includes('metadata_truncated')) {
    providerDegradations.push(degradation('read.metadata', 'metadata_truncated', 'Source metadata was clipped to the bounded read response', false));
    if (!next) next = normalizeNext(null, { force: true, maxChars: normalized.maxChars, pages: normalized.pages, reason: 'source_metadata_truncated' });
    next.kind = 'metadata';
    next.metadata_truncated = true;
  }
  return {
    ok,
    status,
    source: source.source_id || source.title || source.doi || source.url ? source : null,
    ...(normalized.selector.qualifier_query ? { wording_check: {
      finding_candidates: evidenceCards.filter(card => card.search_roles?.includes('finding')).length,
      qualifier_candidates: evidenceCards.filter(card => card.search_roles?.includes('qualifier')).length,
      read_scope: scope,
    } } : {}),
    passages: selected.passages,
    anchors: anchored.anchors,
    candidates: candidatesResult.candidates,
    next,
    cache,
    degradations: normalizeDegradations(providerDegradations),
    evidence_cards: evidenceCards.map(card => {
      const url = passageUrl(source, card);
      if (url) card.open_url = url;
      return card;
    }),
  };
}
