/**
 * @fileoverview 整篇草稿（Markdown / LaTeX / BibTeX）引用批量真伪核验与 BibTeX 修复。
 *
 * 零宿主依赖、零新增第三方包；严禁将未发表正文送往外部检索，
 * 严禁把无命中等价于编造 DOI，并严格限制返回字节以适配 DSH / MCP 载荷上限。
 */
import { createHash } from 'node:crypto';
import { normalizeDoi } from '../src/search/corpus-query.mjs';
import { formatNonDestructiveBibtex } from './bibtex-patcher.mjs';
import { detectCitationClaimMismatch, extractInTextCitationContexts } from './citation-context.mjs';
import { selectCitationsNeedingAbstract } from './citation-abstract-enrich.mjs';
import { finalizeBatchAuditSize } from './markdown-report.mjs';
import { detectSafeReferenceLineIndices, formatCompletedReferenceLine, parseStructuredReferenceLine } from './reference-list-parser.mjs';

const ARXIV_RE = /(?:arXiv:\s*|https?:\/\/arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5})(?:v\d+)?/ig;
const PMID_RE = /\bPMID\s*[:#]?\s*(\d{5,10})\b/ig;
const YEAR_RE = /\b((?:19|20)\d{2})\b/;
const SYNTHETIC_DOI_RE = /^10\.0\d{3}\//;
const VALID_DOI_RE = /^10\.\d{4,9}\/\S+$/i;
const PREPRINT_DOI_RE = /^(?:10\.1101\/|10\.48550\/arxiv\.)/i;
const PREPRINT_VENUE_RE = /\b(?:arxiv|biorxiv|medrxiv)\b/i;
const MAX_BATCH_ENTRIES = 25;

const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const cleanText = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const stripOuterBraces = s => cleanText(s).replace(/^[{}]+|[{}]+$/g, '');

export const stripArxivVersion = raw => String(raw ?? '').trim().replace(/v\d+$/i, '').toLowerCase();

function trimBalancedDoi(raw) {
  const pre = cleanText(raw).replace(/[\\{\u3000-\u303f\uff00-\uffef\u4e00-\u9fff].*$/, '');
  const norm = normalizeDoi(pre);
  if (!norm) return pre.replace(/^https?:\/\/(?:dx\.)?doi\.org\/|^doi\s*[:：]?\s*/i, '').replace(/^[`"'<(\[]+|[`"'.。,;:\])>]+$/g, '');
  const idx = pre.toLowerCase().indexOf(norm);
  return idx >= 0 ? pre.slice(idx, idx + norm.length) : norm;
}

function extractDoisFromText(text) {
  const out = [];
  const seen = new Set();
  const push = raw => {
    const doi = trimBalancedDoi(raw);
    if (!doi || !/^10\./.test(doi) || seen.has(doi.toLowerCase())) return;
    seen.add(doi.toLowerCase());
    out.push(doi);
  };
  const stopCls = `\\s\`"'\\]}\\\\{\\u3000-\\u303f\\uff00-\\uffef\\u4e00-\\u9fff`;
  for (const m of String(text ?? '').matchAll(new RegExp(`(?:https?:\\/\\/(?:dx\\.)?doi\\.org\\/|doi:\\s*)(10\\.[^${stopCls}]+)`, 'gi'))) push(m[1]);
  for (const m of String(text ?? '').matchAll(new RegExp(`\\b(10\\.\\d{4,9}\\/[^${stopCls}]+)`, 'gi'))) push(m[1]);
  return out;
}

function normWord(w) {
  return String(w ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
}

export function surnameTokens(raw) {
  const cleaned = cleanText(String(raw ?? '').replace(/[{}]/g, ''));
  if (!cleaned) return [];
  const parts = cleaned.split(/\s+and\s+|[;；、]/i).map(s => s.trim()).filter(Boolean);
  const out = new Set();
  const isVancPair = w => w.length === 2 && /^[A-Z][a-z'-]+$/.test(w[0]) && /^[A-Z]{1,4}$/.test(w[1]);
  for (const rawPart of parts) {
    const part = rawPart.replace(/\s*[,，]?\s*(?:\bet\.?\s*al\.?|等)\s*$/iu, '').replace(/[.,，]+$/, '').trim();
    if (!part || /^(?:et\.?\s*al\.?|others|等)$/iu.test(part)) continue;
    if (/[,，]/.test(part)) {
      const firstSeg = part.split(/[,，]/)[0].trim();
      if (/^[\u4e00-\u9fff]{2,4}$/u.test(firstSeg)) { out.add(firstSeg); continue; }
      const segWords = firstSeg.split(/\s+/).filter(Boolean);
      if (isVancPair(segWords)) { out.add(normWord(segWords[0])); continue; }
      for (const tok of segWords) { const s = normWord(tok); if (s.length >= 2) out.add(s); }
      continue;
    }
    if (/^[\u4e00-\u9fff]{2,4}$/u.test(part)) { out.add(part); continue; }
    const words = part.replace(/[.,]+$/, '').split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const picked = isVancPair(words) ? normWord(words[0]) : normWord(words[words.length - 1]);
    if (picked.length >= 2) out.add(picked);
  }
  return [...out];
}

export function titleTokens(title) {
  const words = cleanText(String(title ?? '').replace(/[{}]/g, ''))
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .match(/[a-z0-9]{2,}|[\u3400-\u9fff]{1,}/g) ?? [];
  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'using', 'based', 'study']);
  return words.filter(w => !stop.has(w));
}

export function titleOverlap(claimed, actual) {
  const a = titleTokens(claimed);
  const b = new Set(titleTokens(actual));
  if (!a.length || !b.size) return 1;
  const hit = a.filter(w => b.has(w)).length;
  return hit / Math.min(a.length, b.size);
}

function stripLatexComments(input) {
  const src = String(input ?? '');
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      out += src.slice(i, i + 2);
      i++;
      continue;
    }
    if (ch === '%') {
      const before = out.slice(out.lastIndexOf('\n') + 1);
      if (/https?:\/\/[^\s{}\\"'<>]*$/.test(before) && /^[0-9a-f]{2}/i.test(src.slice(i + 1, i + 3))) {
        out += ch;
        continue;
      }
      while (i + 1 < src.length && src[i + 1] !== '\n' && src[i + 1] !== '\r') i++;
      continue;
    }
    out += ch;
  }
  return out;
}

const LATEX_FORMAT_RE = /\\(?:(?:[a-z]*cite[a-z]*|bibitem|footnote|documentclass|usepackage)\b|begin\{(?:document|thebibliography)\})/m;

export function detectManuscriptFormat(text, hint = 'auto') {
  if (hint && hint !== 'auto' && ['markdown', 'latex', 'bibtex', 'references'].includes(hint)) return hint;
  const raw = String(text ?? '');
  const cleaned = stripLatexComments(raw);
  if (/^\s*@[a-zA-Z]+\s*\{\s*[^,\s{}]+,/m.test(cleaned)) return 'bibtex';
  if (LATEX_FORMAT_RE.test(cleaned)) return 'latex';
  if (/@[a-zA-Z]+\s*\{\s*[^,\s{}]+,/m.test(cleaned)) return 'bibtex';
  if (LATEX_FORMAT_RE.test(raw)) return 'latex';
  if (detectSafeReferenceLineIndices(raw, 'auto').isPureReferenceList) return 'references';
  return 'markdown';
}

function readBalanced(src, start) {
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

function scanBibtexEntryEnd(text, bodyStart) {
  let depth = 1;
  let inQuote = false;
  let i = bodyStart;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '"' && depth === 1) inQuote = !inQuote;
    else if (!inQuote) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    i++;
  }
  return i;
}

function parseBibtexEntries(text, safeOffset = 0, maxEntries = MAX_BATCH_ENTRIES) {
  const entries = [];
  let totalDetected = 0;
  const headRe = /@([a-zA-Z]+)\s*\{\s*([^,\s{}]+)\s*,/g;
  let m;
  while ((m = headRe.exec(text))) {
    const entryType = m[1].toLowerCase();
    const key = m[2].trim();
    if (['comment', 'preamble', 'string'].includes(entryType)) continue;
    const blockStart = m.index + m[0].length;
    const pos = scanBibtexEntryEnd(text, blockStart);
    headRe.lastIndex = pos;
    totalDetected++;
    if (totalDetected <= safeOffset || entries.length >= maxEntries) continue;

    const rawBlock = text.slice(m.index, pos);
    const body = text.slice(blockStart, Math.max(blockStart, pos - 1));
    const fields = {};
    const extraFields = {};
    let idx = 0;
    while (idx < body.length) {
      while (idx < body.length && /[\s,]/.test(body[idx])) idx++;
      const fm = /^([a-zA-Z0-9_-]+)\s*=\s*/.exec(body.slice(idx));
      if (!fm) { idx++; continue; }
      const rawName = fm[1];
      const fname = rawName.toLowerCase();
      idx += fm[0].length;
      let val = '';
      if (body[idx] === '{' || body[idx] === '"') {
        const res = readBalanced(body, idx);
        val = res.value;
        idx = res.end;
      } else {
        const bare = /^[^,\r\n}]+/.exec(body.slice(idx));
        val = bare ? bare[0] : '';
        idx += val.length;
      }
      const cleanedVal = cleanText(val);
      fields[fname] = cleanedVal;
      if (!['title', 'author', 'journal', 'booktitle', 'year', 'doi', 'eprint', 'archiveprefix'].includes(fname) && cleanedVal) {
        extraFields[rawName] = cleanedVal;
      }
    }
    const doi = fields.doi ? trimBalancedDoi(fields.doi) : '';
    const arxivAll = [...String(fields.eprint || fields.url || '').matchAll(ARXIV_RE)];
    const arxiv = arxivAll[0]?.[1]
      || (/arxiv/i.test(fields.archiveprefix || '') && fields.eprint ? stripArxivVersion(fields.eprint) : '');
    const pmid = fields.pmid ? cleanText(fields.pmid).replace(/\D+/g, '') : ([...String(fields.note || '').matchAll(PMID_RE)][0]?.[1] || '');
    const yearMatch = YEAR_RE.exec(fields.year || '');
    entries.push({
      key,
      raw: cleanText(rawBlock).slice(0, 280),
      rawBlock,
      format: 'bibtex',
      entryType,
      title: fields.title || '',
      author: fields.author || '',
      year: yearMatch ? Number(yearMatch[1]) : null,
      doi,
      arxiv: stripArxivVersion(arxiv),
      pmid,
      venue: fields.journal || fields.booktitle || '',
      extraFields,
    });
  }
  return { entries, totalDetected };
}

function extractExplicitAuthor(line) {
  const stripped = cleanText(line)
    .replace(/^\\bibitem(?:\[[^\]]*\])?\{[^}]+\}\s*/, '')
    .replace(/^(?:\[\d+\]|\d+[.)]\s+|[-*]\s+)/, '');
  const m = /^([A-Z][A-Za-z'-]{1,24}(?:\s+(?:[A-Z]\.?|[a-z]{1,3})){0,2}(?:\s+et\.?\s*al\.?|,\s*[A-Z]\.?(?:\s*[A-Z]\.?)*|\s+and\s+[A-Z][A-Za-z'-]+))\s*[.,(]/.exec(stripped);
  return m ? cleanText(m[1]).slice(0, 80) : '';
}

function extractInlineHints(line, { allowInferredTitle = false } = {}) {
  const dois = extractDoisFromText(line);
  const arxivs = [...String(line ?? '').matchAll(ARXIV_RE)].map(m => stripArxivVersion(m[1])).filter(Boolean);
  const pmids = [...String(line ?? '').matchAll(PMID_RE)].map(m => m[1]).filter(Boolean);
  const yearMatch = YEAR_RE.exec(line);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const author = extractExplicitAuthor(line);
  const quoted = /["“「《]([^"”」》]{10,220})["”」》]/.exec(line)?.[1] || '';
  let title = quoted;
  if (!title && allowInferredTitle && (dois.length || arxivs.length || pmids.length || (author && year))) {
    const segs = cleanText(line)
      .replace(/^\\bibitem(?:\[[^\]]*\])?\{[^}]+\}\s*/, '')
      .replace(/^(?:\[\d+\]|\d+[.)]\s+|[-*]\s+)/, '')
      .split(/\.\s+(?=[A-Z])/)
      .map(s => s.replace(/https?:\/\/\S+|doi:\s*\S+/gi, '').trim())
      .filter(s => s.length >= 16 && !/^\d{4}\b/.test(s));
    title = segs.find(s => !/^[A-Z][a-z-]+\s*(?:,|et al|and)\b/.test(s)) || segs[1] || '';
  }
  return { dois, arxivs, pmids, year, author, title: cleanText(title).slice(0, 220) };
}

