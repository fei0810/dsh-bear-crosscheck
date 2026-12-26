/**
 * @fileoverview 无 Zotero `.bib` 裸本地 PDF 文件夹轻量元数据嗅探（XMP/Info 字节快扫 + 首 2 页 DOI/标题提取）。
 *
 * 严格遵循奥卡姆剃刀：
 *   1. 零网络请求、零外部依赖；
 *   2. 人类可读文件名（如 `shared.pdf`、`Smith_2024_Autophagy.pdf`）原样保留，仅对出版社机器码文件名
 *      （如 `1-s2.0-S00928674...pdf`、`s41586-023-...pdf`、`nejmoa...pdf`、`2305.12345v2.pdf`）升级为首页论文标题；
 *   3. 拒绝 `10.0xxx/` 合成测试 DOI 及 `References` 之后的参考文献列表 DOI，杜绝误绑他人 DOI。
 */
import { basename, extname } from 'node:path';
import { normalizeDoi } from '../src/search/corpus-query.mjs';

const SYNTHETIC_DOI_RE = /^10\.0\d{3}\//;
const OPAQUE_STEM_PATTERNS = [
  /^1-s2\.0-S[0-9X]+/i,
  /^PIIS[0-9X]+/i,
  /^s\d{5}-\d{3}-\d{4,5}-[0-9a-z]+$/i,
  /^\d{5}_20\d{2}_\d+/,
  /^(?:nejm[a-z]{1,3}\d+|jama[a-z]*\.?\d+|sci(?:ence|adv|translmed|immunol)\.[a-z0-9]+)$/i,
  /^\d{4}\.\d{4,5}(?:v\d+)?$/i,
  /^10\.\d{4,9}[_@]/i,
  /^(?:main|paper|manuscript|article|fulltext|full_text|download|document|preprint|untitled|\d+|[0-9a-f]{16,})(?:[\s_-]*\(\d+\)|[\s_-]+\d+)?$/i,
];

const BOILERPLATE_LINE_RE = /^(?:https?:\/\/|www\.|doi\s*[:=]|10\.\d{4,9}\/|issn\b|vol(?:ume)?\.?\s*\d|issue\s*\d|page\s*\d|\d+\s*(?:of|\/)\s*\d+$|copyright\b|©|all rights reserved|downloaded from|received\b|accepted\b|published\b|open access|article\b|research article$|original article$|letter$|brief communication$|nature$|science$|cell$|the lancet$|the new england journal of medicine$)/i;

export function sanitizeSniffedDoi(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi\s*[:=]\s*/i, '')
    .replace(/[.,;\]>"']+$/, '');
  // Preserve balanced parentheses (e.g. Wiley SICI DOIs) while stripping unmatched trailing ')'
  let openParens = 0;
  for (const ch of cleaned) {
    if (ch === '(') openParens += 1;
    else if (ch === ')') openParens -= 1;
  }
  while (openParens < 0 && cleaned.endsWith(')')) {
    cleaned = cleaned.slice(0, -1).replace(/[.,;]+$/, '');
    openParens += 1;
  }
  const norm = normalizeDoi(cleaned);
  if (!norm || SYNTHETIC_DOI_RE.test(norm) || !/^10\.\d{4,9}\/[a-z0-9._;()/:+-]+$/i.test(norm)) {
    return null;
  }
  return norm;
}

export function isOpaquePdfFilename(filePath) {
  const stem = basename(String(filePath ?? ''), extname(String(filePath ?? ''))).trim();
  if (!stem) return true;
  return OPAQUE_STEM_PATTERNS.some(re => re.test(stem));
}

