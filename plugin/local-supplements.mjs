/**
 * @fileoverview 本地闭源文献库补充材料（Supplementary PDF / .csv / .tsv）识别、零依赖解析与主文关联工具。
 */
import { dirname, extname } from 'node:path';
import { normalizeLocalBasename } from './local-paths.mjs';

export const MAX_LOCAL_TABULAR_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 160_000;
const ROWS_PER_PAGE = 35;
const ROWS_PER_BLOCK = 10;

const SUPP_FILENAME_RE = /(?:^|[\s._-])(?:supp(?:l|lement|lementary|lemental)?|si|appendix|extended[_\s-]?data|table[_\s-]?s\d+|s\d+[_\s-]?(?:table|data)|additional[_\s-]?file)(?:$|[\s._-])/i;
const SUPP_QUERY_CUE_RE = /\b(?:table\s*s\d+|supp(?:l|lement|lementary|lemental)?|extended\s+data|appendix|additional\s+file)\b|补充|附表|附件|扩展数据/i;

export function localFileKind(filePath) {
  const ext = extname(String(filePath ?? '')).toLowerCase();
  if (ext === '.csv') return 'csv';
  if (ext === '.tsv') return 'tsv';
  if (ext === '.pdf') return 'pdf';
  return '';
}

export function isSupplementaryFilename(filePath) {
  const kind = localFileKind(filePath);
  if (kind === 'csv' || kind === 'tsv') return true;
  const base = normalizeLocalBasename(filePath).replace(/\.[^.]+$/, '');
  return SUPP_FILENAME_RE.test(base);
}

export function queryMentionsSupplement(query) {
  return SUPP_QUERY_CUE_RE.test(String(query ?? ''));
}

function parseDelimitedRows(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some(cell => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some(cell => cell !== '')) rows.push(row);
  return rows;
}

/**
 * 零依赖 RFC-4180 CSV/TSV 解析为与本地 PDF 一致的 pages/blocks 证据结构。
 */
export function parseLocalTabularBytes(bytes, filePath, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  const kind = localFileKind(filePath) === 'tsv' ? 'tsv' : 'csv';
  const delimiter = kind === 'tsv' ? '\t' : ',';
  const raw = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes ?? '');
  const clean = raw.replace(/^\uFEFF/, '').replace(/\u0000/g, '');
  const rows = parseDelimitedRows(clean, delimiter);
  const baseName = normalizeLocalBasename(filePath);
  if (!rows.length) {
    const emptyText = `File: ${baseName} (empty table)`;
    return {
      full_text: emptyText,
      pages: [{ page: 1, pdf_page: 1, start: 0, end: emptyText.length, text: emptyText }],
      blocks: [{ block_id: 'tbl:1:0', kind: 'table', page: 1, start: 0, end: emptyText.length, text: emptyText }],
      page_count: 1,
      parser: { name: 'local-tabular', version: 'v1' },
    };
  }

  const header = rows[0].map((col, idx) => col || `Col${idx + 1}`);
  const dataRows = rows.length > 1 ? rows.slice(1) : [];
  const lineEntries = dataRows.length
    ? dataRows.map((cells, idx) => {
        const pairs = cells
          .map((val, cIdx) => (val !== '' ? `${header[cIdx] ?? `Col${cIdx + 1}`}: ${val}` : ''))
          .filter(Boolean);
        return `Row ${idx + 1} | ${pairs.join(' | ')}`;
      })
    : [`Header | ${header.join(' | ')}`];

  const cap = Math.max(400, Number(maxChars) || DEFAULT_MAX_CHARS);
  const chunks = [];
  let cursor = 0;
  let truncated = false;
  for (let i = 0; i < lineEntries.length; i++) {
    const line = lineEntries[i];
    const addition = chunks.length === 0 ? line : `\n${line}`;
    if (cursor + addition.length > cap) {
      if (chunks.length === 0) {
        const clipped = line.slice(0, cap);
        chunks.push({ rowIdx: i, start: 0, end: clipped.length, text: clipped });
        cursor = clipped.length;
      }
      truncated = true;
      break;
    }
    const start = chunks.length === 0 ? 0 : cursor + 1;
    chunks.push({ rowIdx: i, start, end: start + line.length, text: line });
    cursor = start + line.length;
  }

  const fullText = chunks.map(c => c.text).join('\n');
  const pages = [];
  for (let p = 0; p < chunks.length; p += ROWS_PER_PAGE) {
    const slice = chunks.slice(p, p + ROWS_PER_PAGE);
    const start = slice[0].start;
    const end = slice[slice.length - 1].end;
    const pageNum = Math.floor(p / ROWS_PER_PAGE) + 1;
    pages.push({ page: pageNum, pdf_page: pageNum, start, end, text: fullText.slice(start, end) });
  }
  const blocks = [];
  for (let b = 0; b < chunks.length; b += ROWS_PER_BLOCK) {
    const slice = chunks.slice(b, b + ROWS_PER_BLOCK);
    const start = slice[0].start;
    const end = slice[slice.length - 1].end;
    const pageNum = Math.floor(b / ROWS_PER_PAGE) + 1;
    blocks.push({
      block_id: `tbl:${pageNum}:${b}`,
      kind: 'table',
      page: pageNum,
      start,
      end,
      text: fullText.slice(start, end),
    });
  }
  return {
    full_text: fullText,
    pages,
    blocks,
    page_count: pages.length,
    truncated,
    parser: { name: 'local-tabular', version: 'v1' },
  };
}