export function parseManuscriptCitations(text, format = 'auto', { withMeta = false, offset = 0, maxEntries = MAX_BATCH_ENTRIES, externalBibText = '' } = {}) {
  const src = String(text ?? '');
  const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const cap = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : MAX_BATCH_ENTRIES;
  const detected = detectManuscriptFormat(src, format);
  if (detected === 'bibtex') {
    const { entries, totalDetected } = parseBibtexEntries(src, safeOffset, cap);
    return withMeta ? { entries, totalDetected, format: detected } : entries;
  }

  const entries = [];
  const seen = new Set();
  const externalDefinedKeys = new Set();
  let totalDetected = 0;
  const pushUnique = item => {
    const dedup = item.doi?.toLowerCase()
      || (item.arxiv ? `arxiv:${item.arxiv}` : '')
      || (item.pmid ? `pmid:${item.pmid}` : '')
      || (item.idlessReference && item.title ? `title:${item.title.toLowerCase()}|${item.year || ''}` : '')
      || (item.unresolvedCiteKey ? `citekey:${item.key}` : '')
      || (item.unresolvedNoId ? `noid:${item.key}:${item.raw}` : '')
      || item.key
      || item.raw;
    if (!dedup || seen.has(dedup)) return;
    seen.add(dedup);
    totalDetected++;
    if (totalDetected > safeOffset && entries.length < cap) entries.push(item);
  };

  if (externalBibText && String(externalBibText).trim()) {
    const { entries: extBibEntries } = parseBibtexEntries(String(externalBibText), 0, 1000);
    for (const bibEntry of extBibEntries) {
      externalDefinedKeys.add(bibEntry.key);
      pushUnique(bibEntry);
    }
  }

function stripLatexPrivateCmds(input, { collectCites = null } = {}) {
  const src = stripLatexComments(input);
  const cmdRe = /\\([a-z]*cite[a-z]*|footnote)\b/gi;
  let out = '';
  let last = 0;
  let m;
  while ((m = cmdRe.exec(src))) {
    if (m.index < last) continue;
    let pos = m.index + m[0].length;
    while (pos < src.length && /[\s*]/.test(src[pos])) pos++;
    while (pos < src.length && src[pos] === '[') {
      let j = pos + 1;
      while (j < src.length && src[j] !== ']') { j += src[j] === '\\' ? 2 : 1; }
      if (j >= src.length) break;
      pos = j + 1;
      while (pos < src.length && /\s/.test(src[pos])) pos++;
    }
    if (src[pos] !== '{') continue;
    const balanced = readBalanced(src, pos);
    out += `${src.slice(last, m.index)} `;
    if (collectCites && /cite/i.test(m[1])) collectCites.push(balanced.value);
    last = balanced.end;
    cmdRe.lastIndex = Math.max(cmdRe.lastIndex, last);
  }
  out += src.slice(last);
  return out;
}

  if (detected === 'latex') {
    const texSrc = stripLatexComments(src);
    const definedKeys = new Set(externalDefinedKeys);
    const bibItemRe = /\\bibitem(?:\[([^\]]*)\])?\{([^}]+)\}([\s\S]*?)(?=\\bibitem|\\end\{thebibliography\}|$)/g;
    const cleanBblChunk = s => cleanText(stripLatexPrivateCmds(
      String(s ?? '')
        .replace(/\\(?:url|path)\s*\{([^{}]*)\}/g, ' $1 ')
        .replace(/\\href\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, ' $1 $2 ')
        .replace(/\\bibinfo\s*\{[^{}]*\}\s*\{([^{}]*)\}/g, '$1')
        .replace(/\\(?:emph|textit|textbf|textrm|textsc|textsf)\s*\{([^{}]*)\}/g, '$1')
        .replace(/~/g, ' '),
    ));
    for (const m of texSrc.matchAll(bibItemRe)) {
      const optLabel = cleanBblChunk(m[1] || '');
      const key = m[2].trim();
      definedKeys.add(key);
      const bodyRaw = m[3] || '';
      const newblocks = /\\newblock\b/.test(bodyRaw)
        ? bodyRaw.split(/\\newblock\b/).map(cleanBblChunk).filter(Boolean)
        : [];
      const raw = cleanBblChunk(bodyRaw.replace(/\\newblock\b/g, ' '));
      const hints = extractInlineHints(raw, { allowInferredTitle: true });
      const bblAuthor = (newblocks.length >= 2 ? newblocks[0].replace(/[.,;:\s]+$/, '').slice(0, 120) : '')
        || hints.author
        || optLabel.replace(/\(?\b(?:19|20)\d{2}[a-z]?\)?.*$/, '').trim();
      const bblTitle = (newblocks.length >= 2 && newblocks[1].length >= 12 ? newblocks[1].replace(/[.]+$/, '').trim().slice(0, 220) : '')
        || hints.title;
      const bblYear = hints.year ?? (YEAR_RE.exec(optLabel) ? Number(YEAR_RE.exec(optLabel)[1]) : null);
      const ids = [
        ...hints.dois.map(d => ({ doi: d, arxiv: '', pmid: '' })),
        ...hints.arxivs.map(a => ({ doi: '', arxiv: a, pmid: '' })),
        ...hints.pmids.map(p => ({ doi: '', arxiv: '', pmid: p })),
      ];
      if (ids.length) {
        for (const [i, idObj] of ids.entries()) {
          pushUnique({ key: i === 0 ? key : `${key}_${i + 1}`, raw: raw.slice(0, 280), format: 'latex', entryType: 'article', venue: '', year: bblYear, author: bblAuthor, title: bblTitle, ...idObj });
        }
      } else {
        const hasBibliographicCue = Boolean(bblTitle && (bblYear || bblAuthor));
        pushUnique({
          key, raw: raw.slice(0, 280), format: 'latex', entryType: 'article', venue: '',
          doi: '', arxiv: '', pmid: '', year: bblYear, author: bblAuthor, title: bblTitle,
          ...(hasBibliographicCue ? { idlessReference: true } : {}),
        });
      }
    }
    const strippedForInline = stripLatexPrivateCmds(texSrc.replace(bibItemRe, ' '));
    const inlineHints = extractInlineHints(strippedForInline, { allowInferredTitle: false });
    let texInlineIdx = 0;
    for (const d of inlineHints.dois) pushUnique({ key: `tex_${++texInlineIdx}`, raw: d, format: 'latex', entryType: 'article', venue: '', doi: d, arxiv: '', pmid: '', year: null, author: '', title: '' });
    for (const a of inlineHints.arxivs) pushUnique({ key: `tex_${++texInlineIdx}`, raw: `arXiv:${a}`, format: 'latex', entryType: 'article', venue: '', doi: '', arxiv: a, pmid: '', year: null, author: '', title: '' });
    for (const p of inlineHints.pmids) pushUnique({ key: `tex_${++texInlineIdx}`, raw: `PMID:${p}`, format: 'latex', entryType: 'article', venue: '', doi: '', arxiv: '', pmid: p, year: null, author: '', title: '' });

    const citeGroups = [];
    stripLatexPrivateCmds(texSrc, { collectCites: citeGroups });
    for (const group of citeGroups) {
      for (const key of group.split(',').map(s => s.trim()).filter(Boolean)) {
        if (definedKeys.has(key)) continue;
        pushUnique({ key, raw: `\\cite{${key}}`, format: 'latex', entryType: 'article', doi: '', arxiv: '', pmid: '', year: null, author: '', title: '', venue: '', unresolvedCiteKey: true });
      }
    }
    return withMeta ? { entries, totalDetected, format: detected } : entries;
  }

  const { lines, safeIndices } = detectSafeReferenceLineIndices(src, format === 'auto' ? (detected === 'references' ? 'references' : 'auto') : format);
  for (const [idx, line] of lines.entries()) {
    const numPrefix = /^(?:\[(\d{1,3})\]|(\d{1,3})[.)]\s+)/.exec(line);
    const explicitNum = numPrefix ? Number(numPrefix[1] || numPrefix[2]) : null;
    const isRefLine = Boolean(numPrefix);
    const isSafeRefZone = detected === 'references' || safeIndices.has(idx);
    const hints = extractInlineHints(line, { allowInferredTitle: isRefLine || isSafeRefZone });
    const structured = isSafeRefZone ? parseStructuredReferenceLine(line, explicitNum || (idx + 1)) : null;
    const baseKey = `ref_${explicitNum || (idx + 1)}`;
    const base = {
      format: detected, entryType: 'article', venue: structured?.venue || '',
      year: structured?.year ?? hints.year, author: structured?.author || hints.author, title: structured?.title || hints.title,
      ...(structured?.extraFields && Object.keys(structured.extraFields).length ? { extraFields: structured.extraFields } : {}),
    };
    const hasExplicitId = hints.dois.length || hints.arxivs.length || hints.pmids.length;
    if (hasExplicitId) {
      let multi = 0;
      for (const d of hints.dois) pushUnique({ ...base, key: `${baseKey}${++multi > 1 ? `_${multi}` : ''}`, raw: line.slice(0, 280), doi: d, arxiv: '', pmid: '' });
      for (const a of hints.arxivs) pushUnique({ ...base, key: `${baseKey}${++multi > 1 ? `_${multi}` : ''}`, raw: line.slice(0, 280), doi: '', arxiv: a, pmid: '' });
      for (const p of hints.pmids) pushUnique({ ...base, key: `${baseKey}${++multi > 1 ? `_${multi}` : ''}`, raw: line.slice(0, 280), doi: '', arxiv: '', pmid: p });
    } else if (isSafeRefZone && structured?.title && (structured.year || structured.author)) {
      pushUnique({ ...base, key: baseKey, raw: line.slice(0, 280), doi: '', arxiv: '', pmid: '', idlessReference: true });
    } else if (isRefLine && hints.author && hints.year) {
      pushUnique({ ...base, title: '', key: baseKey, raw: line.slice(0, 120), doi: '', arxiv: '', pmid: '', unresolvedNoId: true });
    }
  }
  return withMeta ? { entries, totalDetected, format: detected } : entries;
}