export function sniffDoiFromPdfBytes(bytes, filePath = '') {
  if (Buffer.isBuffer(bytes) || bytes instanceof Uint8Array) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const head = buf.subarray(0, Math.min(buf.length, 49152)).toString('latin1');
    const tail = buf.length > 49152 ? buf.subarray(Math.max(0, buf.length - 24576)).toString('latin1') : '';
    const sample = `${head}\n${tail}`;
    const xmpPatterns = [
      /<prism:doi>\s*([^<\s]+)\s*<\/prism:doi>/i,
      /<pdfx:doi>\s*([^<\s]+)\s*<\/pdfx:doi>/i,
      /<dc:identifier[^>]*>\s*(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/[^<\s]+)\s*<\/dc:identifier>/i,
      /\/DOI\s*\(\s*(10\.\d{4,9}\/[^)\s\\]+)\s*\)/i,
      /\/Subject\s*\([^)]{0,160}?(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/[^)\s\\]+)/i,
    ];
    for (const re of xmpPatterns) {
      const m = re.exec(sample);
      const doi = m ? sanitizeSniffedDoi(m[1]) : null;
      if (doi) return doi;
    }
  }
  const stem = basename(String(filePath ?? ''), extname(String(filePath ?? ''))).trim();
  const fnMatch = /^(10\.\d{4,9})[_@]([A-Za-z0-9._;()-]+)$/.exec(stem);
  if (fnMatch) {
    const doi = sanitizeSniffedDoi(`${fnMatch[1]}/${fnMatch[2]}`);
    if (doi) return doi;
  }
  return null;
}

function inferCleanTitleFromPage1(pageText) {
  const head = String(pageText ?? '').slice(0, 1800);
  const candidateSegments = [];
  for (const rawLine of head.split(/\r?\n/)) {
    const clean = rawLine.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    if (clean.length <= 220) {
      candidateSegments.push(clean);
    } else {
      // When same-font PDF header lines are merged into one paragraph block, split before URL/DOI/abstract
      for (const seg of clean.split(/\s+(?:https?:\/\/\S+|doi\s*[:=]\s*\S+)|\.\s+/i)) {
        const trimmed = seg.trim();
        if (trimmed) candidateSegments.push(trimmed);
      }
    }
  }
  for (let line of candidateSegments) {
    line = line.replace(/^(?:Nature|Science|Cell|The Lancet|NEJM|JAMA|Article|Research Article|Original Article)\s+(?=[A-Z][a-z]{3,})/, '').trim();
    if (line.length < 14 || line.length > 220) continue;
    if (BOILERPLATE_LINE_RE.test(line)) continue;
    if (/^(?:abstract|summary|introduction|keywords?)\b[:\s]/i.test(line)) break;
    if (/@|\b(?:university|department|institute|hospital|school of|laboratory)\b/i.test(line)) continue;
    const letterCount = (line.match(/[A-Za-z\u4e00-\u9fff]/g) || []).length;
    if (letterCount < Math.min(10, Math.ceil(line.length * 0.45))) continue;
    return line;
  }
  return null;
}

export function extractMetadataFromFirstPages({ pageText = '', byteDoi = '', filePath = '' } = {}) {
  const raw = String(pageText ?? '');
  const refCut = /\n\s*(?:References|REFERENCES|Bibliography|参考文献)\s*\n/.exec(raw);
  const preRef = (refCut ? raw.slice(0, refCut.index) : raw).slice(0, 3600);

  let doi = sanitizeSniffedDoi(byteDoi);
  if (!doi) {
    const labeled = /(?:https?:\/\/(?:dx\.)?doi\.org\/|\bdoi\s*[:=]?\s*)(10\.\d{4,9}\/[^\s<>"']+)/i.exec(preRef);
    if (labeled) doi = sanitizeSniffedDoi(labeled[1]);
  }
  if (!doi) {
    const bare = /\b(10\.\d{4,9}\/[A-Za-z0-9._;()/:+-]{4,80})/.exec(preRef.slice(0, 2200));
    if (bare) doi = sanitizeSniffedDoi(bare[1]);
  }

  const yearMatch = /\b(19[7-9]\d|20[0-3]\d)\b/.exec(preRef.slice(0, 1600));
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const title = isOpaquePdfFilename(filePath) ? inferCleanTitleFromPage1(preRef) : null;

  return {
    doi: doi || null,
    title: title || null,
    year,
    textHead4k: raw.slice(0, 4000),
  };
}
