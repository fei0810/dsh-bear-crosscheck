/**
 * @fileoverview Zotero / Better BibTeX `.bib` 文件解析与附件路径映射。
 */
import { normalizeDoi } from '../src/search/corpus-query.mjs';
import { parseBibAttachmentPaths } from './local-paths.mjs';

function readBalancedValue(src, start) {
  const open = src[start];
  const close = open === '{' ? '}' : '"';
  let depth = open === '{' ? 1 : 0;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (open === '{') {
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return { value: src.slice(start + 1, i), end: i + 1 };
      }
    } else if (ch === close) {
      return { value: src.slice(start + 1, i), end: i + 1 };
    }
    i++;
  }
  return { value: src.slice(start + 1), end: src.length };
}

export function parseZoteroBib(content, bibDir) {
  const byPath = new Map();
  const src = String(content ?? '');
  const headRe = /@([a-zA-Z]+)\s*\{\s*([^,\s{}]+)\s*,/g;
  let m;
  while ((m = headRe.exec(src))) {
    if (m[1].toLowerCase() === 'comment' || m[1].toLowerCase() === 'string') continue;
    let depth = 1;
    let i = m.index + m[0].length;
    let inQuote = false;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') inQuote = !inQuote;
      else if (!inQuote) {
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      i++;
    }
    const body = src.slice(m.index + m[0].length, Math.max(m.index + m[0].length, i - 1));
    headRe.lastIndex = i;

    const fields = {};
    let pos = 0;
    while (pos < body.length) {
      while (pos < body.length && /[\s,]/.test(body[pos])) pos++;
      if (pos >= body.length) break;
      const km = /^([a-zA-Z0-9_-]+)\s*=\s*/.exec(body.slice(pos));
      if (!km) { pos++; continue; }
      const fk = km[1].toLowerCase();
      pos += km[0].length;
      if (pos >= body.length) break;
      let val = '';
      if (body[pos] === '{' || body[pos] === '"') {
        const res = readBalancedValue(body, pos);
        val = res.value;
        pos = res.end;
      } else {
        const bare = /^[^,\s}]+/.exec(body.slice(pos))?.[0] || '';
        val = bare;
        pos += bare.length;
      }
      fields[fk] = val.replace(/\s+/g, ' ').trim();
    }

    const ym = /\b((?:19|20)\d{2})\b/.exec(fields.year || '');
    const meta = {
      title: (fields.title || '').replace(/[{}]/g, '').trim(),
      authors: String(fields.author || '').split(/\s+and\s+/i).map(s => s.replace(/[{}]/g, '').trim()).filter(Boolean),
      year: ym ? Number(ym[1]) : null,
      venue: (fields.journal || fields.booktitle || '').replace(/[{}]/g, '').trim(),
      doi: normalizeDoi(fields.doi || ''),
      abstract: (fields.abstract || '').replace(/[{}]/g, '').trim(),
    };
    for (const p of parseBibAttachmentPaths(fields.file || '', bibDir)) {
      byPath.set(p, meta);
    }
  }
  return { byPath };
}