function stemOf(filePath) {
  return normalizeLocalBasename(filePath).replace(/\.[^.]+$/, '').toLowerCase();
}

/**
 * 将补充材料（Supplementary PDF / .csv / .tsv）按 DOI 或同目录文件名前缀关联至主论文 PDF。
 */
export function linkRelatedSupplements(docs = []) {
  for (const doc of docs) {
    delete doc.supplements;
    delete doc.parent_doc_id;
    delete doc.parent_doi;
  }

  const mainsByDoi = new Map();
  const mainsByDir = new Map();
  for (const doc of docs) {
    if (doc.is_supplementary || doc.kind !== 'pdf') continue;
    if (doc.doi && !mainsByDoi.has(doc.doi)) mainsByDoi.set(doc.doi, doc);
    const dir = dirname(doc.path);
    const list = mainsByDir.get(dir) ?? [];
    list.push({ doc, stem: stemOf(doc.path) });
    mainsByDir.set(dir, list);
  }
  for (const list of mainsByDir.values()) {
    list.sort((a, b) => b.stem.length - a.stem.length);
  }

  const attach = (main, supp) => {
    if (!main || !supp || main.doc_id === supp.doc_id) return;
    main.supplements ??= [];
    if (!main.supplements.some(item => item.doc_id === supp.doc_id)) {
      main.supplements.push({
        doc_id: supp.doc_id,
        title: supp.title,
        kind: supp.kind || localFileKind(supp.path) || 'pdf',
        filename: normalizeLocalBasename(supp.path),
      });
    }
    if (!supp.parent_doc_id) supp.parent_doc_id = main.doc_id;
    if (main.doi && !supp.parent_doi) supp.parent_doi = main.doi;
    if (main.doi && !supp.doi) supp.doi = main.doi;
  };

  for (const doc of docs) {
    if (!doc.is_supplementary) continue;
    let main = doc.doi ? mainsByDoi.get(doc.doi) : null;
    if (!main) {
      const dirMains = mainsByDir.get(dirname(doc.path)) ?? [];
      const suppStem = stemOf(doc.path);
      const hit = dirMains.find(cand => cand.stem.length >= 4
        && suppStem.startsWith(cand.stem)
        && suppStem.length > cand.stem.length
        && /^[\s._-]/.test(suppStem.slice(cand.stem.length)));
      main = hit?.doc ?? null;
    }
    if (main) attach(main, doc);
  }

  for (const doc of docs) {
    if (Array.isArray(doc.supplements)) {
      doc.supplements.sort((a, b) => a.filename.localeCompare(b.filename));
    }
  }
  return docs;
}
