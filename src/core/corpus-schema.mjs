/**
 * @fileoverview Pure data model and validators for workspace-scoped bear corpora.
 * Layer 1 (core): no IO, network, clocks, or imports from higher layers.
 * All text offsets are JavaScript UTF-16 code units in half-open [start, end) ranges.
 */
import { createHash } from 'node:crypto';

export const CORPUS_SCHEMA_VERSION = 1;

export const DOCUMENT_PARSE_STATES = Object.freeze([
  'metadata_only',
  'queued',
  'parsing',
  'ready',
  'failed',
  'stale',
  'unsupported',
]);

// Lead's landed corpus contract. Origin describes provenance, not file format.
export const SOURCE_ORIGINS = Object.freeze([
  'local_project',
  'local_import',
  'external_oa',
]);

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
const WORKSPACE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPlainObject = value => {
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const isHash = value => typeof value === 'string' && HASH_RE.test(value);
const isSafeId = value => typeof value === 'string' && SAFE_ID_RE.test(value);
const isWorkspaceKey = value => typeof value === 'string' && WORKSPACE_KEY_RE.test(value);
const isOffset = value => Number.isSafeInteger(value) && value >= 0;
const isTimestamp = value => typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value));

const digest = value => createHash('sha256').update(value).digest('hex');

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

function canonicalIdentity(identity) {
  if (typeof identity === 'string') {
    const value = identity.trim().replace(/\\/g, '/').replace(/\/+$/, '').normalize('NFC');
    if (!value) throw new TypeError('workspace identity must not be empty');
    return value;
  }
  if (isPlainObject(identity)) {
    if (typeof identity.workspace_key === 'string' && identity.workspace_key) return identity.workspace_key;
    if (Object.hasOwn(identity, 'identity')) return canonicalIdentity(identity.identity);
    for (const key of ['path', 'workspace_path', 'root']) {
      if (typeof identity[key] === 'string' && identity[key].trim()) return canonicalIdentity(identity[key]);
    }
  }
  throw new TypeError('workspace identity must be a non-empty string or plain object');
}

/** Return an opaque stable workspace key; the absolute identity is never retained. */
export function workspaceKey(identity) {
  if (typeof identity === 'string' && /^ws_[a-f0-9]{32}$/.test(identity)) return identity;
  return `ws_${digest(canonicalIdentity(identity)).slice(0, 32)}`;
}

/** Normalize a workspace-relative path to safe POSIX form without touching the filesystem. */
export function normalizeRelativePath(path) {
  if (typeof path !== 'string' || !path.trim()) throw new TypeError('relative path must be a non-empty string');
  let value = path.trim().replace(/\\/g, '/');
  if (!value || value.startsWith('/') || /^[A-Za-z]:/.test(value) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) {
    throw new TypeError('corpus path must be workspace-relative');
  }
  if (CONTROL_RE.test(value)) throw new TypeError('corpus path contains control characters');
  const parts = [];
  for (const part of value.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw new TypeError('corpus path escapes the workspace');
      parts.pop();
      continue;
    }
    parts.push(part.normalize('NFC'));
  }
  if (!parts.length) throw new TypeError('corpus path must identify a file');
  return parts.join('/');
}

