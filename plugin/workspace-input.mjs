/**
 * @fileoverview 受控工作区稿件直读、确定性审计报告落盘与长段落分块工具。
 *
 * 硬约束：所有读写操作严格受 `workspaceRoots`（realpath 边界 + 后缀白名单 + 符号链接逃逸拦截）限制；
 * 默认不写盘，仅当调用方显式传入 `report_path` 时才在授权工作区内输出报告与 `.corrected.bib`。
 */
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { expandHome } from './local-paths.mjs';

export const ALLOWED_MANUSCRIPT_EXTS = Object.freeze(['.md', '.markdown', '.tex', '.bib', '.bbl', '.txt']);
export const ALLOWED_REPORT_EXTS = Object.freeze(['.md', '.markdown', '.html', '.htm']);
export const DEFAULT_MAX_WORKSPACE_BYTES = 512 * 1024;
export const DEFAULT_MAX_WORKSPACE_CHARS = 200_000;

export function sanitizePathForError(rawPath) {
  const s = String(rawPath ?? '').trim();
  if (!s) return '(empty)';
  if (s.startsWith('~/') || s.startsWith('~\\') || isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\')) {
    return basename(s.replace(/\\/g, '/')) || '(redacted)';
  }
  return s;
}

function comparablePath(p) {
  return (process.platform === 'darwin' || process.platform === 'win32')
    ? String(p ?? '').toLowerCase()
    : String(p ?? '');
}

const BLOCKED_PATH_SEGMENTS = new Set(['.git', '.ssh', '.gnupg', '.aws', 'node_modules']);
const BLOCKED_BASENAME_RE = /^(?:\.env(?:\.|$)|\.npmrc$|\.pypirc$|id_(?:rsa|ed25519|ecdsa|dsa)|credentials(?:\.|$))/i;
const UNSAFE_IMPLICIT_CWD_SET = new Set([
  '/', '/etc', '/usr', '/bin', '/sbin', '/var', '/tmp', '/System', '/Library',
  '/private', '/private/etc', '/private/var', '/private/tmp',
]);

function isInsideRoot(targetPath, root) {
  return targetPath === root || targetPath.startsWith(root.endsWith(sep) ? root : root + sep);
}

