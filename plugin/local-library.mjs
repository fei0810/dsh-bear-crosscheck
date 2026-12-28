/**
 * @fileoverview 本地 PDF 文件夹与 Zotero BibTeX 文献库增量索引与按需原文读取。
 *
 * 零宿主依赖、零新增第三方包；仅在调用 bear_read 时惰性解析 PDF 全文并缓存至 stateRoot。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, sep } from 'node:path';
import { canonicalJson } from '../src/core/corpus-schema.mjs';
import { normalizeDoi, normalizeTitle } from '../src/search/corpus-query.mjs';
import { buildAllowedRoots, expandHome, normalizeLocalBasename, parseBibAttachmentPaths, resolveSafeFile } from './local-paths.mjs';
import { extractMetadataFromFirstPages, sanitizeSniffedDoi, sniffDoiFromPdfBytes } from './local-pdf-sniff.mjs';
import {
  MAX_LOCAL_TABULAR_BYTES,
  isSupplementaryFilename,
  linkRelatedSupplements,
  localFileKind,
  parseLocalTabularBytes,
  queryMentionsSupplement,
} from './local-supplements.mjs';
import { surnameTokens } from './manuscript-audit.mjs';
import { hasSampleCounts } from './passage-link.mjs';

const CACHE_SCHEMA_VERSION = 3;
const INDEX_SCHEMA_VERSION = 3;
const SYNC_SHORT_CIRCUIT_MS = 30_000;
const MAX_SCAN_DEPTH = 5;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'using', 'based', 'study', 'analysis']);
const docTokenCache = new WeakMap();

const sha256 = v => createHash('sha256').update(v).digest('hex');

async function atomicWriteJson(filePath, payload) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  try { await rename(tmp, filePath); } catch (err) { await rm(tmp, { force: true }).catch(() => {}); throw err; }
}

let pdfParserPromise;
function loadPdfParser() {
  return (pdfParserPromise ??= import('../src/search/corpus-pdf.mjs'));
}

function queryTokens(raw) {
  return (String(raw ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])
    .filter(w => !STOP_WORDS.has(w));
}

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

function parseZoteroBib(content, bibDir) {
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

function titleFromFilename(filePath) {
  return normalizeLocalBasename(filePath).replace(/\.[^.]+$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function walkLocalFiles(rootDir, realRoot, maxFiles, depth = 0, seen = new Set(), out = []) {
  if (depth > MAX_SCAN_DEPTH || out.length >= maxFiles) return out;
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (out.length >= maxFiles) break;
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const full = join(rootDir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      const realSub = await realpath(full).catch(() => null);
      if (!realSub || !realSub.startsWith(realRoot + sep) || seen.has(realSub)) continue;
      seen.add(realSub);
      await walkLocalFiles(full, realRoot, maxFiles, depth + 1, seen, out);
    } else if (ent.isFile() && Boolean(localFileKind(ent.name))) {
      out.push(full);
    }
  }
  return out;
}

export function createLocalLibrary({ getConfig, stateRoot }) {
  const indexPath = join(stateRoot, 'local-library-index.json');
  const cacheDir = join(stateRoot, 'local-library-cache');
  const artifactLru = new Map();
  let memoryIndex = null;
  let lastSyncAt = 0;
  let lastSettingsSig = '';
  let lastDirMtimes = null;
  let lastOutOfRootCount = 0;

  function settings() {
    const cfg = typeof getConfig === 'function' ? getConfig() : getConfig;
    const raw = cfg?.retrieval?.local_library ?? {};
    const dirs = (Array.isArray(raw.dirs) ? raw.dirs : []).map(p => expandHome(p)).filter(Boolean);
    const attachmentRoots = (Array.isArray(raw.attachment_roots) ? raw.attachment_roots : []).map(p => expandHome(p)).filter(Boolean);
    const zoteroBib = raw.zotero_bib ? expandHome(raw.zotero_bib) : '';
    const maxFiles = Number.isSafeInteger(raw.max_files) ? Math.min(2000, Math.max(1, raw.max_files)) : 200;
    return { enabled: raw.enabled !== false, dirs, attachmentRoots, zoteroBib, maxFiles };
  }

  function isConfigured() {
    const s = settings();
    return s.enabled && (s.dirs.length > 0 || Boolean(s.zoteroBib));
  }

  function stats() {
    const s = settings();
    return {
      enabled: s.enabled,
      configured: isConfigured(),
      indexed_docs: memoryIndex?.docs?.length ?? 0,
      ...(lastOutOfRootCount > 0 ? { out_of_root_skipped: lastOutOfRootCount } : {}),
    };
  }

  function hydrateLocalCache(parsed) {
    if (!parsed || parsed.version !== CACHE_SCHEMA_VERSION || typeof parsed.full_text !== 'string' || !Array.isArray(parsed.pages)) {
      return null;
    }
    const fullText = parsed.full_text;
    return {
      ...parsed,
      pages: parsed.pages.map(p => {
        const pageNum = p.page ?? p.pdf_page;
        return { ...p, page: pageNum, pdf_page: pageNum, text: fullText.slice(p.start, p.end) };
      }),
      blocks: (parsed.blocks ?? []).map(b => ({
        ...b,
        text: fullText.slice(b.start, b.end),
      })),
    };
  }

  function rememberArtifactLru(fileSha, hydrated) {
    artifactLru.delete(fileSha);
    artifactLru.set(fileSha, hydrated);
    if (artifactLru.size > 16) artifactLru.delete(artifactLru.keys().next().value);
  }

  async function readArtifactCache(fileSha) {
    if (!fileSha) return null;
    if (artifactLru.has(fileSha)) {
      const hit = artifactLru.get(fileSha);
      artifactLru.delete(fileSha);
      artifactLru.set(fileSha, hit);
      return hit;
    }
    const p = join(cacheDir, `${fileSha}.json`);
    const raw = await readFile(p, 'utf8').catch(() => null);
    if (!raw) return null;
    try {
      const hydrated = hydrateLocalCache(JSON.parse(raw));
      if (!hydrated) return null;
      rememberArtifactLru(fileSha, hydrated);
      return hydrated;
    } catch { return null; }
  }

  async function snapshotDirMtimes(dirs) {
    const sigs = {};
    for (const d of dirs) {
      const st = await stat(d).catch(() => null);
      sigs[d] = st?.isDirectory() ? `${st.mtimeMs}` : 'missing';
    }
    return sigs;
  }

  async function persistIndex() {
    if (!memoryIndex) return;
    await atomicWriteJson(indexPath, memoryIndex);
  }

  async function syncIndex(signal) {
    const s = settings();
    if (!s.enabled || (!s.dirs.length && !s.zoteroBib)) return [];
    const settingsSig = JSON.stringify([s.enabled, s.dirs, s.attachmentRoots, s.zoteroBib, s.maxFiles]);
    if (!memoryIndex) {
      const disk = await readFile(indexPath, 'utf8').catch(() => null);
      if (disk) {
        try {
          const loaded = JSON.parse(disk);
          if (loaded?.version === INDEX_SCHEMA_VERSION && Array.isArray(loaded.docs)) memoryIndex = loaded;
        } catch { memoryIndex = null; }
      }
    }

    // 30s mtime short-circuit: skip directory walk and .bib re-parse when config, .bib sig, and dir mtimes are unchanged.
    if (memoryIndex && settingsSig === lastSettingsSig && lastDirMtimes && Date.now() - lastSyncAt < SYNC_SHORT_CIRCUIT_MS) {
      let bibUnchanged = true;
      if (s.zoteroBib) {
        const bst = await stat(s.zoteroBib).catch(() => null);
        const curBibSig = bst?.isFile() ? `${bst.size}:${bst.mtimeMs}` : '';
        bibUnchanged = curBibSig === (memoryIndex.bibSig ?? '');
      }
      if (bibUnchanged) {
        const curDirMtimes = await snapshotDirMtimes(s.dirs);
        const dirsUnchanged = s.dirs.every(d => curDirMtimes[d] === lastDirMtimes[d]);
        if (dirsUnchanged) return memoryIndex.docs;
      }
    }

    lastOutOfRootCount = 0;
    const prevByPath = new Map((memoryIndex?.docs ?? []).map(d => [d.path, d]));
    const { allowedRoots, realBibPath, realBibDir } = await buildAllowedRoots(s);
    const bibByReal = new Map();
    let bibSig = '';
    if (realBibPath) {
      const bst = await stat(realBibPath).catch(() => null);
      if (bst?.isFile()) {
        bibSig = `${bst.size}:${bst.mtimeMs}`;
        const bibText = await readFile(realBibPath, 'utf8').catch(() => '');
        const parsedBib = parseZoteroBib(bibText, realBibDir || dirname(realBibPath));
        for (const [p, meta] of parsedBib.byPath.entries()) {
          bibByReal.set(p, meta);
          const rp = await realpath(p).catch(() => '');
          if (rp) bibByReal.set(rp, meta);
        }
      }
    }

    const candidateFiles = [];
    for (const dir of s.dirs) {
      if (signal?.aborted) break;
      const realRoot = await realpath(dir).catch(() => null);
      if (!realRoot) continue;
      const rst = await stat(realRoot).catch(() => null);
      if (!rst?.isDirectory()) continue;
      await walkLocalFiles(realRoot, realRoot, s.maxFiles - candidateFiles.length, 0, new Set([realRoot]), candidateFiles);
    }

    const seenReal = new Set();
    const nextDocs = [];
    let dirty = !memoryIndex || memoryIndex.bibSig !== bibSig;
    let pageSniffCount = 0;
    const MAX_PAGE_SNIFFS_PER_SYNC = 16;

    const addFile = async (candPath, fromBib = false) => {
      if (nextDocs.length >= s.maxFiles || signal?.aborted) return;
      const info = await resolveSafeFile(candPath, allowedRoots);
      if (!info) {
        if (fromBib) lastOutOfRootCount += 1;
        return;
      }
      if (seenReal.has(info.real)) return;
      const kind = localFileKind(info.real) || 'pdf';
      if ((kind === 'csv' || kind === 'tsv') && info.size > MAX_LOCAL_TABULAR_BYTES) return;
      seenReal.add(info.real);
      const isSupp = isSupplementaryFilename(info.real);
      const prev = prevByPath.get(info.real);
      let fileSha = prev && prev.size === info.size && prev.mtimeMs === info.mtimeMs ? prev.sha256 : null;
      let freshBytes = null;
      if (!fileSha) {
        dirty = true;
        freshBytes = await readFile(info.real);
        fileSha = sha256(freshBytes);
      }
      const bibMeta = bibByReal.get(info.real) ?? bibByReal.get(candPath) ?? null;
      const sameHash = prev?.sha256 === fileSha;
      let cachedParse = sameHash && prev?.extracted ? prev.extracted : null;
      let sniffedHead4k = '';
      if (freshBytes && (kind === 'csv' || kind === 'tsv')) {
        sniffedHead4k = parseLocalTabularBytes(freshBytes, info.real, { maxChars: 4000 }).full_text;
      } else if (freshBytes && !bibMeta && !cachedParse && kind === 'pdf') {
        const byteDoi = sniffDoiFromPdfBytes(freshBytes, info.real);
        if (pageSniffCount < MAX_PAGE_SNIFFS_PER_SYNC && !signal?.aborted && freshBytes.length >= 8 && freshBytes.subarray(0, 5).toString('latin1') === '%PDF-') {
          pageSniffCount += 1;
          try {
            const { parsePdfBytes } = await loadPdfParser();
            const preview = await parsePdfBytes(freshBytes, { maxPages: 2, maxChars: 4000, signal });
            const meta = extractMetadataFromFirstPages({ pageText: preview.full_text, byteDoi, filePath: info.real });
            sniffedHead4k = meta.textHead4k;
            if (meta.doi || meta.title || meta.year) {
              cachedParse = { ...(meta.doi ? { doi: meta.doi } : {}), ...(meta.title ? { title: meta.title } : {}), ...(meta.year ? { year: meta.year } : {}) };
            }
          } catch {
            if (byteDoi) cachedParse = { doi: byteDoi };
          }
        } else if (byteDoi) {
          cachedParse = { doi: byteDoi };
        }
      }
      const docId = `loc_${fileSha.slice(0, 16)}`;
      nextDocs.push({
        source_id: docId,
        doc_id: docId,
        path: info.real,
        kind,
        is_supplementary: isSupp,
        size: info.size,
        mtimeMs: info.mtimeMs,
        sha256: fileSha,
        title: bibMeta?.title || cachedParse?.title || titleFromFilename(info.real),
        authors: bibMeta?.authors?.length ? bibMeta.authors : (cachedParse?.authors ?? []),
        year: bibMeta?.year ?? cachedParse?.year ?? null,
        venue: bibMeta?.venue || cachedParse?.venue || null,
        doi: bibMeta?.doi || cachedParse?.doi || null,
        abstract: bibMeta?.abstract || '',
        text_head_4k: (sameHash && typeof prev?.text_head_4k === 'string' && prev.text_head_4k) ? prev.text_head_4k : sniffedHead4k,
        parsed: Boolean(sameHash && prev?.parsed),
        artifact_sha256: sameHash ? (prev?.artifact_sha256 ?? null) : null,
        parser: sameHash ? (prev?.parser ?? null) : null,
        extracted: cachedParse,
      });
    };

    for (const f of candidateFiles) await addFile(f, false);
    for (const bibPdf of bibByReal.keys()) await addFile(bibPdf, true);
    linkRelatedSupplements(nextDocs);

    lastDirMtimes = await snapshotDirMtimes(s.dirs);
    lastSettingsSig = settingsSig;
    lastSyncAt = Date.now();

    if (dirty || nextDocs.length !== (memoryIndex?.docs?.length ?? 0)) {
      memoryIndex = { version: INDEX_SCHEMA_VERSION, bibSig, updated_at: new Date().toISOString(), docs: nextDocs };
      await persistIndex();
    } else if (memoryIndex) {
      memoryIndex.docs = nextDocs;
    }
    return nextDocs;
  }

  function scoreDoc(doc, query, wantDoi, exactTitle) {
    if (wantDoi && doc.doi === wantDoi) return { score: 2.0, matched_fields: ['doi'] };
    const headLen = (doc.text_head_4k || '').length;
    let tok = docTokenCache.get(doc);
    if (!tok || tok.headLen !== headLen) {
      tok = {
        headLen,
        titleNorm: normalizeTitle(doc.title),
        titleWords: new Set(queryTokens(doc.title)),
        authorWords: new Set((doc.authors ?? []).flatMap(a => surnameTokens(a))),
        absWords: new Set(queryTokens(`${doc.abstract} ${doc.venue || ''} ${normalizeLocalBasename(doc.path)} ${doc.text_head_4k || ''}`)),
      };
      docTokenCache.set(doc, tok);
    }
    const qNorm = normalizeTitle(query);
    const { titleNorm, titleWords, authorWords, absWords } = tok;
    if (exactTitle) {
      return titleNorm && qNorm && titleNorm === qNorm
        ? { score: 1.8, matched_fields: ['title_exact'] }
        : { score: 0, matched_fields: [] };
    }
    const qToks = queryTokens(query);
    if (!qToks.length) return { score: 0, matched_fields: [] };
    const matched = new Set();
    let hits = 0;
    for (const t of qToks) {
      if (titleWords.has(t)) { hits += 2; matched.add('title'); }
      else if (authorWords.has(t)) { hits += 1.5; matched.add('authors'); }
      else if (absWords.has(t)) { hits += 1; matched.add('text'); }
    }
    if (titleNorm && qNorm && titleNorm === qNorm) { hits += 4; matched.add('title_exact'); }
    const score = Math.min(1, hits / Math.max(2, qToks.length * 1.6));
    return { score, matched_fields: [...matched] };
  }

  function toCandidate(doc, score, matchedFields) {
    const artifact = doc.parsed || doc.text_head_4k ? {
      full_text: doc.text_head_4k || '',
      sha256: doc.artifact_sha256 ?? null,
    } : null;
    return {
      document: {
        source_id: doc.source_id,
        doc_id: doc.doc_id,
        path: doc.path,
        file: { sha256: doc.sha256 },
        metadata: {
          title: doc.title,
          authors: doc.authors,
          year: doc.year,
          venue: doc.venue,
          doi: doc.doi,
          abstract: doc.abstract,
        },
        ...(artifact ? { parse: { state: 'parsed', parser: doc.parser ?? null, artifact } } : {}),
      },
      score,
      matched_fields: matchedFields,
    };
  }

  async function search({ query, limit = 10, doi = null, exactTitle = false, signal } = {}) {
    const docs = await syncIndex(signal);
    if (!docs.length) return { status: 'empty', candidates: [], indexed_count: 0 };
    const wantDoi = normalizeDoi(doi ?? query);
    const scored = [];
    for (const doc of docs) {
      const { score, matched_fields } = scoreDoc(doc, query, wantDoi, exactTitle);
      if (score >= 0.2 || matched_fields.includes('doi') || matched_fields.includes('title_exact')) {
        scored.push({ doc, score, matched_fields });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    const candidates = scored.slice(0, limit).map(item => toCandidate(item.doc, Number(item.score.toFixed(3)), item.matched_fields));
    return { status: candidates.length ? 'completed' : 'empty', candidates, indexed_count: docs.length, ...(lastOutOfRootCount > 0 ? { out_of_root_skipped: lastOutOfRootCount } : {}) };
  }

  async function findByDoi(doi, { signal } = {}) {
    const want = normalizeDoi(doi);
    if (!want) return null;
    const docs = await syncIndex(signal);
    return docs.find(d => d.doi === want && !d.is_supplementary && (d.kind || 'pdf') === 'pdf')
      ?? docs.find(d => d.doi === want)
      ?? null;
  }

  function buildPassages(parsed, req) {
    const pages = Array.isArray(parsed.pages) && parsed.pages.length
      ? parsed.pages
      : [{ page: 1, start: 0, end: parsed.full_text.length, text: parsed.full_text }];
    const maxChars = req.max_chars ?? 6000;
    const ctxChars = req.context_chars ?? 200;
    const pageForOffset = off => pages.find(p => off >= p.start && off < p.end)?.page ?? 1;

    if (req.quote) {
      const idx = parsed.full_text.indexOf(req.quote);
      if (idx < 0) return { passages: [], status: 'quote_not_found', next: null };
      const end = idx + req.quote.length;
      const pdfPage = pageForOffset(idx);
      return {
        status: 'ready',
        next: null,
        passages: [{
          passage_id: `loc:${pdfPage}:${idx}:${end}`,
          section: `Page ${pdfPage}`,
          text: req.quote.slice(0, maxChars),
          start: idx,
          end: Math.min(end, idx + maxChars),
          offset_unit: 'utf16',
          pdf_page: pdfPage,
          pdf_page_end: pageForOffset(Math.max(idx, end - 1)),
          context_before: parsed.full_text.slice(Math.max(0, idx - ctxChars), idx),
          context_after: parsed.full_text.slice(end, end + ctxChars),
        }],
      };
    }

    if (Number.isSafeInteger(req.offset)) {
      if (req.offset < 0 || req.offset >= parsed.full_text.length) return { passages: [], status: 'offset_out_of_range', next: null };
      const slice = parsed.full_text.slice(req.offset, req.offset + maxChars);
      const end = req.offset + slice.length;
      const pdfPage = pageForOffset(req.offset);
      return {
        status: 'ready',
        next: end < parsed.full_text.length ? { offset: end, max_chars: maxChars, reason: 'more_text' } : null,
        passages: [{
          passage_id: `loc:${pdfPage}:${req.offset}:${end}`,
          section: `Page ${pdfPage}`,
          text: slice,
          start: req.offset,
          end,
          offset_unit: 'utf16',
          pdf_page: pdfPage,
          pdf_page_end: pageForOffset(Math.max(req.offset, end - 1)),
          context_before: parsed.full_text.slice(Math.max(0, req.offset - ctxChars), req.offset),
          context_after: parsed.full_text.slice(end, end + ctxChars),
        }],
      };
    }

    if (Array.isArray(req.pages) && req.pages.length) {
      const picked = [];
      let used = 0;
      for (const pNum of req.pages) {
        const pg = pages.find(p => p.page === pNum);
        if (!pg) continue;
        const allow = Math.min(pg.text.length, maxChars - used);
        if (allow <= 0) break;
        picked.push({
          passage_id: `loc:${pg.page}:${pg.start}:${pg.start + allow}`,
          section: `Page ${pg.page}`,
          text: pg.text.slice(0, allow),
          start: pg.start,
          end: pg.start + allow,
          offset_unit: 'utf16',
          pdf_page: pg.page,
          pdf_page_end: pg.page,
          context_before: '',
          context_after: '',
          truncated: allow < pg.text.length,
        });
        used += allow;
      }
      return { status: picked.length ? 'ready' : 'page_unavailable', passages: picked, next: null };
    }

    const qTerms = queryTokens(req.query);
    const qualTerms = queryTokens(req.qualifier_query);
    if (qTerms.length || qualTerms.length) {
      const blocks = (parsed.blocks?.length ? parsed.blocks : pages).filter(b => typeof b.text === 'string' && b.text.trim());
      const ranked = blocks.map(b => {
        const words = new Set(queryTokens(b.text));
        let fScore = 0;
        let qScore = 0;
        for (const t of qTerms) if (words.has(t)) fScore++;
        for (const t of qualTerms) if (words.has(t)) qScore++;
        const roles = [];
        if (fScore > 0) roles.push('finding');
        if (qScore > 0) roles.push('qualifier');
        if ((fScore > 0 || qScore > 0) && hasSampleCounts(b.text)) roles.push('design_context');
        return { b, score: fScore * 2 + qScore * 2.2, roles };
      }).filter(r => r.score > 0).sort((a, b) => b.score - a.score);

      const passages = [];
      let used = 0;
      for (const { b, roles } of ranked) {
        if (passages.length >= 6 || used >= maxChars) break;
        const txt = b.text.slice(0, maxChars - used);
        const pdfPage = b.page ?? pageForOffset(b.start);
        passages.push({
          passage_id: `loc:${pdfPage}:${b.start}:${b.start + txt.length}`,
          section: `Page ${pdfPage}`,
          text: txt,
          start: b.start,
          end: b.start + txt.length,
          offset_unit: 'utf16',
          pdf_page: pdfPage,
          pdf_page_end: pdfPage,
          search_roles: roles,
          context_before: parsed.full_text.slice(Math.max(0, b.start - ctxChars), b.start),
          context_after: parsed.full_text.slice(b.start + txt.length, b.start + txt.length + ctxChars),
        });
        used += txt.length;
      }
      if (passages.length) return { status: 'ready', passages, next: null };
    }

    const slice = parsed.full_text.slice(0, maxChars);
    return {
      status: 'ready',
      next: slice.length < parsed.full_text.length ? { offset: slice.length, max_chars: maxChars, reason: 'more_text' } : null,
      passages: [{
        passage_id: `loc:1:0:${slice.length}`,
        section: 'Page 1',
        text: slice,
        start: 0,
        end: slice.length,
        offset_unit: 'utf16',
        pdf_page: 1,
        pdf_page_end: pageForOffset(Math.max(0, slice.length - 1)),
        context_before: '',
        context_after: parsed.full_text.slice(slice.length, slice.length + ctxChars),
      }],
    };
  }

  async function read(req = {}) {
    const docs = await syncIndex(req.signal);
    if (!docs.length) return { ok: false, status: 'not_indexed', passages: [], candidates: [] };
    let target = null;
    if (req.doc_id) target = docs.find(d => d.doc_id === req.doc_id || d.source_id === req.doc_id) ?? null;
    else if (req.path) {
      const wanted = expandHome(req.path);
      const realWanted = await realpath(wanted).catch(() => wanted);
      const { allowedRoots: rRoots } = await buildAllowedRoots(settings());
      const allowedMatches = docs.filter(d => d.path === realWanted || rRoots.some(r => d.path === join(r, String(req.path).replace(/\\/g, '/'))));
      target = allowedMatches.length === 1 ? allowedMatches[0] : null;
      if (!target && !allowedMatches.length) {
        const directSafe = await resolveSafeFile(wanted, rRoots);
        if (!directSafe && lastOutOfRootCount > 0) {
          return {
            ok: false, status: 'not_found', passages: [], candidates: [],
            degradations: [{ capability: 'retrieval.local_library', reason_code: 'local_path_outside_allowed_roots', impact: 'Requested file is outside allowed retrieval.local_library.dirs / attachment_roots; add its parent directory explicitly', retryable: false }],
          };
        }
      }
    } else if (req.doi) {
      const wantDoi = normalizeDoi(req.doi);
      target = docs.find(d => d.doi === wantDoi) ?? null;
    } else if (req.query) {
      const sr = await search({ query: req.query, limit: 5, signal: req.signal });
      if (!sr.candidates.length) return { ok: false, status: 'not_found', passages: [], candidates: [] };
      const top = sr.candidates;
      if (top.length > 1 && top[0].score < 1.5 && top[1].score >= top[0].score * 0.8) {
        return { ok: false, status: 'needs_selection', candidates: top, passages: [] };
      }
      target = docs.find(d => d.doc_id === top[0].document.doc_id) ?? null;
    }
    if (!target) return { ok: false, status: 'not_found', passages: [], candidates: [] };

    const s = settings();
    const { allowedRoots } = await buildAllowedRoots(s);
    const verified = await resolveSafeFile(target.path, allowedRoots);
    if (!verified) return { ok: false, status: 'not_found', passages: [], candidates: [] };

    let cached = await readArtifactCache(target.sha256);
    let cacheHit = Boolean(cached);
    if (!cached) {
      const bytes = await readFile(verified.real);
      const docKind = target.kind || localFileKind(verified.real) || 'pdf';
      const extracted = (docKind === 'csv' || docKind === 'tsv')
        ? parseLocalTabularBytes(bytes, verified.real)
        : await (await loadPdfParser()).parsePdfBytes(bytes, { signal: req.signal });
      const dehydratedPages = extracted.pages.map(p => ({
        page: p.pdf_page ?? p.page,
        pdf_page: p.pdf_page ?? p.page,
        start: p.start,
        end: p.end,
      }));
      const dehydratedBlocks = (extracted.blocks ?? []).map(b => ({
        block_id: b.block_id,
        kind: b.kind ?? 'paragraph',
        page: b.page,
        start: b.start,
        end: b.end ?? (b.start + (b.text?.length ?? 0)),
      }));
      const artifact_sha256 = sha256(canonicalJson({ full_text: extracted.full_text, pages: dehydratedPages }));
      const diskPayload = {
        version: CACHE_SCHEMA_VERSION,
        source_sha256: target.sha256,
        artifact_sha256,
        parser: extracted.parser,
        page_count: extracted.page_count,
        full_text: extracted.full_text,
        pages: dehydratedPages,
        blocks: dehydratedBlocks,
      };
      await atomicWriteJson(join(cacheDir, `${target.sha256}.json`), diskPayload);
      cached = hydrateLocalCache(diskPayload);
      rememberArtifactLru(target.sha256, cached);
    }

    const head4k = cached.full_text.slice(0, 4000);
    const docKind = target.kind || localFileKind(target.path) || 'pdf';
    const doiInText = target.doi || (docKind === 'pdf'
      ? sanitizeSniffedDoi(/\b10\.\d{4,9}\/[^\s<>"']+/i.exec(cached.full_text.slice(0, 6000))?.[0] || '')
      : '');
    if (target.text_head_4k !== head4k || !target.parsed || target.artifact_sha256 !== cached.artifact_sha256 || (!target.doi && doiInText)) {
      target.text_head_4k = head4k;
      target.parsed = true;
      target.artifact_sha256 = cached.artifact_sha256;
      target.parser = cached.parser;
      if (!target.doi && doiInText) {
        target.doi = doiInText;
        target.extracted = { ...(target.extracted || {}), doi: doiInText };
      }
      await persistIndex().catch(() => {});
    }
    const built = buildPassages(cached, req);
    const suppHint = target.supplements?.length && queryMentionsSupplement(req.query)
      ? `Related local supplements available: ${target.supplements.map(sp => `${sp.filename} (doc_id="${sp.doc_id}")`).join(', ')}. Call bear_read({ doc_id, query }) to inspect supplementary tables or methods.`
      : null;
    return {
      ok: built.status === 'ready',
      status: built.status,
      ...(suppHint ? { supplementary_hint: suppHint } : {}),
      source: {
        source_id: target.source_id,
        doc_id: target.doc_id,
        title: target.title,
        authors: target.authors,
        year: target.year,
        venue: target.venue,
        doi: doiInText || null,
        ...(doiInText ? { document_url: `https://doi.org/${doiInText}`, url: `https://doi.org/${doiInText}` } : {}),
        ...(target.supplements?.length ? { related_supplements: target.supplements } : {}),
        local_path: target.path,
        origin: 'local_project',
        extraction: docKind,
        source_sha256: target.sha256,
        artifact_sha256: cached.artifact_sha256,
        page_count: cached.page_count,
        parser: cached.parser,
        read_scope: 'full_text',
      },
      passages: built.passages,
      anchors: [],
      next: built.next,
      artifact: { full_text: cached.full_text, pages: cached.pages, sha256: cached.artifact_sha256 },
      cache: {
        hit: cacheHit,
        source_verified_by: 'sha256',
        parser: cached.parser,
        artifact_sha256: cached.artifact_sha256,
        source_sha256: target.sha256,
      },
    };
  }

  return { isConfigured, stats, search, findByDoi, read };
}
