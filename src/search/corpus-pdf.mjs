/**
 * @fileoverview Offline, deterministic PDF text structuring for local corpora.
 *
 * PDF.js is deliberately loaded from its Node legacy build.  The loading task
 * receives bytes only (never a URL), eval and remote resource factories are
 * disabled, and Node uses PDF.js's main-thread fallback rather than a Worker.
 * No OCR, shell command, rendering, or network access is performed here.
 */
import {
  getDocument,
  GlobalWorkerOptions,
  version as pdfjsVersion,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import { attachScript, isStatisticalTableCell, readableRun, splitVisualRuns } from './pdf-layout.mjs';
import { sha256 } from '../core/identity.mjs';

const DEFAULT_MAX_PAGES = 200;
const DEFAULT_MAX_CHARS = 2_000_000;
const PAGE_SEPARATOR = '\n\n';
const BLOCK_SEPARATOR = '\n\n';

// Keep this list in sync with the object passed to getDocument below.  The
// identity hash describes the effective extraction/security options, not the
// caller-controlled maxPages/maxChars/signal values.
const LOAD_OPTIONS = Object.freeze({
  isEvalSupported: false,
  useWorkerFetch: false,
  useWasm: false,
  disableFontFace: true,
  useSystemFonts: false,
  stopAtErrors: true,
  disableAutoFetch: true,
  disableStream: true,
  disableRange: true,
  isOffscreenCanvasSupported: false,
  isImageDecoderSupported: false,
  enableXfa: false,
  enableHWA: false,
  maxImageSize: -1,
  canvasMaxAreaInBytes: -1,
  fontExtraProperties: false,
  verbosity: 0,
});

const OPTIONS_IDENTITY = Object.freeze({
  ...LOAD_OPTIONS,
  CMapReaderFactory: 'reject-external-resources',
  StandardFontDataFactory: 'reject-external-resources',
  WasmFactory: 'reject-external-resources',
  worker: 'node-main-thread-fallback',
  layout: 'physical-runs-v1',
});

const OPTIONS_SHA256 = sha256(JSON.stringify(
  Object.fromEntries(Object.entries(OPTIONS_IDENTITY).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
));

const PDFJS_ENTRY_URL = import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs');
const PDFJS_WORKER_MODULE_URL = new URL('./pdf.worker.mjs', PDFJS_ENTRY_URL).href;

class RejectExternalResourceFactory {
  constructor() {}
  async fetch() {
    throw new PdfParseError(
      'PDF_EXTERNAL_RESOURCE_DISABLED',
      'External PDF CMaps, standard fonts, and WASM resources are disabled',
    );
  }
}

class PdfParseError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PdfParseError';
    this.code = code;
    for (const [key, value] of Object.entries(details)) this[key] = value;
  }
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('PDF parsing aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function normalizeLimit(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function copyPdfBytes(bytes) {
  if (bytes instanceof ArrayBuffer) {
    return new Uint8Array(bytes.slice(0));
  }
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
  }
  throw new TypeError('bytes must be a Buffer, Uint8Array, another ArrayBuffer view, or ArrayBuffer');
}

function hasPdfMagic(bytes) {
  return Buffer.from(bytes.subarray(0, Math.min(bytes.length, 1024))).includes(Buffer.from('%PDF-'));
}

