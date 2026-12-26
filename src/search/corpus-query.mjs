/**
 * @fileoverview Pure corpus metadata ranking, quote location, anchoring, and passage selection.
 * Layer 3 (search): depends only on the core corpus schema; zero IO and zero network.
 * Offsets are JavaScript UTF-16 code units in half-open [start, end) ranges.
 */
import { createHash } from 'node:crypto';
import {
  ANCHOR_METHODS,
  canonicalJson,
  validateCorpusAnchor,
  validateParseArtifact,
} from '../core/corpus-schema.mjs';

const DOI_PREFIX_RE = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*:\s*|doi\s+(?=10\.\d{4,9}\/))/i;
const WORD_RE = /[\p{L}\p{N}]+/gu;
const CONTROL_RE = /[\x00-\x1f\x7f]/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOfArtifact = artifact => typeof artifact?.full_text === 'string' ? artifact.full_text : (typeof artifact?.text === 'string' ? artifact.text : '');

function decodeEntities(value) {
  return value.replace(/&(?:amp|lt|gt|quot|apos|nbsp);/gi, entity => {
    const named = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ' };
    return named[entity.toLowerCase()] ?? entity;
  }).replace(/&#(x[0-9a-f]+|\d+);/gi, (entity, body) => {
    const code = body[0].toLowerCase() === 'x' ? Number.parseInt(body.slice(1), 16) : Number.parseInt(body, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/** NFKC/case/punctuation/whitespace-insensitive title form. */
export function normalizeTitle(title) {
  if (typeof title !== 'string') return '';
  return decodeEntities(title)
    .replace(/<[^>]*>/g, ' ')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/'/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Match the requested bibliographic work; an unknown year cannot verify a specified edition. */
export function matchesRequestedWork(hit, title, from, to) {
  const normalized = normalizeTitle(title);
  if (!normalized || normalizeTitle(hit.title) !== normalized) return false;
  if (!from && !to) return true;
  return Number.isInteger(hit.year)
    && (!from || hit.year >= Number(from.slice(0, 4)))
    && (!to || hit.year <= Number(to.slice(0, 4)));
}

/** Canonical lowercase DOI, accepting doi.org URLs, doi:/DOI prefixes, and paired brackets (e.g. Wiley SICI). */
export function normalizeDoi(doi) {
  if (typeof doi !== 'string') return null;
  let value = decodeEntities(doi).trim();
  if (!value) return null;
  value = value.replace(/^[`"']+/, '').replace(/[`"',.;:。，；]+$/, '').trim();
  if ((value.startsWith('<') && value.endsWith('>'))
      || (value.startsWith('(') && value.endsWith(')'))
      || (value.startsWith('[') && value.endsWith(']'))) {
    const inner = value.slice(1, -1).trim();
    if (/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi(?:\s*:|\s+))?10\.\d{4,9}\//i.test(inner)) {
      value = inner;
    }
  }
  const url = /^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/i.exec(value);
  if (url) {
    try { value = decodeURIComponent(url[1].split(/[?#]/)[0]); }
    catch { return null; }
  } else {
    value = value.replace(DOI_PREFIX_RE, '');
  }
  value = value.trim();
  if (value.startsWith('<') && value.endsWith('>')) {
    value = value.slice(1, -1).trim();
  }
  let prev = '';
  while (value !== prev) {
    prev = value;
    value = value.replace(/[`"',.;:。，；]+$/g, '');
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}'], ['<', '>']]) {
      while (value.endsWith(close)) {
        const opens = value.split(open).length - 1;
        const closes = value.split(close).length - 1;
        if (closes <= opens) break;
        value = value.slice(0, -1);
      }
    }
    value = value.trim();
  }
  if (!/^10\.\d{4,9}\/\S+$/i.test(value) || CONTROL_RE.test(value)) return null;
  return value.toLowerCase();
}

function tokens(value) {
  return normalizeTitle(value).match(WORD_RE) ?? [];
}

function compact(value) {
  return normalizeTitle(value).replace(/\s+/g, '');
}

function tokenCoverage(queryTokens, fieldValue) {
  if (!queryTokens.length) return 0;
  const field = normalizeTitle(fieldValue);
  if (!field) return 0;
  if (compact(queryTokens.join(' ')) && field.replace(/\s+/g, '').includes(compact(queryTokens.join(' ')))) return 1;
  const fieldTokens = new Set(tokens(field));
  let hits = 0;
  for (const token of queryTokens) {
    if (fieldTokens.has(token)) hits += 1;
    else if (/^\d+$/.test(token)) continue;
    else if ([...fieldTokens].some(candidate => candidate.includes(token) || token.includes(candidate))) hits += 1;
  }
  return hits / queryTokens.length;
}

function tokenOverlap(left, right) {
  const a = new Set(tokens(left));
  const b = new Set(tokens(right));
  if (!a.size) return 0;
  let hits = 0;
  for (const token of a) if (b.has(token)) hits += 1;
  return hits / a.size;
}

function fuzzyTokenCoverage(queryTokens, fieldValue) {
  if (!queryTokens.length) return 0;
  const fieldTokens = [...new Set(tokens(fieldValue))];
  let hits = 0;
  for (const queryToken of queryTokens) {
    let best = 0;
    for (const fieldToken of fieldTokens) {
      const maxDistance = Math.max(1, Math.floor(queryToken.length * 0.34));
      const distance = levenshteinWithin(queryToken, fieldToken, maxDistance);
      const edit = distance <= maxDistance ? 1 - distance / Math.max(queryToken.length, fieldToken.length) : 0;
      best = Math.max(best, edit, bigramSimilarity(queryToken, fieldToken));
    }
    if (best >= 0.6) hits += 1;
  }
  return hits / queryTokens.length;
}

function levenshteinWithin(a, b, maxDistance) {
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      rowMin = Math.min(rowMin, current[j]);
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    previous = current;
  }
  return previous[b.length];
}

function bigramSimilarity(a, b) {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const grams = value => {
    const out = new Set();
    for (let i = 0; i < value.length - 1; i += 1) out.add(value.slice(i, i + 2));
    return out;
  };
  const left = grams(a);
  const right = grams(b);
  let overlap = 0;
  for (const gram of left) if (right.has(gram)) overlap += 1;
  return (2 * overlap) / (left.size + right.size);
}

function pageForOffset(artifact, offset) {
  return (artifact.pages ?? []).find(page => offset >= page.start && offset < page.end)
    ?? (artifact.pages ?? []).find(page => offset === page.start && page.start === page.end)
    ?? null;
}

function blockForOffset(artifact, offset, end = offset + 1) {
  const blocks = artifact.blocks ?? [];
  return blocks.find(block => offset >= block.start && end <= block.end && end > block.start)
    ?? blocks.find(block => offset >= block.start && offset < block.end)
    ?? null;
}

function locationAt(artifact, start, end, method, overlap, extra = {}) {
  const firstPage = pageForOffset(artifact, start);
  const lastPage = pageForOffset(artifact, Math.max(start, end - 1)) ?? firstPage;
  const block = blockForOffset(artifact, start, end);
  const pageStart = firstPage?.start ?? 0;
  const pageEnd = lastPage?.end ?? textOfArtifact(artifact).length;
  return {
    start,
    end,
    offset_unit: 'utf16',
    pdf_page: firstPage?.pdf_page ?? null,
    pdf_page_end: lastPage?.pdf_page ?? firstPage?.pdf_page ?? null,
    printed_page: firstPage?.printed_page ?? null,
    block_id: block?.block_id ?? null,
    page_start: pageStart,
    page_end: pageEnd,
    bbox: block?.bbox ?? null,
    method,
    overlap,
    text: textOfArtifact(artifact).slice(start, end),
    ...extra,
  };
}

function literalLocations(artifact, quote) {
  const text = textOfArtifact(artifact);
  if (!text || typeof quote !== 'string' || !quote.length) return [];
  const locations = [];
  let from = 0;
  while (locations.length < 256) {
    const start = text.indexOf(quote, from);
    if (start < 0) break;
    locations.push(locationAt(artifact, start, start + quote.length, 'exact', 1));
    from = start + Math.max(1, quote.length);
  }
  if (locations.length > 1) {
    for (const location of locations) {
      location.ambiguous = true;
      location.occurrences = locations.length;
    }
  }
  return locations;
}

function normalizedTextMap(text) {
  let normalized = '';
  const map = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/u.test(text[index])) {
      const start = index;
      while (index < text.length && /\s/u.test(text[index])) index += 1;
      if (!normalized.endsWith(' ')) {
        normalized += ' ';
        map.push(start);
      }
    } else {
      normalized += text[index];
      map.push(index);
      index += 1;
    }
  }
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === ' ') start += 1;
  while (end > start && normalized[end - 1] === ' ') end -= 1;
  return { normalized: normalized.slice(start, end), map: map.slice(start, end) };
}

/** Locate a literal quote; whitespace-only variants are fuzzy candidates, never exact anchors. */
export function locateCorpusQuote(artifact, quote) {
  const validation = validateParseArtifact(artifact);
  if (!validation.ok || typeof quote !== 'string' || !quote.trim()) return null;
  const exact = literalLocations(artifact, quote);
  if (exact.length) return exact[0];

  const normalizedQuote = quote.replace(/\s+/gu, ' ').trim();
  if (normalizedQuote.length < 6) return null;
  const { normalized, map } = normalizedTextMap(textOfArtifact(artifact));
  const locations = [];
  let from = 0;
  while (locations.length < 256) {
    const match = normalized.indexOf(normalizedQuote, from);
    if (match < 0) break;
    const originalStart = map[match];
    const originalEnd = map[match + normalizedQuote.length - 1] + 1;
    if (Number.isSafeInteger(originalStart) && Number.isSafeInteger(originalEnd)) {
      const actual = textOfArtifact(artifact).slice(originalStart, originalEnd);
      locations.push(locationAt(artifact, originalStart, originalEnd, 'fuzzy', Number(tokenOverlap(quote, actual).toFixed(4)), {
        candidate_only: true,
      }));
    }
    from = match + Math.max(1, normalizedQuote.length);
  }
  if (!locations.length) return null;
  if (locations.length > 1) {
    for (const location of locations) {
      location.ambiguous = true;
      location.occurrences = locations.length;
    }
  }
  return locations[0];
}

function artifactHash(artifact) {
  return createHash('sha256').update(canonicalJson(artifact)).digest('hex');
}

/** Build a validated CorpusAnchor from a parse artifact and a located quote. */
export function buildCorpusAnchor(artifactOrDocument, artifactOrLocation, locationOrOptions = {}, maybeOptions = {}) {
  let document = null;
  let artifact;
  let location;
  let options;
  if (artifactOrDocument?.parse && artifactOrDocument?.provenance && artifactOrLocation?.pages) {
    document = artifactOrDocument;
    artifact = artifactOrLocation;
    location = locationOrOptions;
    options = maybeOptions;
  } else {
    artifact = artifactOrDocument;
    location = artifactOrLocation;
    options = locationOrOptions;
    document = options?.document ?? null;
  }
  const validation = validateParseArtifact(artifact);
  if (!validation.ok) throw new TypeError(`Invalid parse artifact: ${validation.errors.join('; ')}`);
  if (!isObject(location)) throw new TypeError('A located quote is required');
  if (location.method === 'fuzzy' && options.allowFuzzy !== true) {
    throw new TypeError('Fuzzy quote locations are candidates; pass allowFuzzy:true to anchor them explicitly');
  }
  const contextChars = Number.isSafeInteger(options.contextChars) && options.contextChars >= 0 ? options.contextChars : 200;
  const text = textOfArtifact(artifact);
  const start = location.start;
  const end = location.end;
  const method = ANCHOR_METHODS.includes(location.method) ? location.method : 'exact';
  if (method === 'exact') {
    const actual = text.slice(start, end);
    if ((typeof location.text === 'string' && location.text !== actual)
      || (typeof options.quote === 'string' && options.quote !== actual)) {
      throw new TypeError('Exact anchor text does not round-trip from the parse artifact');
    }
  }
  const overlap = location.overlap ?? (method === 'exact' ? 1 : null);
  const anchor = {
    doc_id: artifact.doc_id,
    source_id: options.source_id ?? artifact.source_id ?? document?.source_id ?? artifact.doc_id,
    source_sha256: artifact.source_sha256,
    artifact_sha256: options.artifact_sha256 ?? document?.parse?.artifact?.sha256 ?? artifactHash(artifact),
    parser: artifact.parser,
    method,
    overlap,
    start,
    end,
    offset_unit: 'utf16',
    pdf_page: location.pdf_page ?? null,
    pdf_page_end: location.pdf_page_end ?? location.pdf_page ?? null,
    printed_page: location.printed_page ?? null,
    block_id: location.block_id ?? '',
    page_start: location.page_start ?? 0,
    page_end: location.page_end ?? text.length,
    bbox: location.bbox ?? null,
    context_before: text.slice(Math.max(0, start - contextChars), start),
    context_after: text.slice(end, Math.min(text.length, end + contextChars)),
  };
  const anchorValidation = validateCorpusAnchor(anchor);
  if (!anchorValidation.ok) throw new TypeError(`Invalid corpus anchor: ${anchorValidation.errors.join('; ')}`);
  return anchor;
}

function selectedPages(artifact, pages) {
  if (pages === undefined || pages === null) return null;
  const values = Array.isArray(pages) ? pages : String(pages).split(',').flatMap(part => {
    const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
    if (!match) return [];
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
  });
  const set = new Set(values.map(Number).filter(page => Number.isSafeInteger(page) && page > 0));
  return set.size ? set : null;
}

function rangePages(artifact, start, end) {
  const pages = (artifact.pages ?? []).filter(page => page.start < end && page.end > start);
  return {
    first: pages[0] ?? pageForOffset(artifact, start),
    last: pages.at(-1) ?? pageForOffset(artifact, Math.max(start, end - 1)),
    pages,
  };
}

function mergeRanges(ranges) {
  const sorted = ranges.filter(range => range.end > range.start).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

function blockCandidates(artifact, query, pageSet) {
  const queryTokens = tokens(query);
  if (!queryTokens.length) return [];
  const compactQuery = compact(query);
  return (artifact.blocks ?? []).map(block => {
    if (pageSet && !pageSet.has(block.page)) return null;
    const coverage = Math.max(tokenCoverage(queryTokens, block.text), fuzzyTokenCoverage(queryTokens, block.text));
    const phrase = compactQuery && compact(block.text).includes(compactQuery);
    const similarity = bigramSimilarity(compactQuery, compact(block.text));
    const score = phrase ? 2 + coverage : coverage + similarity * 0.2;
    return score >= 0.5 ? { block, score, exact: phrase } : null;
  }).filter(Boolean).sort((a, b) => b.score - a.score || a.block.start - b.block.start);
}

/**
 * Select bounded, deterministic passages. Exact quotes produce anchors; topic/fuzzy
 * selections are returned as candidate passages and never trigger parsing or anchoring.
 */
export function selectCorpusPassages(artifact, options = {}) {
  if (typeof options === 'string') options = { query: options };
  const validation = validateParseArtifact(artifact);
  if (!validation.ok) throw new TypeError(`Invalid parse artifact: ${validation.errors.join('; ')}`);
  const maxChars = Number.isSafeInteger(options.maxChars) && options.maxChars > 0 ? options.maxChars : 6000;
  const contextChars = Number.isSafeInteger(options.contextChars) && options.contextChars >= 0 ? options.contextChars : 200;
  const maxPassages = Number.isSafeInteger(options.maxPassages) && options.maxPassages > 0 ? options.maxPassages : 8;
  const pageSet = selectedPages(artifact, options.pages);
  const text = textOfArtifact(artifact);
  const query = typeof options.query === 'string' ? options.query.trim() : '';
  const quote = typeof options.quote === 'string' ? options.quote.trim() : '';
  const needle = quote || query;
  const empty = () => ({ passages: [], anchors: [], next: null, truncated: false });

  if (!text.length) return empty();
  let offset = options.offset;
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length)) {
    throw new TypeError('offset must be a safe UTF-16 offset within the artifact');
  }

  const exactLocations = needle ? literalLocations(artifact, needle).filter(location =>
    (!pageSet || pageSet.has(location.pdf_page)) && (offset === undefined || location.end > offset)) : [];
  const located = exactLocations.length ? exactLocations : (needle ? [locateCorpusQuote(artifact, needle)].filter(Boolean)
    .filter(location => (!pageSet || pageSet.has(location.pdf_page)) && (offset === undefined || location.end > offset)) : []);

  let ranges = [];
  let exactForAnchors = [];
  if (located.length) {
    exactForAnchors = located.filter(location => location.method === 'exact');
    for (const location of located.slice(0, maxPassages)) {
      const desired = Math.max(location.end - location.start + contextChars * 2, Math.min(maxChars, location.end - location.start));
      const start = Math.max(offset ?? 0, location.start - contextChars, location.end - desired);
      const end = Math.min(text.length, start + desired, location.end + contextChars);
      ranges.push({ start: Math.min(start, location.start), end: Math.max(end, location.end), candidate_only: location.method === 'fuzzy' });
    }
  } else if (needle) {
    const candidates = blockCandidates(artifact, needle, pageSet);
    if (!candidates.length) return empty();
    for (const candidate of candidates.slice(0, maxPassages)) {
      const block = candidate.block;
      const local = compact(needle) ? block.text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
      const hitStart = local >= 0 ? block.start + local : block.start;
      const hitEnd = local >= 0 ? hitStart + needle.length : block.end;
      const desired = Math.max(hitEnd - hitStart + contextChars * 2, Math.min(maxChars, block.end - block.start));
      const start = Math.max(offset ?? 0, block.start, hitStart - contextChars, hitEnd - desired);
      const end = Math.min(text.length, block.end, start + desired, hitEnd + contextChars);
      ranges.push({ start: Math.min(start, hitStart), end: Math.max(end, hitEnd), candidate_only: !candidate.exact });
    }
  } else {
    const pages = pageSet ? (artifact.pages ?? []).filter(page => pageSet.has(page.pdf_page)) : (artifact.pages ?? []);
    if (pageSet && offset === undefined) {
      for (const page of pages) ranges.push({ start: page.start, end: page.end, candidate_only: false });
    } else {
      const start = offset ?? pages[0]?.start ?? 0;
      const endLimit = pages.length ? pages.at(-1).end : text.length;
      ranges.push({ start, end: endLimit, candidate_only: false });
    }
  }

  ranges = mergeRanges(ranges).sort((a, b) => a.start - b.start);
  if (pageSet) {
    const allowedPages = (artifact.pages ?? []).filter(page => pageSet.has(page.pdf_page));
    const allowedStart = allowedPages[0]?.start ?? 0;
    const allowedEnd = allowedPages.at(-1)?.end ?? text.length;
    for (const range of ranges) {
      range.start = Math.max(range.start, allowedStart);
      range.end = Math.min(range.end, allowedEnd);
    }
  }
  const passages = [];
  let used = 0;
  let next = null;
  for (const range of ranges) {
    if (passages.length >= maxPassages || used >= maxChars) break;
    const start = Math.max(range.start, offset ?? 0);
    const allowed = Math.min(range.end, text.length) - start;
    const length = Math.min(allowed, maxChars - used);
    if (length <= 0) continue;
    const end = start + length;
    const pageInfo = rangePages(artifact, start, end);
    const blockIds = (artifact.blocks ?? []).filter(block => block.start < end && block.end > start).map(block => block.block_id);
    const passage = {
      passage_id: `${artifact.doc_id ?? 'doc'}:${start}:${end}`,
      text: text.slice(start, end),
      start,
      end,
      offset_unit: 'utf16',
      pdf_page: pageInfo.first?.pdf_page ?? null,
      pdf_page_end: pageInfo.last?.pdf_page ?? pageInfo.first?.pdf_page ?? null,
      printed_page: pageInfo.first?.printed_page ?? null,
      block_ids: blockIds,
      context_before: text.slice(Math.max(0, start - contextChars), start),
      context_after: text.slice(end, Math.min(text.length, end + contextChars)),
      truncated: end < range.end,
    };
    if (range.candidate_only) passage.candidate_only = true;
    passages.push(passage);
    used += length;
  }
  const lastPassage = passages.at(-1);
  if (lastPassage && ranges.some(range => range.end > lastPassage.end) && lastPassage.end < text.length) next = lastPassage.end;

  const anchors = [];
  for (const location of exactForAnchors.slice(0, maxPassages)) {
    if (!passages.some(passage => location.start < passage.end && location.end > passage.start)) continue;
    try {
      anchors.push(buildCorpusAnchor(artifact, location, {
        source_id: options.source_id ?? artifact.source_id ?? artifact.doc_id,
        artifact_sha256: options.artifact_sha256,
        contextChars,
      }));
    } catch { /* A fuzzy/invalid location can never become an automatic exact anchor. */ }
  }
  return { passages, anchors, next, truncated: next !== null || passages.some(passage => passage.truncated) };
}
