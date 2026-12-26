/**
 * @fileoverview Pure data model and validators for workspace-scoped bear corpora.
 * Layer 1 (core): no IO, network, clocks, or imports from higher layers.
 * All text offsets are JavaScript UTF-16 code units in half-open [start, end) ranges.
 */

export const CORPUS_SCHEMA_VERSION = 1;

export const ANCHOR_METHODS = Object.freeze(['exact', 'fuzzy', 'none']);

const BLOCK_KINDS = Object.freeze([
  'paragraph',
  'heading',
  'caption',
  'table',
  'table_row',
  'reference',
]);

const HASH_RE = /^[a-f0-9]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPlainObject = value => {
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const isHash = value => typeof value === 'string' && HASH_RE.test(value);
const isSafeId = value => typeof value === 'string' && SAFE_ID_RE.test(value);
const isOffset = value => Number.isSafeInteger(value) && value >= 0;

/** Deterministic compact JSON: recursively sorted object keys, arrays kept in order. */
export function canonicalJson(value) {
  const ancestors = new Set();
  const visit = item => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new TypeError('canonicalJson does not allow non-finite numbers');
      return item;
    }
    if (typeof item !== 'object') throw new TypeError(`canonicalJson does not allow ${typeof item}`);
    if (ancestors.has(item)) throw new TypeError('canonicalJson does not allow cycles');
    ancestors.add(item);
    try {
      if (Array.isArray(item)) return item.map(entry => visit(entry));
      if (!isPlainObject(item)) throw new TypeError('canonicalJson only allows plain objects and arrays');
      const out = {};
      for (const key of Object.keys(item).sort()) out[key] = visit(item[key]);
      return out;
    } finally {
      ancestors.delete(item);
    }
  };
  return JSON.stringify(visit(value));
}

function validateParser(parser, path, errors) {
  if (!isPlainObject(parser)) {
    errors.push(`${path} must be an object`);
    return;
  }
  if (typeof parser.name !== 'string' || !parser.name.trim()) errors.push(`${path}.name must be a non-empty string`);
  if (typeof parser.version !== 'string' || !parser.version.trim()) errors.push(`${path}.version must be a non-empty string`);
  if (!isHash(parser.options_sha256)) errors.push(`${path}.options_sha256 must be lowercase sha256`);
}

