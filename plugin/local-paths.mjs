/**
 * @fileoverview 跨平台本地文献库路径解析与安全边界校验工具。
 */
import { lstat, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

export const MAX_LOCAL_PDF_BYTES = 40 * 1024 * 1024;
const WIN_ABS_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/;

export function expandHome(rawPath, home = homedir()) {
  const s = String(rawPath ?? '').trim();
  if (!s) return '';
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(home, s.slice(2));
  if (WIN_ABS_RE.test(s) && process.platform !== 'win32') return s;
  return resolve(s);
}

/** 切分多目录环境变量/配置：保留 POSIX `/a:/b` 切分，同时保护 Windows 盘符 `C:\` 与 UNC 路径。 */
export function splitLocalDirList(raw) {
  const s = String(raw ?? '');
  const out = [];
  let start = 0;
  for (let i = 0; i <= s.length; i++) {
    const ch = s[i];
    const atEnd = i === s.length;
    const isDelim = !atEnd && (ch === ',' || ch === ';' || ch === '\r' || ch === '\n');
    const isDriveColon = !atEnd && ch === ':' && i - start === 1 && /[A-Za-z]/.test(s[start]) && (s[i + 1] === '\\' || s[i + 1] === '/');
    const isColonDelim = !atEnd && ch === ':' && !isDriveColon;
    if (atEnd || isDelim || isColonDelim) {
      const part = s.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  return out;
}

export function normalizeLocalBasename(filePath) {
  return basename(String(filePath ?? '').replace(/\\/g, '/'));
}

function splitZoteroFields(part) {
  const segs = [];
  let start = 0;
  for (let i = 0; i <= part.length; i++) {
    if (i === part.length) {
      segs.push(part.slice(start));
      break;
    }
    if (part[i] === ':' && (i === 0 || part[i - 1] !== '\\')) {
      const len = i - start;
      const isWinDrive = len === 1 && /[A-Za-z]/.test(part[start]) && (part[i + 1] === '\\' || part[i + 1] === '/');
      if (!isWinDrive) {
        segs.push(part.slice(start, i));
        start = i + 1;
      }
    }
  }
  return segs.map(s => s.trim()).filter(Boolean);
}

export function parseBibAttachmentPaths(rawFileField, bibDir) {
  const out = [];
  const entries = String(rawFileField ?? '').split(/(?<!\\);/);
  for (const part of entries) {
    const segs = splitZoteroFields(part);
    const hasSlash = s => s.includes('/') || s.includes('\\');
    const pdfSeg = segs.find(s => /\.pdf$/i.test(s) && hasSlash(s))
      || segs.filter(s => /\.pdf$/i.test(s)).pop()
      || part.trim();
    const cleaned = pdfSeg.replace(/\\:/g, ':').trim();
    if (!/\.pdf$/i.test(cleaned)) continue;
    let abs;
    if (WIN_ABS_RE.test(cleaned)) {
      abs = process.platform === 'win32' ? resolve(cleaned) : cleaned;
    } else if (isAbsolute(cleaned)) {
      abs = resolve(cleaned);
    } else if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
      abs = expandHome(cleaned);
    } else {
      abs = resolve(bibDir, cleaned);
    }
    out.push(abs);
  }
  return out;
}

export async function buildAllowedRoots({ dirs = [], attachmentRoots = [], zoteroBib = '' } = {}) {
  const rawList = [...dirs, ...attachmentRoots];
  let realBibDir = '';
  let resolvedBib = '';
  if (zoteroBib) {
    const lst = await lstat(zoteroBib).catch(() => null);
    if (lst) {
      const realBib = await realpath(zoteroBib).catch(() => '');
      const bst = realBib ? await stat(realBib).catch(() => null) : null;
      if (bst?.isFile()) {
        resolvedBib = realBib;
        realBibDir = dirname(realBib);
        rawList.push(realBibDir);
      }
    }
  }
  const roots = [];
  const seen = new Set();
  for (const dir of rawList) {
    const realRoot = await realpath(dir).catch(() => '');
    if (!realRoot || seen.has(realRoot)) continue;
    const rst = await stat(realRoot).catch(() => null);
    if (!rst?.isDirectory()) continue;
    seen.add(realRoot);
    roots.push(realRoot);
  }
  return { allowedRoots: roots, realBibPath: resolvedBib, realBibDir };
}

export async function resolveSafeFile(candidatePath, allowedRoots = []) {
  if (!Array.isArray(allowedRoots) || !allowedRoots.length) return null;
  const lst = await lstat(candidatePath).catch(() => null);
  if (!lst) return null;
  const real = await realpath(candidatePath).catch(() => null);
  if (!real) return null;
  const inside = allowedRoots.some(r => real === r || real.startsWith(r + sep));
  if (!inside) return null;
  const st = await stat(real).catch(() => null);
  if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_PDF_BYTES) return null;
  return { real, size: st.size, mtimeMs: st.mtimeMs };
}