export function formatBibtexEntry(entry, canonical = null, usedKeys = null) {
  return formatNonDestructiveBibtex(entry, canonical, {
    usedKeys,
    titleOverlapFn: titleOverlap,
    surnameTokensFn: surnameTokens,
    trimDoiFn: trimBalancedDoi,
  });
}

function inferPublishedVersion(entry, hit) {
  const hitDoi = trimBalancedDoi(hit.doi ?? hit.identifiers?.doi ?? '');
  const hitDoiLower = hitDoi.toLowerCase();
  const explicitPubDoi = trimBalancedDoi(hit.published_doi || '');
  const relVersions = Array.isArray(hit.structured_fields?.related_versions) ? hit.structured_fields.related_versions : [];
  const relPub = relVersions.find(v => /is-preprint-of/i.test(String(v?.kind || '')) && v?.doi && !PREPRINT_DOI_RE.test(v.doi));
  const publishedDoi = explicitPubDoi || trimBalancedDoi(relPub?.doi || '');
  const isPeerReviewed = hit.publication_status === 'peer_reviewed'
    || Boolean(publishedDoi)
    || (hit.structured_fields?.is_preprint !== true && Boolean(hitDoi) && !PREPRINT_DOI_RE.test(hitDoiLower) && Boolean(hit.venue) && !PREPRINT_VENUE_RE.test(String(hit.venue)));
  const finalPubDoi = publishedDoi || (isPeerReviewed && hitDoi && !PREPRINT_DOI_RE.test(hitDoiLower) ? hitDoi : '');
  const venueFromRel = Boolean(relPub?.doi) && !explicitPubDoi && (PREPRINT_VENUE_RE.test(String(hit.venue || '')) || PREPRINT_DOI_RE.test(hitDoiLower) || hit.structured_fields?.is_preprint === true);
  return { isPeerReviewed, publishedDoi: finalPubDoi, clearPreprintMeta: venueFromRel };
}