/** Validate ParseArtifactV1, including canonical full-text/page/block offset round-trips. */
export function validateParseArtifact(artifact) {
  const errors = [];
  if (!isPlainObject(artifact)) return { ok: false, errors: ['artifact must be an object'] };
  if (artifact.schema_version !== CORPUS_SCHEMA_VERSION) errors.push('schema_version must be 1');
  if (!isSafeId(artifact.doc_id)) errors.push('doc_id must be a safe non-empty string');
  if (!isHash(artifact.source_sha256)) errors.push('source_sha256 must be lowercase sha256');
  validateParser(artifact.parser, 'parser', errors);
  if (!Number.isSafeInteger(artifact.page_count) || artifact.page_count < 0) errors.push('page_count must be a non-negative safe integer');
  const fullText = artifact.full_text ?? artifact.text;
  if (typeof fullText !== 'string') errors.push('full_text must be a string');
  if (artifact.full_text !== undefined && artifact.text !== undefined && artifact.full_text !== artifact.text) {
    errors.push('full_text and text alias disagree');
  }
  if (!isHash(artifact.text_sha256)) errors.push('text_sha256 must be lowercase sha256');
  if (!Array.isArray(artifact.pages)) errors.push('pages must be an array');
  if (!Array.isArray(artifact.blocks)) errors.push('blocks must be an array');

  const pages = new Map();
  if (Array.isArray(artifact.pages)) {
    if (Number.isSafeInteger(artifact.page_count) && artifact.pages.length > artifact.page_count) errors.push('pages length must not exceed page_count');
    let expectedStart = 0;
    let previousPdfPage = 0;
    for (let i = 0; i < artifact.pages.length; i += 1) {
      const page = artifact.pages[i];
      const path = `pages[${i}]`;
      if (!isPlainObject(page)) { errors.push(`${path} must be an object`); continue; }
      if (!Number.isSafeInteger(page.pdf_page) || page.pdf_page < 1) errors.push(`${path}.pdf_page must be a positive integer`);
      if (pages.has(page.pdf_page)) errors.push(`${path}.pdf_page is duplicated`);
      pages.set(page.pdf_page, page);
      if (Number.isSafeInteger(page.pdf_page) && page.pdf_page <= previousPdfPage) errors.push(`${path}.pdf_page must be strictly increasing`);
      if (Number.isSafeInteger(page.pdf_page)) previousPdfPage = page.pdf_page;
      if (page.printed_page !== null && typeof page.printed_page !== 'string') errors.push(`${path}.printed_page must be a string or null`);
      if (typeof page.text !== 'string') errors.push(`${path}.text must be a string`);
      if (!isOffset(page.start) || !isOffset(page.end) || page.end < page.start) errors.push(`${path} has invalid [start,end) offsets`);
      else {
        const joinedBySeparator = i > 0 && page.start === expectedStart + 2
          && typeof fullText === 'string' && fullText.slice(expectedStart, page.start) === '\n\n';
        if (page.start !== expectedStart && !joinedBySeparator) errors.push(`${path}.start must continue the canonical full text`);
        expectedStart = page.end;
        if (typeof fullText === 'string' && fullText.slice(page.start, page.end) !== page.text) errors.push(`${path}.text does not round-trip from full_text`);
      }
      if (!isHash(page.sha256)) errors.push(`${path}.sha256 must be lowercase sha256`);
      if (!Array.isArray(page.blocks) || page.blocks.some(id => typeof id !== 'string')) errors.push(`${path}.blocks must be an array of block ids`);
    }
    if (typeof fullText === 'string' && expectedStart !== fullText.length) errors.push('pages must cover the canonical full text exactly (excluding inter-page separators)');
  }

  const blockIds = new Set();
  if (Array.isArray(artifact.blocks)) {
    for (let i = 0; i < artifact.blocks.length; i += 1) {
      const block = artifact.blocks[i];
      const path = `blocks[${i}]`;
      if (!isPlainObject(block)) { errors.push(`${path} must be an object`); continue; }
      if (typeof block.block_id !== 'string' || !block.block_id) errors.push(`${path}.block_id must be a non-empty string`);
      if (blockIds.has(block.block_id)) errors.push(`${path}.block_id is duplicated`);
      blockIds.add(block.block_id);
      if (!BLOCK_KINDS.includes(block.kind)) errors.push(`${path}.kind is invalid`);
      if (typeof block.text !== 'string') errors.push(`${path}.text must be a string`);
      if (!isOffset(block.start) || !isOffset(block.end) || block.end < block.start) errors.push(`${path} has invalid [start,end) offsets`);
      else if (typeof fullText === 'string' && fullText.slice(block.start, block.end) !== block.text) errors.push(`${path}.text does not round-trip from full_text`);
      const page = pages.get(block.page);
      if (!page) errors.push(`${path}.page does not identify a page`);
      else {
        if (!isOffset(block.page_start) || !isOffset(block.page_end) || block.page_end < block.page_start) {
          errors.push(`${path} has invalid page-local offsets`);
        } else {
          if (typeof page.text === 'string' && page.text.slice(block.page_start, block.page_end) !== block.text) {
            errors.push(`${path}.text does not round-trip from its page-local range`);
          }
          if (isOffset(block.start) && block.start !== page.start + block.page_start) errors.push(`${path}.start does not match page-local offset`);
          if (isOffset(block.end) && block.end !== page.start + block.page_end) errors.push(`${path}.end does not match page-local offset`);
        }
        if (isOffset(block.start) && isOffset(block.end) && (block.start < page.start || block.end > page.end)) errors.push(`${path} extends outside its page`);
      }
      if (block.bbox !== null && (!Array.isArray(block.bbox) || block.bbox.length !== 4 || block.bbox.some(n => typeof n !== 'number' || !Number.isFinite(n)))) {
        errors.push(`${path}.bbox must be null or four finite numbers`);
      }
      if (block.column !== null && block.column !== 1 && block.column !== 2) errors.push(`${path}.column must be null, 1, or 2`);
      if (typeof block.order_confidence !== 'number' || !Number.isFinite(block.order_confidence) || block.order_confidence < 0 || block.order_confidence > 1) {
        errors.push(`${path}.order_confidence must be between 0 and 1`);
      }
    }
  }
  if (Array.isArray(artifact.pages) && Array.isArray(artifact.blocks)) {
    for (const page of artifact.pages) {
      if (!isPlainObject(page) || !Array.isArray(page.blocks)) continue;
      for (const id of page.blocks) if (!blockIds.has(id)) errors.push(`page ${String(page.pdf_page)} references missing block ${String(id)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Validate CorpusAnchor. Returns {ok, errors}; never throws for bad input. */
export function validateCorpusAnchor(anchor) {
  const errors = [];
  if (!isPlainObject(anchor)) return { ok: false, errors: ['anchor must be an object'] };
  if (!isSafeId(anchor.doc_id)) errors.push('doc_id must be a safe non-empty string');
  if (!isSafeId(anchor.source_id)) errors.push('source_id must be a safe non-empty string');
  if (!isHash(anchor.source_sha256)) errors.push('source_sha256 must be lowercase sha256');
  if (!isHash(anchor.artifact_sha256)) errors.push('artifact_sha256 must be lowercase sha256');
  validateParser(anchor.parser, 'parser', errors);
  if (!ANCHOR_METHODS.includes(anchor.method)) errors.push(`method must be one of ${ANCHOR_METHODS.join(', ')}`);
  if (anchor.overlap !== null && (typeof anchor.overlap !== 'number' || !Number.isFinite(anchor.overlap) || anchor.overlap < 0 || anchor.overlap > 1)) {
    errors.push('overlap must be null or a number between 0 and 1');
  }
  if (anchor.method === 'exact' && anchor.overlap !== 1) errors.push('exact anchors require overlap=1');
  if (anchor.method === 'fuzzy' && typeof anchor.overlap !== 'number') errors.push('fuzzy anchors require numeric overlap');
  if (anchor.method === 'none' && anchor.overlap !== null) errors.push('none anchors require overlap=null');
  if (!isOffset(anchor.start) || !isOffset(anchor.end) || anchor.end < anchor.start) errors.push('anchor has invalid [start,end) offsets');
  if (anchor.offset_unit !== 'utf16') errors.push("offset_unit must be 'utf16'");
  if (!Number.isSafeInteger(anchor.pdf_page) || anchor.pdf_page < 1) errors.push('pdf_page must be a positive integer');
  if (!Number.isSafeInteger(anchor.pdf_page_end) || anchor.pdf_page_end < anchor.pdf_page) errors.push('pdf_page_end must be >= pdf_page');
  if (anchor.printed_page !== null && typeof anchor.printed_page !== 'string') errors.push('printed_page must be a string or null');
  if (typeof anchor.block_id !== 'string' || !anchor.block_id) errors.push('block_id must be a non-empty string');
  if (!isOffset(anchor.page_start) || !isOffset(anchor.page_end) || anchor.page_end < anchor.page_start) errors.push('anchor has invalid page range');
  if (isOffset(anchor.start) && isOffset(anchor.end) && isOffset(anchor.page_start) && isOffset(anchor.page_end)
    && (anchor.start < anchor.page_start || anchor.end > anchor.page_end)) errors.push('anchor extends outside its page range');
  if (anchor.bbox !== null && (!Array.isArray(anchor.bbox) || anchor.bbox.length !== 4 || anchor.bbox.some(n => typeof n !== 'number' || !Number.isFinite(n)))) {
    errors.push('bbox must be null or four finite numbers');
  }
  if (typeof anchor.context_before !== 'string') errors.push('context_before must be a string');
  if (typeof anchor.context_after !== 'string') errors.push('context_after must be a string');
  return { ok: errors.length === 0, errors };
}
