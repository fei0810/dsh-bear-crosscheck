/**
 * @fileoverview 宿主大模型低摩擦句子跨度反推对齐器。
 *
 * 解决 LLM 在回填 `sentences[i].original` 时因 LaTeX/Markdown 折行压平、连续空白折叠、
 * 弯直引号规范化导致的 `Keep the original sentences in order` 格式重试税，
 * 同时通过 `normToRaw` 映射返回原稿真实切片，100% 保留用户原始换行与缩进。
 */

import { createHash } from 'node:crypto';

const CITATION_CUE_RE = /\\[a-z]*cite[a-z]*\b|\[\s*(?:\d{1,3}|@[a-zA-Z0-9_.:-]+)[^\]]*\]|\b10\.\d{4,9}\/\S+|\b(?:PMID|arXiv)\s*[:#]?\s*\d+|\([A-Z][A-Za-z'-]+(?:\s+et\s+al\.?|\s*(?:&|and)\s*[A-Z][A-Za-z'-]+)?,\s*(?:19|20)\d{2}[a-z]?\)|（[\u4e00-\u9fff]{2,4}\s*等?\s*[，,]\s*(?:19|20)\d{2}[a-z]?）/iu;
const CLAIM_NUMBER_RE = /(?<!\b(?:19|20))\d+(?:\.\d+)?/;

function foldChar(ch) {
  if (ch === '“' || ch === '”' || ch === '„' || ch === '«' || ch === '»') return '"';
  if (ch === '‘' || ch === '’' || ch === '`') return "'";
  if (ch === '—' || ch === '–' || ch === '−') return '-';
  if (ch === '\u00a0' || ch === '\u3000' || ch === '~') return ' ';
  if (/\s/u.test(ch)) return ' ';
  return ch;
}

function buildNormalizedProjection(src, offset = 0) {
  const normChars = [];
  const normToRawStart = [];
  const normToRawEnd = [];
  let prevSpace = true;
  for (let i = offset; i < src.length; i++) {
    const mapped = foldChar(src[i]);
    if (mapped === ' ') {
      if (prevSpace) {
        if (normToRawEnd.length) normToRawEnd[normToRawEnd.length - 1] = i + 1;
        continue;
      }
      normChars.push(' ');
      normToRawStart.push(i);
      normToRawEnd.push(i + 1);
      prevSpace = true;
    } else {
      normChars.push(mapped);
      normToRawStart.push(i);
      normToRawEnd.push(i + 1);
      prevSpace = false;
    }
  }
  while (normChars.length && normChars.at(-1) === ' ') {
    normChars.pop();
    normToRawStart.pop();
    normToRawEnd.pop();
  }
  return { norm: normChars.join(''), normToRawStart, normToRawEnd };
}

function normalizeNeedle(str) {
  const proj = buildNormalizedProjection(String(str ?? ''), 0);
  return proj.norm;
}

/**
 * 判断两个已匹配句之间或段末未提交的文本间隙是否为无事实断言的纯格式/标题/过渡壳。
 * 若包含任何统计数字、文内引文或超过 140 字符的实质陈述，则绝不允许跳过。
 */
export function isSafeFormattingGap(gapText) {
  const raw = String(gapText ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.length > 140) return false;
  if (CITATION_CUE_RE.test(trimmed)) return false;
  // Strip Markdown heading hashes / bullet markers / LaTeX section wrappers before checking numbers
  const stripped = trimmed
    .replace(/^(?:#{1,6}\s+|[-*>]\s+)+/gm, '')
    .replace(/^\\(?:sub)*section\*?\{([^}]*)\}$/gmu, '$1')
    .trim();
  if (!stripped) return true;
  if (CLAIM_NUMBER_RE.test(stripped)) return false;
  // Pure Markdown/LaTeX section header line without sentence-ending punctuation is safe to skip
  if (/^(?:#{1,6}\s+\S[^\n]{0,80}|\\(?:sub)*section\*?\{[^}]{1,80}\}|\\label\{[^}]{1,60}\})$/u.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * 在 `draft` 自 `cursor` 起定位 `submittedOriginal`：
 * 优先走精确 `indexOf`，失败时回退至空白/折行/弯直引号容错投影并反推原稿真实切片 `[at, end)`。
 */
export function alignSentenceInDraft(draft, cursor, submittedOriginal) {
  const src = String(draft ?? '');
  const sub = String(submittedOriginal ?? '');
  if (!sub.trim()) return null;

  const exactAt = src.indexOf(sub, cursor);
  if (exactAt >= 0 && isSafeFormattingGap(src.slice(cursor, exactAt))) {
    return {
      at: exactAt,
      end: exactAt + sub.length,
      rawOriginal: sub,
      fuzzyAligned: false,
    };
  }

  const needle = normalizeNeedle(sub);
  if (!needle) return null;
  const proj = buildNormalizedProjection(src, cursor);
  const normIdx = proj.norm.indexOf(needle);
  if (normIdx < 0) return null;

  const rawStart = proj.normToRawStart[normIdx];
  // Trim trailing whitespace from the raw end so rawOriginal never swallows trailing newline
  let rawEnd = proj.normToRawEnd[normIdx + needle.length - 1];
  while (rawEnd > rawStart && /\s/u.test(src[rawEnd - 1])) rawEnd--;

  if (!isSafeFormattingGap(src.slice(cursor, rawStart))) return null;
  return {
    at: rawStart,
    end: rawEnd,
    rawOriginal: src.slice(rawStart, rawEnd),
    fuzzyAligned: true,
  };
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineAtOffset(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

/**
 * 为 `file_path` 模式下的逐句核对结果注入源文件 SHA-256、全文件绝对字符坐标（file_char_start/end）、
 * 1-based 行号（line_start/end）以及带真实文件路径与绝对行号的 unified_diff。
 */
export function annotateSentenceFileAnchors(reviewResult, {
  fullFileText = '',
  chunkCharOffset = 0,
  sourceFile = '',
} = {}) {
  if (!reviewResult?.ok || reviewResult.format !== 'crosscheck.review.v1' || typeof fullFileText !== 'string' || !fullFileText) {
    return reviewResult;
  }
  const sourceSha256 = createHash('sha256').update(fullFileText, 'utf8').digest('hex');
  const lineStarts = buildLineStarts(fullFileText);
  const offsetBase = Number.isInteger(chunkCharOffset) && chunkCharOffset > 0 ? chunkCharOffset : 0;

  const items = (reviewResult.items ?? []).map(item => {
    if (!Number.isInteger(item?.at) || typeof item?.original !== 'string') return item;
    const fileCharStart = offsetBase + item.at;
    const fileCharEnd = fileCharStart + item.original.length;
    const lineStart = lineAtOffset(lineStarts, fileCharStart);
    const lineEnd = lineAtOffset(lineStarts, Math.max(fileCharStart, fileCharEnd - 1));
    return {
      ...item,
      file_char_start: fileCharStart,
      file_char_end: fileCharEnd,
      line_start: lineStart,
      line_end: lineEnd,
    };
  });

  // Rebuild file-accurate unified_diff if there are verified revisions
  const edits = items.filter(it => it.decision === 'revise' && it.revision && it.revision !== it.original && Number.isInteger(it.file_char_start));
  let patchPreview = reviewResult.patch_preview;
  if (edits.length) {
    let patchedFull = '';
    let cur = 0;
    for (const ed of edits) {
      if (ed.file_char_start < cur || fullFileText.slice(ed.file_char_start, ed.file_char_end) !== ed.original) continue;
      patchedFull += fullFileText.slice(cur, ed.file_char_start) + ed.revision;
      cur = ed.file_char_end;
    }
    patchedFull += fullFileText.slice(cur);
    const oldLines = fullFileText.split('\n');
    const newLines = patchedFull.split('\n');
    let pre = 0;
    while (pre < oldLines.length && pre < newLines.length && oldLines[pre] === newLines[pre]) pre++;
    let suf = 0;
    while (oldLines.length - 1 - suf >= pre && newLines.length - 1 - suf >= pre && oldLines[oldLines.length - 1 - suf] === newLines[newLines.length - 1 - suf]) suf++;
    if (pre < oldLines.length - suf || pre < newLines.length - suf) {
      const ctx = 1;
      const a0 = Math.max(0, pre - ctx);
      const a1 = Math.min(oldLines.length, oldLines.length - suf + ctx);
      const b1 = Math.min(newLines.length, newLines.length - suf + ctx);
      const cleanPath = (sourceFile || 'draft.md').replace(/[\r\n\t]+/g, '_');
      const hunk = [
        `--- a/${cleanPath}`,
        `+++ b/${cleanPath}`,
        `@@ -${a0 + 1},${a1 - a0} +${a0 + 1},${b1 - a0} @@`,
        ...oldLines.slice(a0, pre).map(l => ` ${l}`),
        ...oldLines.slice(pre, oldLines.length - suf).map(l => `-${l}`),
        ...newLines.slice(pre, newLines.length - suf).map(l => `+${l}`),
        ...oldLines.slice(oldLines.length - suf, a1).map(l => ` ${l}`),
      ].join('\n');
      patchPreview = {
        ...(patchPreview || {}),
        revised_count: edits.length,
        source_file: cleanPath,
        source_sha256: sourceSha256,
        unified_diff: hunk,
      };
    }
  }

  return {
    ...reviewResult,
    source_sha256: sourceSha256,
    items,
    ...(patchPreview ? { patch_preview: patchPreview } : {}),
  };
}