function finiteNumber(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function cleanFragment(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[\t\r\n\f\v]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function isCjk(value) {
  return /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/u.test(value);
}

function joinFragments(previous, next, gap, height) {
  if (!previous) return next;
  if (!next) return previous;
  if (isCjk(previous.at(-1)) && isCjk(next[0])) return previous + next;
  const needsSpace = gap > Math.max(0.35, height * 0.1)
    || /\s$/.test(previous)
    || /^\s/.test(next);
  return previous + (needsSpace ? ' ' : '') + next;
}

function joinWrappedLines(previous, next) {
  if (!previous) return next;
  if (!next) return previous;
  if (isCjk(previous.at(-1)) && isCjk(next[0])) return previous + next;
  return `${previous} ${next}`;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function unionBBox(target, bbox) {
  if (!bbox) return target;
  if (!target) return [...bbox];
  target[0] = Math.min(target[0], bbox[0]);
  target[1] = Math.min(target[1], bbox[1]);
  target[2] = Math.max(target[2], bbox[2]);
  target[3] = Math.max(target[3], bbox[3]);
  return target;
}

function geometryForItem(item, index) {
  const transform = Array.isArray(item.transform) ? item.transform : [];
  const x = finiteNumber(transform[4], NaN);
  const y = finiteNumber(transform[5], NaN);
  const text = cleanFragment(item.str);
  const estimatedWidth = [...text].length * Math.max(1, finiteNumber(item.height, 10)) * 0.5;
  const width = Math.abs(finiteNumber(item.width, estimatedWidth));
  const height = Math.abs(finiteNumber(item.height, 10));
  const hasGeometry = Number.isFinite(x) && Number.isFinite(y);
  return {
    text,
    index,
    unsafe: !hasGeometry || item.dir === 'rtl' || item.dir === 'ttb' || Math.abs(transform[1] || 0) > .1 || Math.abs(transform[2] || 0) > .1,
    x: hasGeometry ? x : 0,
    y: hasGeometry ? y : 0,
    width,
    height,
    right: hasGeometry ? x + width : width,
    bbox: hasGeometry ? [x, y, x + width, y + height] : null,
    dir: item.dir === 'rtl' || item.dir === 'ttb' ? item.dir : 'ltr',
  };
}

function groupItemsIntoLines(items, signal) {
  const fragments = [];
  let ordinal = 0;
  for (let index = 0; index < items.length; index++) {
    if ((index & 127) === 0) throwIfAborted(signal);
    const item = items[index];
    if (!item || typeof item.str !== 'string') continue;
    const fragment = geometryForItem(item, index);
    if (!fragment.text) continue;
    fragment.first = fragment.last = ordinal++;
    if (!attachScript(fragments.at(-1), fragment)) fragments.push(fragment);
  }
  fragments.sort((a, b) => b.y - a.y || a.x - b.x || a.index - b.index);

  const lines = [];
  for (const fragment of fragments) {
    let line = lines.at(-1);
    const referenceHeight = Math.max(fragment.height, line?.height ?? 0);
    const tolerance = Math.max(1.25, Math.min(6, referenceHeight * 0.45));
    if (!line || Math.abs(fragment.y - line.y) > tolerance) {
      line = { y: fragment.y, height: fragment.height, items: [] };
      lines.push(line);
    }
    line.items.push(fragment);
    line.height = Math.max(line.height, fragment.height);
  }

  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x || a.index - b.index);
    line.y = median(line.items.map(item => item.y));
    line.height = Math.max(1, median(line.items.map(item => item.height)));
    line.bbox = line.items.reduce((box, item) => unionBBox(box, item.bbox), null);
  }
  return lines;
}

function lineText(items) {
  let text = '';
  let previous = null;
  for (const item of items) {
    if (!previous) {
      text = item.text;
    } else {
      const gap = item.x - previous.right;
      text = joinFragments(text, item.text, gap, Math.max(item.height, previous.height));
    }
    previous = item;
  }
  return text;
}

const TABLE_CAPTION_RE = /^\s*(?:table|tbl\.?)\s+[A-Za-z0-9]+(?:[.:)\s]|$)|^\s*表\s*[0-9一二三四五六七八九十]+/i;
const STAT_SIGNAL_RE = /\bn\s*[=:]\s*\d|[±%]|\bp\s*[<≤>≥=]\s*0?\.\d|\d+\s*\(\s*\d+(?:\.\d+)?%?\s*\)/i;

function detectTableLineFlags(lines) {
  const flags = lines.map(line => {
    const runs = splitVisualRuns(line.items);
    if (runs.length >= 3) return true;
    if (runs.length === 2) {
      const texts = runs.map(lineText);
      if (texts.some(t => isStatisticalTableCell(t) || STAT_SIGNAL_RE.test(t))) return true;
      if (texts.every(t => t.length <= 28)) return true;
    }
    return false;
  });
  // Extend table region below a "Table N" caption across aligned multi-run / numeric rows.
  for (let i = 0; i < lines.length; i++) {
    const full = lineText(lines[i].items);
    if (!TABLE_CAPTION_RE.test(full)) continue;
    let misses = 0;
    for (let j = i + 1; j < lines.length && misses < 2; j++) {
      const runs = splitVisualRuns(lines[j].items);
      const rowStr = lineText(lines[j].items);
      if (runs.length >= 2 || STAT_SIGNAL_RE.test(rowStr) || rowStr.length <= 60) {
        flags[j] = true;
        misses = 0;
      } else {
        misses++;
      }
    }
  }
  return flags;
}