function hasBlockedSegment(rawPath) {
  const parts = String(rawPath ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  for (const part of parts) {
    if (BLOCKED_PATH_SEGMENTS.has(part.toLowerCase())) return true;
  }
  const base = parts.at(-1) || '';
  return BLOCKED_BASENAME_RE.test(base);
}

async function normalizeRealDir(dir, home) {
  const expanded = expandHome(dir, home);
  if (!expanded) return '';
  const real = await realpath(expanded).catch(() => '');
  if (!real) return '';
  const st = await stat(real).catch(() => null);
  return st?.isDirectory() ? real : '';
}

export async function resolveWorkspaceRoots({
  configuredRoots = [],
  allowCwdRoot = false,
  cwd = process.cwd(),
  home = homedir(),
} = {}) {
  const out = [];
  const seen = new Set();
  const push = real => {
    if (!real || seen.has(real)) return;
    seen.add(real);
    out.push(real);
  };
  for (const raw of Array.isArray(configuredRoots) ? configuredRoots : []) {
    push(await normalizeRealDir(raw, home));
  }
  if (!out.length && allowCwdRoot && cwd) {
    const realCwd = await normalizeRealDir(cwd, home);
    const realHome = await normalizeRealDir(home, home);
    if (realCwd && realCwd !== realHome && !UNSAFE_IMPLICIT_CWD_SET.has(realCwd)) {
      push(realCwd);
    }
  }
  return out;
}

function formatDisplayPath(realPath, workspaceRoots) {
  for (const root of workspaceRoots) {
    if (isInsideRoot(realPath, root)) {
      const rel = relative(root, realPath).replace(/\\/g, '/');
      return rel || basename(realPath);
    }
  }
  return basename(realPath);
}

function validateRawWorkspacePath(rawPath, allowedExts, label) {
  const s = String(rawPath ?? '').trim();
  if (!s || s.includes('\0') || s.length > 512) {
    return { ok: false, error: `Invalid ${label}: provide a non-empty workspace path without NUL bytes.` };
  }
  if (hasBlockedSegment(s)) {
    return { ok: false, error: `Refused ${label}: protected directory or sensitive filename.` };
  }
  const ext = extname(s).toLowerCase();
  if (!allowedExts.includes(ext)) {
    return { ok: false, error: `Unsupported ${label} extension "${ext || '(none)'}". Allowed: ${allowedExts.join(', ')}.` };
  }
  return { ok: true, cleaned: s, ext };
}

export async function readWorkspaceDraftFile(rawPath, {
  workspaceRoots = [],
  maxBytes = DEFAULT_MAX_WORKSPACE_BYTES,
  maxChars = DEFAULT_MAX_WORKSPACE_CHARS,
  home = homedir(),
} = {}) {
  const check = validateRawWorkspacePath(rawPath, ALLOWED_MANUSCRIPT_EXTS, 'file_path');
  if (!check.ok) return check;
  if (!Array.isArray(workspaceRoots) || !workspaceRoots.length) {
    return {
      ok: false,
      error: 'Workspace file reading is disabled: no authorized workspace root is configured (set BEAR_WORKSPACE_ROOTS or run MCP inside a project directory).',
    };
  }
  const candidates = [];
  if (check.cleaned.startsWith('~/') || check.cleaned.startsWith('~\\') || isAbsolute(check.cleaned)) {
    candidates.push(expandHome(check.cleaned, home));
  } else {
    for (const root of workspaceRoots) candidates.push(resolve(root, check.cleaned));
  }
  let resolved = null;
  let matchedRoot = null;
  let sawOutside = false;
  for (const cand of candidates) {
    const lst = await lstat(cand).catch(() => null);
    if (!lst) continue;
    const real = await realpath(cand).catch(() => null);
    if (!real) continue;
    const ownerRoot = workspaceRoots.find(r => isInsideRoot(real, r));
    if (!ownerRoot) {
      sawOutside = true;
      continue;
    }
    const st = await stat(real).catch(() => null);
    if (!st?.isFile()) continue;
    if (hasBlockedSegment(real)) {
      return { ok: false, error: 'Refused file_path: resolved target is inside a protected path.' };
    }
    const realExt = extname(real).toLowerCase();
    if (!ALLOWED_MANUSCRIPT_EXTS.includes(realExt)) {
      return { ok: false, error: `Refused file_path: resolved extension "${realExt}" is not allowed.` };
    }
    if (st.size <= 0) return { ok: false, error: `Manuscript file is empty: ${sanitizePathForError(check.cleaned)}` };
    if (st.size > maxBytes) {
      return { ok: false, error: `Manuscript file exceeds ${Math.round(maxBytes / 1024)} KiB limit (${st.size} bytes).` };
    }
    resolved = { real, size: st.size, ext: realExt };
    matchedRoot = ownerRoot;
    break;
  }
  if (!resolved) {
    return {
      ok: false,
      error: sawOutside
        ? `Refused file_path outside authorized workspace roots: ${sanitizePathForError(check.cleaned)}`
        : `Manuscript file not found inside authorized workspace roots: ${sanitizePathForError(check.cleaned)}`,
    };
  }
  const content = await readFile(resolved.real, 'utf8');
  if (content.includes('\0')) {
    return { ok: false, error: `Refused binary file: ${sanitizePathForError(check.cleaned)}` };
  }
  if (content.length > maxChars) {
    return { ok: false, error: `Manuscript text exceeds ${maxChars} characters (${content.length}). Split the file or pass a section.` };
  }
  return {
    ok: true,
    realPath: resolved.real,
    root: matchedRoot,
    relativePath: formatDisplayPath(resolved.real, workspaceRoots),
    ext: resolved.ext,
    bytes: resolved.size,
    chars: content.length,
    content,
  };
}

async function ensureSafeContainedTarget(absTarget, workspaceRoots, allowedExts, label) {
  if (hasBlockedSegment(absTarget)) {
    return { ok: false, error: `Refused ${label}: protected directory or sensitive filename.` };
  }
  const ext = extname(absTarget).toLowerCase();
  if (!allowedExts.includes(ext)) {
    return { ok: false, error: `Refused ${label}: unsupported extension "${ext}".` };
  }
  const existingLst = await lstat(absTarget).catch(() => null);
  if (existingLst?.isSymbolicLink()) {
    return { ok: false, error: `Refused ${label}: target path is a symbolic link.` };
  }
  if (existingLst && !existingLst.isFile()) {
    return { ok: false, error: `Refused ${label}: target path exists and is not a regular file.` };
  }
  // Walk up to the deepest existing ancestor to ensure no symlink escapes workspaceRoots before mkdir.
  const parentDir = dirname(absTarget);
  let ancestor = parentDir;
  const suffixParts = [];
  while (true) {
    const ast = await lstat(ancestor).catch(() => null);
    if (ast) break;
    const up = dirname(ancestor);
    if (up === ancestor) return { ok: false, error: `Refused ${label}: no valid parent directory inside workspace roots.` };
    suffixParts.unshift(basename(ancestor));
    ancestor = up;
  }
  const realAncestor = await realpath(ancestor).catch(() => '');
  const root = workspaceRoots.find(r => isInsideRoot(realAncestor, r));
  if (!root) {
    return { ok: false, error: `Refused ${label} outside authorized workspace roots.` };
  }
  const targetDir = suffixParts.length ? join(realAncestor, ...suffixParts) : realAncestor;
  await mkdir(targetDir, { recursive: true });
  const verifiedDir = await realpath(targetDir).catch(() => '');
  if (!verifiedDir || !isInsideRoot(verifiedDir, root)) {
    return { ok: false, error: `Refused ${label}: resolved parent directory escapes workspace root.` };
  }
  const finalPath = join(verifiedDir, basename(absTarget));
  const finalLst = await lstat(finalPath).catch(() => null);
  if (finalLst?.isSymbolicLink()) {
    return { ok: false, error: `Refused ${label}: target path is a symbolic link.` };
  }
  return { ok: true, finalPath, root };
}

async function atomicWriteText(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function writeWorkspaceAuditArtifacts({
  reportPath,
  reportMarkdown,
  reportHtml = null,
  correctedBibtex = '',
  workspaceRoots = [],
  forbiddenRealPaths = [],
  home = homedir(),
} = {}) {
  const check = validateRawWorkspacePath(reportPath, ALLOWED_REPORT_EXTS, 'report_path');
  if (!check.ok) return check;
  if (!Array.isArray(workspaceRoots) || !workspaceRoots.length) {
    return { ok: false, error: 'Cannot write report_path: no authorized workspace root is configured.' };
  }
  const forbiddenSet = new Set((Array.isArray(forbiddenRealPaths) ? forbiddenRealPaths : []).filter(Boolean).map(comparablePath));
  const absTarget = (check.cleaned.startsWith('~/') || check.cleaned.startsWith('~\\') || isAbsolute(check.cleaned))
    ? expandHome(check.cleaned, home)
    : resolve(workspaceRoots[0], check.cleaned);
  const safeReport = await ensureSafeContainedTarget(absTarget, workspaceRoots, ALLOWED_REPORT_EXTS, 'report_path');
  if (!safeReport.ok) return safeReport;
  if (forbiddenSet.has(comparablePath(safeReport.finalPath))) {
    return { ok: false, error: 'Refused report_path: output report path must not overwrite the input manuscript file.' };
  }
  const isHtml = check.ext === '.html' || check.ext === '.htm';
  const payload = isHtml ? String(reportHtml ?? '') : String(reportMarkdown ?? '');
  if (isHtml && !payload) {
    return { ok: false, error: 'Cannot write HTML report: empty HTML payload.' };
  }
  const reportBytes = Buffer.byteLength(payload, 'utf8');
  if (isHtml && reportBytes > 8 * 1024 * 1024) {
    return { ok: false, error: `HTML report exceeds 8 MiB limit (${reportBytes} bytes). Export as Markdown (.md) or audit smaller sections.` };
  }
  await atomicWriteText(safeReport.finalPath, payload);

  let bibPatchPath = null;
  let bibBytes = 0;
  const bibBody = String(correctedBibtex ?? '').trim();
  if (bibBody) {
    const extLen = extname(safeReport.finalPath).length;
    const rawBibTarget = `${safeReport.finalPath.slice(0, safeReport.finalPath.length - extLen)}.corrected.bib`;
    const safeBib = await ensureSafeContainedTarget(rawBibTarget, workspaceRoots, ['.bib'], 'bib_patch_path');
    if (safeBib.ok && !forbiddenSet.has(comparablePath(safeBib.finalPath))) {
      await atomicWriteText(safeBib.finalPath, `${bibBody}\n`);
      bibPatchPath = formatDisplayPath(safeBib.finalPath, workspaceRoots);
      bibBytes = Buffer.byteLength(`${bibBody}\n`, 'utf8');
    }
  }
  return {
    ok: true,
    report_path: formatDisplayPath(safeReport.finalPath, workspaceRoots),
    report_format: isHtml ? 'html' : 'markdown',
    report_bytes: reportBytes,
    ...(bibPatchPath ? { bib_patch_path: bibPatchPath, bib_patch_bytes: bibBytes } : {}),
  };
}

const ABBREV_END_CI_RE = /(?:\bet\s+al|\be\.g|\bi\.e|\bvs|\bfig|\bfigs|\beq|\btab|\bref|\brefs|\bdr|\bmr|\bmrs|\bms|\bprof|\bapprox|\bca|\bcf|\bno|\bvol|\bpp|\bp)\.$/iu;
const INITIAL_END_RE = /\b[A-Z]\.$/u;

function findSentenceSpans(text) {
  const src = String(text ?? '');
  const spans = [];
  let start = 0;
  const pushSpan = end => {
    let s = start;
    let e = end;
    while (s < e && /\s/u.test(src[s])) s++;
    while (e > s && /\s/u.test(src[e - 1])) e--;
    if (e > s) spans.push({ start: s, end: e, text: src.slice(s, e) });
    start = end;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\n' && src[i + 1] === '\n') {
      pushSpan(i);
      while (i + 1 < src.length && src[i + 1] === '\n') i++;
      start = i + 1;
      continue;
    }
    if (ch === '。' || ch === '！' || ch === '？') {
      let end = i + 1;
      while (end < src.length && /[”’"'」』)\]]/u.test(src[end])) end++;
      pushSpan(end);
      i = end - 1;
      continue;
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 >= src.length || /\s/u.test(src[i + 1]) || /[”’"')\]]/u.test(src[i + 1]))) {
      const prev = src[i - 1] ?? '';
      const next = src[i + 1] ?? '';
      if (ch === '.' && /\d/.test(prev) && /\d/.test(next)) continue;
      const tail16 = src.slice(Math.max(start, i - 16), i + 1);
      if (ch === '.' && (ABBREV_END_CI_RE.test(tail16) || INITIAL_END_RE.test(tail16))) continue;
      let end = i + 1;
      while (end < src.length && /[”’"')\]]/u.test(src[end])) end++;
      if (end < src.length && !/\s/u.test(src[end])) continue;
      pushSpan(end);
      i = end - 1;
    }
  }
  if (start < src.length) pushSpan(src.length);
  return spans;
}

/**
 * 将长段落（>8 句或 >4200 字）按自然句与段界无损切分为可直接送入 `bear_review` 的有序分块。
 */
export function splitDraftIntoChunks(text, { maxSentences = 8, maxChars = 4200 } = {}) {
  const src = String(text ?? '');
  if (!src.trim()) return [];
  const capSent = Math.max(1, Math.min(8, Math.trunc(maxSentences) || 8));
  const capChars = Math.max(200, Math.min(4200, Math.trunc(maxChars) || 4200));
  const sentences = findSentenceSpans(src);
  if (!sentences.length) return [];

  const groups = [];
  let current = [];
  const flush = () => {
    if (!current.length) return;
    const charStart = current[0].start;
    const charEnd = current.at(-1).end;
    groups.push({
      char_start: charStart,
      char_end: charEnd,
      sentence_count: current.length,
      text: src.slice(charStart, charEnd),
    });
    current = [];
  };
  for (const span of sentences) {
    if (span.end - span.start > capChars) {
      flush();
      for (let off = span.start; off < span.end; off += capChars) {
        const pieceEnd = Math.min(span.end, off + capChars);
        groups.push({
          char_start: off,
          char_end: pieceEnd,
          sentence_count: 1,
          text: src.slice(off, pieceEnd),
        });
      }
      continue;
    }
    const candidateStart = current.length ? current[0].start : span.start;
    const nextLen = span.end - candidateStart;
    if (current.length >= capSent || (current.length > 0 && nextLen > capChars)) {
      flush();
    }
    current.push(span);
  }
  flush();
  return groups.map((g, idx) => ({
    chunk_index: idx + 1,
    chunk_total: groups.length,
    ...g,
  }));
}