const CONSORTIUM_RE = /\b(?:collaborative|consortium|group|investigators|trialists|committee|commission|network|initiative|working group|study team|alliance)\b/iu;
const isConsortiumAuthorMatch = (entry, hit) => Array.isArray(hit?.authors) && hit.authors.length === 1 && CONSORTIUM_RE.test(hit.authors[0])
  && Boolean(entry?.title && hit?.title && titleTokens(entry.title).length >= 5 && titleOverlap(entry.title, hit.title) >= 0.85)
  && (!entry?.year || !hit?.year || Math.abs(entry.year - hit.year) <= 1);

function hitMatchesEntry(entry, hit, pubInfo) {
  const wantDoi = trimBalancedDoi(entry.doi || '').toLowerCase();
  const hitDoi = trimBalancedDoi(hit.doi ?? hit.identifiers?.doi ?? '').toLowerCase();
  const wantArxiv = stripArxivVersion(entry.arxiv);
  const hitArxiv = stripArxivVersion(hit.identifiers?.arxiv);
  const relVersions = Array.isArray(hit.structured_fields?.related_versions) ? hit.structured_fields.related_versions : [];
  const claimedSurnames = surnameTokens(entry.author);
  const actualSurnames = new Set((hit.authors ?? []).flatMap(a => surnameTokens(a)));
  const authorOk = claimedSurnames.length === 0 || actualSurnames.size === 0 || claimedSurnames.some(s => actualSurnames.has(s)) || isConsortiumAuthorMatch(entry, hit);

  if (wantDoi) {
    const linkedPreprint = String(hit.preprint_doi || '').toLowerCase() === wantDoi
      || (PREPRINT_DOI_RE.test(wantDoi) && relVersions.some(v => /^has-preprint$/i.test(String(v?.kind || '').trim()) && trimBalancedDoi(v?.doi || '').toLowerCase() === wantDoi));
    if (hitDoi !== wantDoi && !linkedPreprint) return false;
  }
  if (wantArxiv) {
    const linkedArxiv = !wantDoi && pubInfo.isPeerReviewed && pubInfo.publishedDoi
      && relVersions.some(v => /^has-preprint$/i.test(String(v?.kind || '').trim()) && stripArxivVersion(v?.arxiv || v?.id || '') === wantArxiv);
    if (hitArxiv !== wantArxiv && !linkedArxiv) return false;
  }
  if (entry.pmid) {
    const hitPmid = String(hit.identifiers?.pmid || '').trim();
    if (hitPmid) {
      if (hitPmid !== String(entry.pmid)) return false;
    } else if (!wantDoi && !wantArxiv) {
      return false;
    }
  }

  if (!wantDoi && !wantArxiv && !entry.pmid) {
    if (claimedSurnames.length > 0 && actualSurnames.size > 0 && !authorOk) return false;
    if (entry.title && hit.title && titleTokens(entry.title).length >= 3 && titleOverlap(entry.title, hit.title) < 0.55) return false;
  }
  return true;
}