function detectColumnBoundary(lines, pageWidth, tableFlags = []) {
  const candidates = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    if (tableFlags[lineIndex]) continue;
    const line = lines[lineIndex];
    for (let index = 1; index < line.items.length; index++) {
      const left = line.items[index - 1];
      const right = line.items[index];
      const gap = right.x - left.right;
      const midpoint = (left.right + right.x) / 2;
      if (gap < Math.max(10, line.height * 1.5)) continue;
      if (midpoint < pageWidth * 0.2 || midpoint > pageWidth * 0.8) continue;
      const leftText = lineText(line.items.slice(0, index));
      const rightText = lineText(line.items.slice(index));
      if (!leftText || !rightText) continue;
      if (isStatisticalTableCell(leftText) || isStatisticalTableCell(rightText)) continue;
      candidates.push({ lineIndex, midpoint, gap, leftText, rightText });
    }
  }
  if (!candidates.length) return null;

  const clusters = [];
  for (const candidate of candidates) {
    let cluster = clusters.find(entry => Math.abs(entry.center - candidate.midpoint) <= Math.max(12, pageWidth * 0.04));
    if (!cluster) {
      cluster = { center: candidate.midpoint, candidates: [] };
      clusters.push(cluster);
    }
    cluster.candidates.push(candidate);
    cluster.center = median(cluster.candidates.map(entry => entry.midpoint));
  }
  clusters.sort((a, b) => b.candidates.length - a.candidates.length);
  const best = clusters[0];
  const supportingLines = new Set(best.candidates.map(candidate => candidate.lineIndex)).size;
  if (supportingLines < 2) return null;
  const spread = Math.max(...best.candidates.map(candidate => candidate.midpoint))
    - Math.min(...best.candidates.map(candidate => candidate.midpoint));
  if (spread > pageWidth * 0.18) return null;
  return {
    x: median(best.candidates.map(candidate => candidate.midpoint)),
    confidence: Math.min(0.94, 0.82 + supportingLines * 0.02),
    supporting_lines: supportingLines,
  };
}

function splitLineIntoColumns(line, boundary, pageWidth) {
  if (!boundary) {
    return [{ column: null, items: line.items, confidence: 0.99 }];
  }
  const tolerance = Math.max(4, pageWidth * 0.015);
  for (let index = 1; index < line.items.length; index++) {
    const left = line.items[index - 1];
    const right = line.items[index];
    const gap = right.x - left.right;
    const crossesBoundary = left.right <= boundary.x + tolerance && right.x >= boundary.x - tolerance;
    if (gap >= Math.max(10, line.height * 1.5) && crossesBoundary) {
      return [
        { column: 1, items: line.items.slice(0, index), confidence: boundary.confidence },
        { column: 2, items: line.items.slice(index), confidence: boundary.confidence },
      ];
    }
  }
  const box = line.bbox;
  const center = box ? (box[0] + box[2]) / 2 : boundary.x;
  const spansBoundary = box
    ? box[0] < boundary.x - pageWidth * 0.04 && box[2] > boundary.x + pageWidth * 0.04
    : false;
  return [{
    column: spansBoundary ? null : center < boundary.x ? 1 : 2,
    items: line.items,
    confidence: spansBoundary ? 0.95 : boundary.confidence,
  }];
}

function orderColumnRuns(lines, boundary, pageWidth, tableFlags = []) {
  const entries = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    if (tableFlags[lineIndex]) {
      const cells = splitVisualRuns(line.items);
      const cellTexts = cells.map(lineText).filter(Boolean);
      const text = cellTexts.join(' | ');
      const bbox = line.items.reduce((box, item) => unionBBox(box, item.bbox), null);
      const readable = cells.every((cellItems, idx) => readableRun(cellItems, cellTexts[idx] ?? lineText(cellItems)));
      entries.push({ column: null, items: line.items, confidence: 0.96, line: { ...line, bbox }, text, readable, isTableRow: true });
      continue;
    }
    for (const run of splitLineIntoColumns(line, boundary, pageWidth)) {
      for (const items of splitVisualRuns(run.items)) {
        const text = lineText(items);
        const bbox = items.reduce((box, item) => unionBBox(box, item.bbox), null);
        entries.push({ ...run, items, line: { ...line, bbox }, text, readable: readableRun(items, text), isTableRow: false });
      }
    }
  }
  if (!boundary) return entries;

  const ordered = [];
  let segment = [];
  const flush = () => {
    if (!segment.length) return;
    const byColumn = column => segment
      .filter(entry => entry.column === column)
      .sort((a, b) => b.line.y - a.line.y || (a.line.bbox?.[0] ?? 0) - (b.line.bbox?.[0] ?? 0));
    ordered.push(...byColumn(null), ...byColumn(1), ...byColumn(2));
    segment = [];
  };

  for (const entry of entries) {
    if (entry.column === null) {
      flush();
      ordered.push(entry);
    } else {
      segment.push(entry);
    }
  }
  flush();
  return ordered;
}

