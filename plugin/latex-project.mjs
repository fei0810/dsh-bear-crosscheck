/**
 * @fileoverview 受控多文件 LaTeX 工程（\input / \include / \subfile）与已编译 .bbl 展开工具。
 *
 * 硬约束：
 *   1. 所有子文件必须经 `readDraftFile` 通过 `workspaceRoots` realpath 边界校验；
 *   2. 严格剔除未转义 `%` 注释行内的 `\input`，防止误读已废弃旧草稿；
 *   3. 环路检测（activeStack）+ 最大递归深度（3）+ 最大展开文件数（30）+ 最大总字符数（200,000）。
 */
import { basename, dirname, extname, join } from 'node:path';

const LATEX_INCLUDE_CMD_RE = /\\(input|include|subfile)\s*\{([^}#%\r\n]+)\}/g;

function normalizePosixRel(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function buildIncludeCandidates(rawSpec, currentDir, rootDir) {
  const clean = String(rawSpec ?? '').trim().replace(/^["']|["']$/g, '');
  if (!clean || clean.includes('\0') || clean.length > 240) return [];
  const ext = extname(clean).toLowerCase();
  const variants = ext ? [clean] : [`${clean}.tex`, clean];
  const bases = [];
  for (const dir of [currentDir, rootDir, '']) {
    const normDir = dir && dir !== '.' ? normalizePosixRel(dir) : '';
    if (!bases.includes(normDir)) bases.push(normDir);
  }
  const out = [];
  for (const base of bases) {
    for (const v of variants) {
      const joined = base && !v.startsWith('/') && !v.startsWith('~')
        ? normalizePosixRel(join(base, v))
        : normalizePosixRel(v);
      if (joined && !out.includes(joined)) out.push(joined);
    }
  }
  return out;
}

/**
 * 展开主 `.tex` 中的受控子章节文件（仅在 `batch_citations` 全稿引用索引与联审前启用）。
 */
export async function expandLatexWorkspaceManuscript({
  rootContent,
  rootRelativePath = '',
  rootRealPath = '',
  workspaceRoots = [],
  readDraftFile,
  maxDepth = 3,
  maxFiles = 30,
  maxChars = 200_000,
} = {}) {
  const text = String(rootContent ?? '');
  if (typeof readDraftFile !== 'function' || !Array.isArray(workspaceRoots) || !workspaceRoots.length) {
    return { content: text, expandedTexFiles: [], expandedBblFiles: [] };
  }
  const isTexLike = rootRelativePath.toLowerCase().endsWith('.tex')
    || /\\(?:documentclass|begin\{document\}|input\s*\{|include\s*\{|subfile\s*\{)/.test(text);
  if (!isTexLike) {
    return { content: text, expandedTexFiles: [], expandedBblFiles: [] };
  }

  const rootDir = rootRelativePath && rootRelativePath.includes('/') ? dirname(rootRelativePath) : '';
  const expandedTexFiles = [];
  const expandedBblFiles = [];
  let expandedCount = 0;
  let budgetChars = text.length;

  async function expandNode(srcText, currentRelPath, depth, activeRealStack) {
    if (depth >= maxDepth || expandedCount >= maxFiles) return srcText;
    const currentDir = currentRelPath && currentRelPath.includes('/') ? dirname(currentRelPath) : rootDir;
    const lines = srcText.split('\n');
    const outLines = [];

    for (const line of lines) {
      // Split line into active code vs unescaped `%` comment tail so commented `\input` is never expanded
      const commentMatch = /(?<!\\)%/.exec(line);
      const codePart = commentMatch ? line.slice(0, commentMatch.index) : line;
      const commentPart = commentMatch ? line.slice(commentMatch.index) : '';
      if (!codePart.includes('\\') || !LATEX_INCLUDE_CMD_RE.test(codePart)) {
        LATEX_INCLUDE_CMD_RE.lastIndex = 0;
        outLines.push(line);
        continue;
      }
      LATEX_INCLUDE_CMD_RE.lastIndex = 0;

      let cursor = 0;
      let rebuilt = '';
      for (const m of codePart.matchAll(LATEX_INCLUDE_CMD_RE)) {
        rebuilt += codePart.slice(cursor, m.index);
        cursor = m.index + m[0].length;
        if (expandedCount >= maxFiles) {
          rebuilt += m[0];
          continue;
        }
        const candidates = buildIncludeCandidates(m[2], currentDir, rootDir);
        let loaded = null;
        for (const cand of candidates) {
          const res = await readDraftFile(cand, { workspaceRoots });
          if (res?.ok) {
            loaded = res;
            break;
          }
        }
        if (!loaded || activeRealStack.has(loaded.realPath)) {
          rebuilt += m[0];
          continue;
        }
        const projectedChars = budgetChars - m[0].length + loaded.content.length;
        if (projectedChars > maxChars) {
          rebuilt += m[0];
          continue;
        }
        expandedCount += 1;
        budgetChars = projectedChars;
        if (loaded.ext === '.bbl') {
          if (!expandedBblFiles.includes(loaded.relativePath)) expandedBblFiles.push(loaded.relativePath);
        } else if (!expandedTexFiles.includes(loaded.relativePath)) {
          expandedTexFiles.push(loaded.relativePath);
        }
        const nextStack = new Set(activeRealStack);
        nextStack.add(loaded.realPath);
        const childExpanded = loaded.ext === '.tex'
          ? await expandNode(loaded.content, loaded.relativePath, depth + 1, nextStack)
          : loaded.content;
        rebuilt += `\n% [crosscheck-include: ${loaded.relativePath}]\n${childExpanded}\n`;
      }
      rebuilt += codePart.slice(cursor) + commentPart;
      outLines.push(rebuilt);
    }
    return outLines.join('\n');
  }

  const initialStack = new Set(rootRealPath ? [rootRealPath] : []);
  const expandedContent = await expandNode(text, rootRelativePath, 0, initialStack);
  return {
    content: expandedContent,
    expandedTexFiles,
    expandedBblFiles,
  };
}

/**
 * 当多文件 LaTeX / arXiv 源码包未附带 `.bib` 且正文无内联 `\bibitem` 时，自动关联同名或 `\bibliography` 指向的 `.bbl`。
 */
export async function discoverWorkspaceBblFallback({
  manuscriptText,
  sourceRelativePath = '',
  workspaceRoots = [],
  readDraftFile,
  maxChars = 200_000,
} = {}) {
  const src = String(manuscriptText ?? '');
  if (typeof readDraftFile !== 'function' || !Array.isArray(workspaceRoots) || !workspaceRoots.length) {
    return { bblFiles: [], appendedContent: src };
  }
  if (/\\bibitem(?:\[[^\]]*\])?\{/.test(src)) {
    return { bblFiles: [], appendedContent: src };
  }
  const baseDir = sourceRelativePath && sourceRelativePath.includes('/') ? dirname(sourceRelativePath) : '';
  const candidates = [];
  const push = p => {
    const norm = normalizePosixRel(p);
    if (norm && !candidates.includes(norm)) candidates.push(norm);
  };

  const uncommented = src.replace(/(?<!\\)%[^\r\n]*/g, '');
  for (const m of uncommented.matchAll(/\\bibliography\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const clean = part.trim().replace(/\.bib$/i, '');
      if (!clean) continue;
      const bbl = `${clean}.bbl`;
      push(baseDir && !bbl.startsWith('/') ? join(baseDir, bbl) : bbl);
    }
  }
  if (sourceRelativePath.toLowerCase().endsWith('.tex')) {
    const stem = basename(sourceRelativePath, extname(sourceRelativePath));
    if (stem) push(baseDir ? join(baseDir, `${stem}.bbl`) : `${stem}.bbl`);
  }

  const bblFiles = [];
  const chunks = [];
  let totalLen = src.length;
  for (const cand of candidates.slice(0, 4)) {
    const res = await readDraftFile(cand, { workspaceRoots });
    if (!res?.ok || !/\\bibitem(?:\[[^\]]*\])?\{/.test(res.content)) continue;
    if (totalLen + res.content.length + 4 > maxChars) continue;
    totalLen += res.content.length + 4;
    bblFiles.push(res.relativePath);
    chunks.push(res.content);
  }
  return {
    bblFiles,
    appendedContent: chunks.length ? `${src}\n\n${chunks.join('\n\n')}` : src,
  };
}