function classifyAuditEntry(entry, lookupResult) {
  if (entry.unresolvedCiteKey) {
    return { status: 'unverified', uncheckedKind: 'unresolved_key', reason: `文内引用键 ${entry.key} 缺少对应的 \\bibitem 或 BibTeX 定义，未向外部发送正文检索。`, canonical: null };
  }
  if (entry.unresolvedNoId) {
    return { status: 'unverified', uncheckedKind: 'no_identifier', reason: '缺少 DOI / arXiv / PMID，为保护未发表正文未向外部检索，请补充标识符或使用 BibTeX。', canonical: null };
  }
  const badSyntaxDoi = Boolean(entry.doi) && (!VALID_DOI_RE.test(entry.doi) || SYNTHETIC_DOI_RE.test(entry.doi));
  if (badSyntaxDoi) return { status: 'fabricated_doi', reason: `DOI 格式非法或为占位合成 DOI：${entry.doi}`, canonical: null };
  if (lookupResult?.transportError) return { status: 'unverified', uncheckedKind: 'transport_error', reason: '检索服务暂时不可用，未能核验此条引用。', canonical: null };
  const rawHit = lookupResult?.hit ?? null;
  const pubInfo = rawHit ? inferPublishedVersion(entry, rawHit) : { isPeerReviewed: false, publishedDoi: '', clearPreprintMeta: false };
  const hit = rawHit && hitMatchesEntry(entry, rawHit, pubInfo) ? rawHit : null;
  if (!hit) {
    if (entry.doi && lookupResult?.authoritativeMiss) {
      return { status: 'fabricated_doi', reason: `DOI 登记句柄库确认不存在：${entry.doi}`, canonical: null };
    }
    return {
      status: 'unverified',
      uncheckedKind: 'not_found',
      reason: entry.doi
        ? `未在已启用来源查到 DOI ${entry.doi}，尚未确认不存在，请人工打开官方链接复核。`
        : '公开学术库暂未检索到精确匹配记录，请补充 DOI 或核对题名作者。',
      canonical: null,
    };
  }
  if (hit.structured_fields?.is_retracted === true || hit.retracted === true || hit.publication_status === 'retracted') {
    const retDoi = trimBalancedDoi(hit.doi ?? hit.identifiers?.doi ?? entry.doi ?? '');
    return {
      status: 'retracted',
      retracted: true,
      issues: ['retracted_paper'],
      note: '警告：官方数据库标记该文献已被撤稿（Retracted），请勿作为有效证据直接引用。',
      reason: `撤稿告警：官方记录显示该文献已被撤稿${retDoi ? `（DOI: ${retDoi}）` : ''}，请核查撤稿声明并移除或替换引用。`,
      canonical: { ...hit, publication_status: 'retracted' },
    };
  }

  const entryDoiLower = trimBalancedDoi(entry.doi || '').toLowerCase();
  const isEntryPreprint = Boolean(entry.arxiv) || PREPRINT_DOI_RE.test(entryDoiLower);
  if (isEntryPreprint && pubInfo.isPeerReviewed && pubInfo.publishedDoi && pubInfo.publishedDoi.toLowerCase() !== entryDoiLower) {
    const cleanHit = {
      ...hit, doi: pubInfo.publishedDoi, published_doi: pubInfo.publishedDoi,
      publication_status: 'peer_reviewed', preprint_upgraded: true,
      ...(pubInfo.clearPreprintMeta ? { venue: '', year: null } : {}),
    };
    return {
      status: 'preprint_superseded', canonical: cleanHit,
      reason: `该预印本已有正式同行评审发表版（DOI: ${pubInfo.publishedDoi}${cleanHit.venue ? ` · ${cleanHit.venue}` : ''}${cleanHit.year ? ` · ${cleanHit.year}` : ''}）。`,
    };
  }
  if (entry.title && hit.title && titleTokens(entry.title).length >= 4 && titleOverlap(entry.title, hit.title) < 0.35) {
    return { status: 'title_mismatch', reason: `检索命中论文题名与稿件不一致：实际为「${cleanText(stripOuterBraces(hit.title)).slice(0, 90)}」。`, canonical: hit };
  }

  const claimedSurnames = surnameTokens(entry.author);
  const actualSurnames = new Set((hit.authors ?? []).flatMap(a => surnameTokens(a)));
  const authorMismatch = claimedSurnames.length > 0 && actualSurnames.size > 0 && !claimedSurnames.some(s => actualSurnames.has(s)) && !isConsortiumAuthorMatch(entry, hit);
  const yearMismatch = Boolean(entry.year && hit.year && Math.abs(entry.year - hit.year) > 1);
  if (authorMismatch || yearMismatch) {
    const parts = [];
    if (authorMismatch) parts.push(`提及作者与原论文（${(hit.authors ?? []).slice(0, 3).join(', ') || '未知'}）不符`);
    if (yearMismatch) parts.push(`年份标为 ${entry.year}，实为 ${hit.year}`);
    return { status: 'author_year_mismatch', reason: parts.join('；') + '。', canonical: hit };
  }

  const checked = [
    entry.doi ? 'DOI' : entry.arxiv ? 'arXiv' : entry.pmid ? 'PMID' : null,
    entry.title ? '题名' : null,
    claimedSurnames.length ? '作者' : null,
    entry.year ? '年份' : null,
  ].filter(Boolean);
  const hitResolvedDoi = trimBalancedDoi(hit.published_doi || hit.doi || hit.identifiers?.doi || '');
  const doiCompleted = Boolean(!entry.doi && hitResolvedDoi && VALID_DOI_RE.test(hitResolvedDoi));
  return {
    status: 'verified',
    ...(doiCompleted ? { doiCompleted: true } : {}),
    reason: doiCompleted
      ? `已通过${checked.length ? checked.join('、') : '书目'}核验真伪，并自动补齐官方 DOI（${hitResolvedDoi}）。`
      : (checked.length ? `已核验字段（${checked.join('、')}）与官方记录一致。` : '已在公开学术库核验到对应文献。'),
    canonical: hit,
  };
}