/** Stable opaque source id derived from workspace key and normalized relative path. */
export function sourceId(workspace, relPath) {
  if (!isWorkspaceKey(workspace)) throw new TypeError('invalid workspace key');
  const path = normalizeRelativePath(relPath);
  return `src_${digest(canonicalJson([workspace, path])).slice(0, 32)}`;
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

function validateMetadata(metadata, path, errors) {
  if (!isPlainObject(metadata)) {
    errors.push(`${path} must be an object`);
    return;
  }
  const nullableString = key => {
    if (metadata[key] !== null && typeof metadata[key] !== 'string') errors.push(`${path}.${key} must be a string or null`);
  };
  for (const key of ['title', 'venue', 'doi', 'pmid', 'arxiv_id', 'abstract', 'external_id']) nullableString(key);
  if (metadata.authors !== undefined && !Array.isArray(metadata.authors)) errors.push(`${path}.authors must be an array`);
  else if (Array.isArray(metadata.authors) && metadata.authors.some(author =>
    typeof author !== 'string' && !(isPlainObject(author) && typeof author.name === 'string'))) {
    errors.push(`${path}.authors entries must be strings or objects with name`);
  }
  if (metadata.year !== null && metadata.year !== undefined && !Number.isInteger(metadata.year)) {
    errors.push(`${path}.year must be an integer or null`);
  }
  if (metadata.keywords !== undefined && (!Array.isArray(metadata.keywords)
    || metadata.keywords.some(keyword => typeof keyword !== 'string'))) {
    errors.push(`${path}.keywords must be an array of strings`);
  }
}

/** Validate CorpusIndexV1. Returns {ok, errors}; never throws for bad input. */
export function validateCorpusIndex(index) {
  const errors = [];
  if (!isPlainObject(index)) return { ok: false, errors: ['index must be an object'] };
  if (index.schema_version !== CORPUS_SCHEMA_VERSION) errors.push('schema_version must be 1');
  if (typeof index.corpus_id !== 'string' || !index.corpus_id.trim()) errors.push('corpus_id must be a non-empty string');
  if (!isWorkspaceKey(index.workspace_key)) errors.push('workspace_key must be a safe opaque key');
  if (!Number.isSafeInteger(index.revision) || index.revision < 0) errors.push('revision must be a non-negative safe integer');
  if (!isTimestamp(index.created_at)) errors.push('created_at must be an ISO timestamp');
  if (!isTimestamp(index.updated_at)) errors.push('updated_at must be an ISO timestamp');
  if (isTimestamp(index.created_at) && isTimestamp(index.updated_at) && Date.parse(index.updated_at) < Date.parse(index.created_at)) {
    errors.push('updated_at must not precede created_at');
  }
  if (index.index_sha256 !== null && !isHash(index.index_sha256)) errors.push('index_sha256 must be lowercase sha256 or null');
  if (!isPlainObject(index.documents)) {
    errors.push('documents must be an object keyed by source_id');
    return { ok: errors.length === 0, errors };
  }
  if (!isPlainObject(index.aliases)) errors.push('aliases must be an object keyed by normalized relative path');

  const docIds = new Set();
  for (const [sourceIdKey, document] of Object.entries(index.documents)) {
    const result = validateDocumentRecord(document);
    if (!result.ok) errors.push(...result.errors.map(error => `documents.${sourceIdKey}: ${error}`));
    if (document?.source_id !== sourceIdKey) errors.push(`documents.${sourceIdKey}.source_id does not match its key`);
    if (typeof document?.doc_id === 'string' && document.doc_id) {
      if (docIds.has(document.doc_id)) errors.push(`duplicate doc_id ${document.doc_id}`);
      docIds.add(document.doc_id);
    }
  }
  if (isPlainObject(index.aliases)) {
    for (const [alias, target] of Object.entries(index.aliases)) {
      let normalized = null;
      try { normalized = normalizeRelativePath(alias); } catch { /* reported below */ }
      if (normalized !== alias) errors.push(`aliases.${alias} is not a normalized relative path`);
      const document = index.documents[target];
      if (!document) errors.push(`aliases.${alias} points to missing source_id ${String(target)}`);
      else if (document.path !== alias) errors.push(`aliases.${alias} does not match document path ${String(document.path)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Validate DocumentRecordV1. Returns {ok, errors}; never throws for bad input. */
export function validateDocumentRecord(document) {
  const errors = [];
  if (!isPlainObject(document)) return { ok: false, errors: ['document must be an object'] };
  if (!isSafeId(document.source_id)) errors.push('source_id must be a safe non-empty string');
  if (document.doc_id !== null && !isSafeId(document.doc_id)) errors.push('doc_id must be a safe string or null');
  try {
    if (normalizeRelativePath(document.path) !== document.path) errors.push('path must be normalized');
  } catch { errors.push('path must be a normalized workspace-relative path'); }

  validateMetadata(document.metadata, 'metadata', errors);

  if (!isPlainObject(document.file)) errors.push('file must be an object');
  else {
    if (!Number.isSafeInteger(document.file.bytes) || document.file.bytes < 0) errors.push('file.bytes must be a non-negative safe integer');
    if (typeof document.file.fs_version !== 'string' || !document.file.fs_version) errors.push('file.fs_version must be a non-empty string');
    if (typeof document.file.mtime_ms !== 'number' || !Number.isFinite(document.file.mtime_ms) || document.file.mtime_ms < 0) {
      errors.push('file.mtime_ms must be a non-negative finite number');
    }
    if (document.file.sha256 !== null && !isHash(document.file.sha256)) errors.push('file.sha256 must be lowercase sha256 or null');
  }

  if (!isPlainObject(document.parse)) errors.push('parse must be an object');
  else {
    if (!DOCUMENT_PARSE_STATES.includes(document.parse.state)) errors.push(`parse.state must be one of ${DOCUMENT_PARSE_STATES.join(', ')}`);
    if (document.parse.parser !== null) validateParser(document.parse.parser, 'parse.parser', errors);
    if (document.parse.artifact !== null) {
      if (!isPlainObject(document.parse.artifact)) errors.push('parse.artifact must be an object or null');
      else {
        try {
          if (normalizeRelativePath(document.parse.artifact.path) !== document.parse.artifact.path) errors.push('parse.artifact.path must be normalized');
        } catch { errors.push('parse.artifact.path must be a normalized relative path'); }
        if (!isHash(document.parse.artifact.sha256)) errors.push('parse.artifact.sha256 must be lowercase sha256');
        if (!Number.isSafeInteger(document.parse.artifact.bytes) || document.parse.artifact.bytes < 0) errors.push('parse.artifact.bytes must be a non-negative safe integer');
      }
    }
    if (document.parse.error !== null) {
      if (!isPlainObject(document.parse.error)) errors.push('parse.error must be an object or null');
      else {
        if (typeof document.parse.error.code !== 'string' || !document.parse.error.code) errors.push('parse.error.code must be a non-empty string');
        if (typeof document.parse.error.message !== 'string') errors.push('parse.error.message must be a string');
        if (typeof document.parse.error.retryable !== 'boolean') errors.push('parse.error.retryable must be boolean');
      }
    }
    if (!isTimestamp(document.parse.updated_at)) errors.push('parse.updated_at must be an ISO timestamp');
    if (document.parse.state === 'ready' && (document.parse.parser === null || document.parse.artifact === null)) {
      errors.push('ready documents require parser and artifact');
    }
    if (document.parse.state === 'failed' && document.parse.error === null) errors.push('failed documents require parse.error');
  }

  if (!isPlainObject(document.provenance)) errors.push('provenance must be an object');
  else {
    if (!SOURCE_ORIGINS.includes(document.provenance.origin)) errors.push(`provenance.origin must be one of ${SOURCE_ORIGINS.join(', ')}`);
    if (!isTimestamp(document.provenance.imported_at)) errors.push('provenance.imported_at must be an ISO timestamp');
    if (document.provenance.source_uri !== null && typeof document.provenance.source_uri !== 'string') {
      errors.push('provenance.source_uri must be a string or null');
    }
  }
  return { ok: errors.length === 0, errors };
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

/** Create a deterministic empty CorpusIndexV1. `now` is injected to keep tests reproducible. */
export function createCorpusIndex(workspace, { now = '1970-01-01T00:00:00.000Z' } = {}) {
  if (!isWorkspaceKey(workspace)) throw new TypeError('createCorpusIndex requires a valid workspace key');
  const timestamp = now instanceof Date ? now.toISOString() : now;
  const index = {
    schema_version: CORPUS_SCHEMA_VERSION,
    corpus_id: `corp-${workspace.replace(/^ws_/, '').slice(0, 24)}`,
    workspace_key: workspace,
    revision: 0,
    created_at: timestamp,
    updated_at: timestamp,
    index_sha256: null,
    documents: {},
    aliases: {},
  };
  const result = validateCorpusIndex(index);
  if (!result.ok) throw new TypeError(`Invalid corpus index: ${result.errors.join('; ')}`);
  return index;
}