function entriesToPageBlocks(entries, pdfPage) {
  const blocks = [];
  let current = null;
  let previous = null;
  for (const entry of entries) {
    if (!entry.text) continue;
    const verticalGap = previous ? previous.line.y - entry.line.y : Infinity;
    const paragraphThreshold = previous
      ? Math.max(2.5, Math.max(previous.line.height, entry.line.height) * (entry.isTableRow ? 2.6 : 1.75))
      : Infinity;
    const sameTable = Boolean(current && current.kind === 'table' && entry.isTableRow && verticalGap <= paragraphThreshold && verticalGap >= -entry.line.height);
    const sameParagraph = !entry.isTableRow
      && current
      && current.kind === 'paragraph'
      && current.column === entry.column
      && verticalGap <= paragraphThreshold;
    if (!sameTable && !sameParagraph) {
      current = {
        kind: entry.isTableRow ? 'table' : 'paragraph',
        text: entry.text,
        lines: [entry.text],
        bbox: entry.line.bbox ? [...entry.line.bbox] : null,
        column: entry.column,
        order_confidence: entry.confidence,
        pdf_page: pdfPage,
      };
      blocks.push(current);
    } else {
      current.lines.push(entry.text);
      current.text = sameTable ? `${current.text}\n${entry.text}` : joinWrappedLines(current.text, entry.text);
      current.bbox = unionBBox(current.bbox, entry.line.bbox);
      current.order_confidence = Math.min(current.order_confidence, entry.confidence);
    }
    const end = current.text.length;
    const start = end - entry.text.length;
    const prevSpan = current.spans?.at(-1);
    const sameFlow = prevSpan?.readable && entry.readable && previous && (
      sameTable || (
        previous.items.at(-1).last + 1 === entry.items[0].first &&
        verticalGap > entry.line.height * .6 && verticalGap < paragraphThreshold &&
        Math.abs(previous.line.bbox[0] - entry.line.bbox[0]) < entry.line.height * 2.5
      )
    );
    if (sameFlow) {
      prevSpan.end = end;
      prevSpan.bbox = unionBBox(prevSpan.bbox, entry.line.bbox);
    } else {
      (current.spans ??= []).push({ start, end, readable: entry.readable, bbox: entry.line.bbox && [...entry.line.bbox] });
    }
    previous = entry;
  }

  let cursor = 0;
  for (const block of blocks) {
    block.page_start = cursor;
    block.page_end = cursor + block.text.length;
    cursor = block.page_end + BLOCK_SEPARATOR.length;
    delete block.lines;
    delete block.pdf_page;
  }
  return {
    blocks,
    text: blocks.map(block => block.text).join(BLOCK_SEPARATOR),
  };
}

function safeUtf16Clip(text, limit) {
  let end = Math.min(Math.max(0, limit), text.length);
  if (end > 0 && end < text.length) {
    const before = text.charCodeAt(end - 1);
    const after = text.charCodeAt(end);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
  }
  return end;
}

function clippedPageLength(pageText, blocks, requested) {
  const safeRequested = safeUtf16Clip(pageText, requested);
  let actual = safeRequested;
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    const next = blocks[index + 1];
    if (block.page_start < safeRequested && block.page_end <= safeRequested && (!next || next.page_start > safeRequested)) {
      actual = block.page_end;
      break;
    }
  }
  return actual;
}

function hashText(text) {
  return sha256(Buffer.from(text, 'utf8'));
}