const safeCanonicalUrl = raw => {
  try {
    const u = new URL(String(raw ?? ''));
    return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
};

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('audit_budget_aborted'));
  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(new Error('audit_budget_aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

export async function auditManuscriptCitations({
  draft, sourceFormat = 'auto', offset = 0, lookupPaper, enrichAbstracts = null,
  maxDraftChars = 24000, sourceFile = null, externalBibText = '', linkedBibFiles = [], expandedTexFiles = [],
  usedBibKeys = null, maxResultBytes = 7400, onFullAudit = null,
  signal, timeoutMs = 45000, concurrency = 3,
} = {}) {
  if (typeof draft !== 'string' || !draft.trim() || draft.length > maxDraftChars) {
    return { ok: false, error: `Provide the draft, bibliography, or .bib content (up to ${maxDraftChars.toLocaleString('en-US')} chars) for batch citation audit.` };
  }
  if (signal?.aborted) return { ok: false, status: 'cancelled', error: 'Citation audit cancelled before starting.' };
  const safeOffset = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const { entries: allEntries, totalDetected, format: detectedFormat } = parseManuscriptCitations(draft, sourceFormat, {
    withMeta: true, offset: 0, maxEntries: 500, externalBibText,
  });
  const parsed = allEntries.slice(safeOffset, safeOffset + MAX_BATCH_ENTRIES);
  if (!parsed.length) {
    return { ok: false, error: safeOffset > 0 && totalDetected > 0 ? `Offset ${safeOffset} exceeds total detected citations (${totalDetected}).` : 'No citations, DOIs, arXiv IDs, PMIDs, structured reference lines, or BibTeX entries were detected in the supplied text.' };
  }
  const { byKey: citationContexts, stats: ctxStats } = extractInTextCitationContexts(draft, allEntries, { withStats: true });

  const results = new Array(parsed.length);
  const effectiveTimeout = Math.max(500, timeoutMs);
  const deadline = Date.now() + effectiveTimeout;
  const budgetCtrl = new AbortController();
  const budgetTimer = setTimeout(() => budgetCtrl.abort(), effectiveTimeout);
  const combinedSignal = signal ? AbortSignal.any([signal, budgetCtrl.signal]) : budgetCtrl.signal;
  let cursor = 0;
  let aborted = false;
  let timedOut = false;

  const worker = async () => {
    while (cursor < parsed.length) {
      if (signal?.aborted) { aborted = true; return; }
      if (budgetCtrl.signal.aborted || Date.now() >= deadline) { timedOut = true; return; }
      const idx = cursor++;
      const entry = parsed[idx];
      const badSyntaxDoi = Boolean(entry.doi) && (!VALID_DOI_RE.test(entry.doi) || SYNTHETIC_DOI_RE.test(entry.doi));
      const skipNetwork = entry.unresolvedCiteKey || entry.unresolvedNoId || badSyntaxDoi || typeof lookupPaper !== 'function';
      const lookupRes = skipNetwork
        ? { hit: null }
        : await raceWithSignal(lookupPaper(entry, { signal: combinedSignal }), combinedSignal).catch(err => ({ hit: null, transportError: err?.message || 'lookup_failed' }));
      if (signal?.aborted) { aborted = true; return; }
      if (budgetCtrl.signal.aborted || Date.now() >= deadline) { timedOut = true; return; }
      results[idx] = { entry, verdict: classifyAuditEntry(entry, lookupRes) };
    }
  };

  let abstractsEnriched = 0;
  try {
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), parsed.length) }, () => worker());
    await Promise.all(workers);
    if (!aborted && !timedOut && !combinedSignal.aborted && typeof enrichAbstracts === 'function') {
      const enrichTargets = selectCitationsNeedingAbstract(results.filter(Boolean), citationContexts);
      if (enrichTargets.length) {
        const enrichRes = await raceWithSignal(enrichAbstracts(enrichTargets, { signal: combinedSignal }), combinedSignal).catch(() => ({ enrichedCount: 0 }));
        abstractsEnriched = Number(enrichRes?.enrichedCount) || 0;
      }
    }
  } finally {
    clearTimeout(budgetTimer);
  }

  const firstGapIdx = results.findIndex(r => !r);
  const completedRows = firstGapIdx >= 0 ? results.slice(0, firstGapIdx) : results;
  const unprocessedCount = parsed.length - completedRows.length;

  const usedKeys = usedBibKeys instanceof Set ? usedBibKeys : new Set();
  const items = [];
  const correctedEntries = [];
  const uncheckedCounts = { unresolved_key: 0, no_identifier: 0, transport_error: 0, not_found: 0 };
  let doiCompletedCount = 0;
  let entriesCheckedAgainstAbstract = 0;
  let entriesSkippedNoAbstract = 0;
  let entriesWithoutIntextContext = 0;

  for (const row of completedRows) {
    const { entry } = row;
    let { verdict } = row;
    if (verdict.uncheckedKind && Object.hasOwn(uncheckedCounts, verdict.uncheckedKind)) {
      uncheckedCounts[verdict.uncheckedKind] += 1;
    }
    if (verdict.doiCompleted) doiCompletedCount += 1;
    if (verdict.status === 'verified' && verdict.canonical) {
      const entryCtxs = citationContexts.get(entry.key) ?? [];
      const hasSoleCtx = entryCtxs.some(c => c.soleCitation);
      if (!hasSoleCtx) {
        entriesWithoutIntextContext += 1;
      } else if (cleanText(verdict.canonical.summary || '').length < 60) {
        entriesSkippedNoAbstract += 1;
      } else {
        entriesCheckedAgainstAbstract += 1;
        const claimConflict = detectCitationClaimMismatch(entry, verdict.canonical, entryCtxs);
        if (claimConflict) {
          verdict = { ...verdict, status: 'claim_mismatch', claimMismatchKind: claimConflict.kind, citingSentence: claimConflict.sentence, reason: claimConflict.reason };
        }
      }
    }
    const canonical = verdict.canonical;
    const correctedBibtex = canonical && !verdict.retracted ? formatBibtexEntry(entry, canonical, usedKeys) : '';
    if (correctedBibtex) correctedEntries.push(correctedBibtex);
    const resolvedDoi = trimBalancedDoi(canonical?.published_doi || canonical?.doi || canonical?.identifiers?.doi || '');
    const resolvedUrl = (resolvedDoi && VALID_DOI_RE.test(resolvedDoi))
      ? `https://doi.org/${resolvedDoi}`
      : safeCanonicalUrl(canonical?.url || canonical?.canonical_url || '');
    items.push({
      key: entry.key, raw: entry.raw,
      claimed: { title: entry.title, author: entry.author, year: entry.year, doi: entry.doi, arxiv: entry.arxiv, pmid: entry.pmid },
      status: verdict.status, reason: verdict.reason,
      ...(verdict.uncheckedKind ? { unchecked_reason: verdict.uncheckedKind } : {}),
      ...(verdict.doiCompleted ? { doi_completed: true } : {}),
      ...(verdict.claimMismatchKind ? { claim_mismatch_kind: verdict.claimMismatchKind, citing_sentence: verdict.citingSentence } : {}),
      ...(verdict.retracted ? { retracted: true, issues: verdict.issues, note: verdict.note } : {}),
      canonical: canonical ? {
        title: cleanText(stripOuterBraces(canonical.title)).slice(0, 160), authors: (canonical.authors ?? []).slice(0, 3),
        year: canonical.year ?? null, venue: cleanText(canonical.venue).slice(0, 100),
        doi: resolvedDoi || null, url: resolvedUrl || null, publication_status: canonical.publication_status ?? null,
      } : null,
      ...(correctedBibtex ? { corrected_bibtex: correctedBibtex } : {}),
    });
  }

  const count = status => items.filter(i => i.status === status).length;
  const preprintSuperseded = count('preprint_superseded');
  const fabricatedDoi = count('fabricated_doi');
  const mismatch = count('author_year_mismatch') + count('title_mismatch');
  const claimMismatch = count('claim_mismatch');
  const unverified = count('unverified');
  const retracted = count('retracted');
  const verified = count('verified');
  const resumeCursor = safeOffset + completedRows.length;
  const remainingToAudit = Math.max(0, totalDetected - resumeCursor);
  const truncatedBeyondSlice = Math.max(0, totalDetected - (safeOffset + parsed.length));
  const nextOffset = remainingToAudit > 0 ? resumeCursor : null;
  const summary = {
    total: items.length, detected_total: totalDetected, truncated_entries: truncatedBeyondSlice,
    unprocessed: unprocessedCount, verified,
    issues: preprintSuperseded + fabricatedDoi + mismatch + claimMismatch + retracted,
    preprint_superseded: preprintSuperseded, fabricated_doi: fabricatedDoi, mismatch, unverified,
    ...(unverified > 0 ? { unchecked: uncheckedCounts } : {}),
    ...(retracted > 0 ? { retracted } : {}),
    ...(claimMismatch > 0 ? { claim_mismatch: claimMismatch } : {}),
    ...(doiCompletedCount > 0 ? { doi_completed: doiCompletedCount } : {}),
    ...(abstractsEnriched > 0 ? { abstracts_enriched: abstractsEnriched } : {}),
    ...(ctxStats.cited_sentences_total > 0 ? {
      claim_check_coverage: {
        ...ctxStats,
        entries_checked_against_abstract: entriesCheckedAgainstAbstract,
        entries_skipped_no_abstract: entriesSkippedNoAbstract,
        entries_without_intext_context: entriesWithoutIntextContext,
      },
    } : {}),
    ...(safeOffset > 0 ? { offset: safeOffset } : {}),
    ...(nextOffset !== null ? { next_offset: nextOffset } : {}),
  };
  const completedRefs = (detectedFormat === 'references' || doiCompletedCount > 0)
    ? items.map((it, idx) => formatCompletedReferenceLine(it, safeOffset + idx)).filter(Boolean).join('\n')
    : '';
  const baseOut = {
    format: 'crosscheck.batch_audit.v1', draft_key: digest(draft),
    source_format: detectedFormat,
    ...(sourceFile ? { source_file: sourceFile } : {}),
    ...(Array.isArray(expandedTexFiles) && expandedTexFiles.length ? { expanded_tex_files: expandedTexFiles } : {}),
    ...(Array.isArray(linkedBibFiles) && linkedBibFiles.length ? { linked_bib_files: linkedBibFiles } : {}),
    summary, items, corrected_bibtex: correctedEntries.join('\n\n'),
    ...(completedRefs ? { completed_references: completedRefs } : {}),
  };
  const fullPayload = {
    ok: !(aborted || signal?.aborted),
    status: (aborted || signal?.aborted) ? 'cancelled' : ((timedOut || unprocessedCount > 0) ? 'partial' : 'completed'),
    ...(aborted || signal?.aborted ? { error: 'Citation audit cancelled.' } : {}),
    id: digest([draft, items.map(i => [i.key, i.status, i.canonical?.doi])]),
    ...baseOut,
  };
  if (typeof onFullAudit === 'function') onFullAudit(structuredClone(fullPayload));
  return finalizeBatchAuditSize(structuredClone(fullPayload), { formatBibtexEntry, maxBytes: maxResultBytes });
}