function mapPdfError(error, signal, passwordRequested) {
  if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'AbortException') {
    throw abortError(signal);
  }
  if (error instanceof PdfParseError) throw error;
  if (passwordRequested || error?.name === 'PasswordException' || error?.code === 'PasswordException') {
    throw new PdfParseError('PDF_ENCRYPTED', 'Encrypted PDFs require a password and are not supported');
  }
  if (error?.name === 'InvalidPDFException' || error?.code === 'InvalidPDFException'
    || error?.name === 'FormatException' || error?.name === 'MissingDataException') {
    throw new PdfParseError('PDF_INVALID', 'Invalid or damaged PDF structure');
  }
  throw new PdfParseError('PDF_PARSE_FAILED', 'PDF.js could not parse the document', {
    cause: error,
  });
}

async function loadPdfDocument(data, signal) {
  throwIfAborted(signal);
  // Pin PDF.js's Node fallback module to the installed package.  This prevents
  // an ambient GlobalWorkerOptions.workerSrc from redirecting code loading.
  GlobalWorkerOptions.workerSrc = PDFJS_WORKER_MODULE_URL;
  const task = getDocument({
    ...LOAD_OPTIONS,
    data,
    CMapReaderFactory: RejectExternalResourceFactory,
    StandardFontDataFactory: RejectExternalResourceFactory,
    WasmFactory: RejectExternalResourceFactory,
  });
  let passwordRequested = false;
  task.onPassword = () => {
    passwordRequested = true;
    throw new PdfParseError('PDF_ENCRYPTED', 'Encrypted PDFs require a password and are not supported');
  };
  const onAbort = () => { void task.destroy().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    throwIfAborted(signal);
    const document = await task.promise;
    throwIfAborted(signal);
    // An empty user password can open an encrypted file without onPassword.
    // PDF.js reports a permission array for encrypted documents and null for
    // ordinary PDFs, allowing all encryption to fail explicitly.
    const permissions = await document.getPermissions();
    throwIfAborted(signal);
    if (permissions !== null) {
      throw new PdfParseError('PDF_ENCRYPTED', 'Encrypted PDFs are not supported');
    }
    return document;
  } catch (error) {
    mapPdfError(error, signal, passwordRequested);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Parse local PDF bytes into deterministic page/block text with UTF-16 offsets.
 *
 * bbox values are [x0, y0, x1, y1] in unrotated PDF user-space points with a
 * bottom-left origin.  Offsets are JavaScript UTF-16 code-unit offsets, so an
 * emoji occupies two units.  Page and block hashes cover UTF-8 bytes.
 *
 * @param {Buffer|Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @param {{maxPages?: number, maxChars?: number, signal?: AbortSignal}} [options]
 * @returns {Promise<object>}
 */
export async function parsePdfBytes(bytes, options = {}) {
  const maxPages = normalizeLimit(options?.maxPages, DEFAULT_MAX_PAGES, 'maxPages');
  const maxChars = normalizeLimit(options?.maxChars, DEFAULT_MAX_CHARS, 'maxChars');
  const signal = options?.signal;
  if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function')) {
    throw new TypeError('signal must be an AbortSignal');
  }
  throwIfAborted(signal);

  const data = copyPdfBytes(bytes);
  if (!data.length || !hasPdfMagic(data)) {
    throw new PdfParseError('PDF_INVALID', 'Input does not contain a PDF header');
  }

  let document;
  try {
    document = await loadPdfDocument(data, signal);
  } catch (error) {
    mapPdfError(error, signal, false);
  }

  const warnings = [];
  const pages = [];
  const blocks = [];
  const chunks = [];
  let fullLength = 0;
  let truncated = false;
  let sawExtractableText = false;

  try {
    const pageCount = document.numPages;
    if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
      throw new PdfParseError('PDF_INVALID', 'PDF contains no readable pages');
    }
    const pagesToRead = Math.min(pageCount, maxPages);
    if (pagesToRead < pageCount) {
      truncated = true;
      warnings.push(`page_limit: processed ${pagesToRead} of ${pageCount} pages`);
    }

    for (let pdfPage = 1; pdfPage <= pagesToRead; pdfPage++) {
      throwIfAborted(signal);
      const page = await document.getPage(pdfPage);
      throwIfAborted(signal);
      const textContent = await page.getTextContent({
        includeMarkedContent: false,
        disableNormalization: false,
      });
      throwIfAborted(signal);
      const viewport = page.getViewport({ scale: 1 });
      const lines = groupItemsIntoLines(textContent.items, signal);
      const tableFlags = detectTableLineFlags(lines);
      const boundary = detectColumnBoundary(lines, viewport.width, tableFlags);
      const entries = orderColumnRuns(lines, boundary, viewport.width, tableFlags);
      const structured = entriesToPageBlocks(entries, pdfPage);
      const pageText = structured.text;
      if (pageText.replace(/\s/gu, '').length) sawExtractableText = true;
      if (!pageText) warnings.push(`page ${pdfPage}: no extractable text; OCR not performed`);

      const separator = fullLength > 0 && pageText ? PAGE_SEPARATOR : '';
      const separatorLength = separator.length;
      const available = maxChars - fullLength;
      const required = separatorLength + pageText.length;
      let textToAppend = pageText;
      let pageStart = fullLength + separatorLength;
      let pageEnd = pageStart + textToAppend.length;
      let charTruncated = false;

      if (pageText && required > available) {
        charTruncated = true;
        const requested = available - separatorLength;
        if (requested > 0) {
          const actual = clippedPageLength(pageText, structured.blocks, requested);
          textToAppend = pageText.slice(0, actual);
          pageStart = fullLength + separatorLength;
          pageEnd = pageStart + textToAppend.length;
        } else {
          textToAppend = '';
          pageStart = fullLength;
          pageEnd = fullLength;
        }
      }

      if (!pageText || textToAppend || charTruncated) {
        if (separator && textToAppend) {
          chunks.push(separator);
          fullLength += separatorLength;
        }
        if (textToAppend) {
          chunks.push(textToAppend);
          fullLength += textToAppend.length;
        }
        const pageRecord = {
          pdf_page: pdfPage,
          text: textToAppend,
          start: pageStart,
          end: pageEnd,
          sha256: hashText(textToAppend),
          blocks: [],
          layout: [],
        };
        for (let index = 0; index < structured.blocks.length; index++) {
          const source = structured.blocks[index];
          if (source.page_start >= textToAppend.length) break;
          const localEnd = Math.min(source.page_end, textToAppend.length);
          const text = textToAppend.slice(source.page_start, localEnd);
          if (!text) continue;
          const blockId = `p${pdfPage}-b${index + 1}`;
          const block = {
            block_id: blockId,
            kind: source.kind,
            text,
            start: pageStart + source.page_start,
            end: pageStart + localEnd,
            page: pdfPage,
            page_start: source.page_start,
            page_end: localEnd,
            bbox: source.bbox,
            column: source.column,
            order_confidence: source.order_confidence,
          };
          for (const span of source.spans) {
            const start = source.page_start + span.start;
            const end = Math.min(source.page_start + span.end, localEnd);
            if (start >= end) break;
            const rect = span.bbox && viewport.convertToViewportRectangle(span.bbox);
            pageRecord.layout.push({ start, end, readable: span.readable,
              rect: rect && [Math.min(rect[0],rect[2]), Math.min(rect[1],rect[3]), Math.max(rect[0],rect[2]), Math.max(rect[1],rect[3])].map(Math.round) });
          }
          blocks.push(block);
          pageRecord.blocks.push(blockId);
        }
        pages.push(pageRecord);
      }

      if (charTruncated) {
        truncated = true;
        warnings.push(`char_limit: full_text truncated at ${fullLength} UTF-16 code units`);
        break;
      }
    }

    if (!sawExtractableText) {
      throw new PdfParseError(
        'PDF_NO_TEXT_LAYER',
        'PDF has no extractable text layer; OCR is not performed',
        { page_count: document.numPages, warnings },
      );
    }

    throwIfAborted(signal);
    const fullText = chunks.join('');
    if (fullText.length !== fullLength) {
      throw new PdfParseError('PDF_INTERNAL_ERROR', 'Internal PDF text offset mismatch');
    }
    return {
      parser: {
        name: 'pdfjs-dist',
        version: pdfjsVersion,
        options_sha256: OPTIONS_SHA256,
      },
      page_count: document.numPages,
      text_sha256: hashText(fullText),
      full_text: fullText,
      pages,
      blocks,
      warnings,
      truncated,
    };
  } catch (error) {
    mapPdfError(error, signal, false);
  } finally {
    await document.destroy().catch(() => {});
  }
}
