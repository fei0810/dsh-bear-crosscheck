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
import { parseZoteroBib } from './local-bib-parser.mjs';
import { buildAllowedRoots, expandHome, normalizeLocalBasename, resolveSafeFile } from './local-paths.mjs';
import { buildZoteroAllowedRoots, createZoteroClient } from './zotero-client.mjs';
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
import { buildLocalPassages, localQueryTokens as queryTokens } from './local-passages.mjs';

const CACHE_SCHEMA_VERSION = 3;
const INDEX_SCHEMA_VERSION = 3;
const SYNC_SHORT_CIRCUIT_MS = 30_000;
const MAX_SCAN_DEPTH = 5;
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
  const zoteroClient = createZoteroClient({ stateRoot });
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
    const zoteroApi = raw.zotero_api === true;
    const rawPort = Number(raw.zotero_port);
    const zoteroPort = Number.isSafeInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 23119;
    const maxFiles = Number.isSafeInteger(raw.max_files) ? Math.min(2000, Math.max(1, raw.max_files)) : 200;
    return { enabled: raw.enabled !== false, dirs, attachmentRoots, zoteroBib, zoteroApi, zoteroPort, maxFiles };
  }

  function isConfigured() {
    const s = settings();
    return s.enabled && (s.dirs.length > 0 || Boolean(s.zoteroBib) || s.zoteroApi);
  }

  function stats() {
    const s = settings();
    const hasStaticSource = s.dirs.length > 0 || Boolean(s.zoteroBib);
    return {
      enabled: s.enabled,
      configured: isConfigured(),
      zotero_api: s.zoteroApi,
      ...(s.zoteroApi ? { zotero_mode: 'live_api' } : {}),
      ...(hasStaticSource || !s.zoteroApi ? { indexed_docs: memoryIndex?.docs?.length ?? 0 } : {}),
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

  function zoteroEntryToCandidate(entry) {
    return {
      document: {
        source_id: entry.source_id,
        doc_id: entry.doc_id,
        origin: 'zotero_local_api',
        attachment_status: entry.attachment_status,
        metadata: {
          title: entry.title,
          authors: entry.authors,
          year: entry.year,
          venue: entry.venue,
          doi: entry.doi,
          abstract: entry.abstract,
        },
      },
      score: entry.score,
      matched_fields: entry.matched_fields,
    };
  }

  async function search({ query, limit = 10, doi = null, exactTitle = false, signal } = {}) {
    const s = settings();
    const docs = await syncIndex(signal);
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
    const degradations = [];
    let successful = true;
    let zoteroCount = 0;

    if (s.enabled && s.zoteroApi) {
      const zAllowedRoots = await buildZoteroAllowedRoots(s);
      const zRes = await zoteroClient.search({ query, doi: wantDoi, limit, exactTitle, port: s.zoteroPort, allowedRoots: zAllowedRoots, signal });
      degradations.push(...(zRes.degradations ?? []));
      if (!zRes.successful && !docs.length) successful = false;
      const seenDois = new Set(candidates.map(c => normalizeDoi(c.document?.metadata?.doi)).filter(Boolean));
      const seenTitles = new Set(candidates.map(c => normalizeTitle(c.document?.metadata?.title)).filter(Boolean));
      for (const entry of zRes.entries ?? []) {
        const dKey = normalizeDoi(entry.doi);
        const tKey = normalizeTitle(entry.title);
        if ((dKey && seenDois.has(dKey)) || (tKey && seenTitles.has(tKey))) continue;
        if (dKey) seenDois.add(dKey);
        if (tKey) seenTitles.add(tKey);
        candidates.push(zoteroEntryToCandidate(entry));
        zoteroCount += 1;
      }
      candidates.sort((a, b) => b.score - a.score);
    }

    const finalCands = candidates.slice(0, limit);
    return {
      status: finalCands.length ? 'completed' : 'empty',
      successful,
      candidates: finalCands,
      indexed_count: docs.length + zoteroCount,
      ...(degradations.length ? { degradations } : {}),
      ...(lastOutOfRootCount > 0 ? { out_of_root_skipped: lastOutOfRootCount } : {}),
    };
  }

  async function findByDoi(doi, { signal } = {}) {
    const want = normalizeDoi(doi);
    if (!want) return null;
    const docs = await syncIndex(signal);
    const localHit = docs.find(d => d.doi === want && !d.is_supplementary && (d.kind || 'pdf') === 'pdf')
      ?? docs.find(d => d.doi === want)
      ?? null;
    if (localHit) return localHit;
    const s = settings();
    if (s.enabled && s.zoteroApi) {
      const zAllowedRoots = await buildZoteroAllowedRoots(s);
      const zRes = await zoteroClient.search({ query: want, doi: want, limit: 3, port: s.zoteroPort, allowedRoots: zAllowedRoots, signal });
      const matched = (zRes.entries ?? []).find(e => e.doi === want && e.attachment_status === 'authorized');
      if (matched) return { doc_id: matched.doc_id, source_id: matched.source_id, doi: matched.doi, title: matched.title, origin: 'zotero_local_api' };
    }
    return null;
  }

  async function resolveZoteroTarget(req, s) {
    const entry = req.doc_id?.startsWith('zot_')
      ? await zoteroClient.findByDocId(req.doc_id)
      : null;
    if (!entry) return { target: null, allowedRoots: null, degradation: null };
    const zAllowedRoots = await buildZoteroAllowedRoots(s);
    for (const cand of entry.candidates ?? []) {
      const verified = await resolveSafeFile(cand, zAllowedRoots);
      if (verified) {
        const bytes = await readFile(verified.real);
        const fileSha = sha256(bytes);
        return {
          allowedRoots: zAllowedRoots,
          degradation: null,
          target: {
            source_id: entry.source_id,
            doc_id: entry.doc_id,
            path: verified.real,
            kind: 'pdf',
            size: verified.size,
            mtimeMs: verified.mtimeMs,
            sha256: fileSha,
            title: entry.title,
            authors: entry.authors,
            year: entry.year,
            venue: entry.venue,
            doi: entry.doi,
            abstract: entry.abstract,
            text_head_4k: '',
            parsed: false,
            supplements: [],
          },
        };
      }
    }
    const hasCandidateOutside = (entry.candidates ?? []).some(cand => {
      const norm = String(cand ?? '');
      return !zAllowedRoots.some(r => norm === r || norm.startsWith(`${r}/`) || norm.startsWith(`${r}\\`));
    });
    const reason = (entry.attachment_status === 'outside_allowed_roots' || hasCandidateOutside || (!zAllowedRoots.length && (entry.candidates?.length ?? 0) > 0))
      ? 'zotero_attachment_outside_allowed_roots'
      : 'zotero_attachment_not_local';
    return { target: null, allowedRoots: zAllowedRoots, degradation: zoteroClient.degradationFor(reason, s.zoteroPort) };
  }

  async function read(req = {}) {
    const s = settings();
    let target = null;
    let overrideAllowedRoots = null;
    if (typeof req.doc_id === 'string' && req.doc_id.startsWith('zot_')) {
      if (!s.enabled || !s.zoteroApi) return { ok: false, status: 'not_indexed', passages: [], candidates: [] };
      const zResolved = await resolveZoteroTarget(req, s);
      if (!zResolved.target) {
        return {
          ok: false,
          status: 'not_found',
          passages: [],
          candidates: [],
          ...(zResolved.degradation ? { degradations: [zResolved.degradation] } : {}),
        };
      }
      target = zResolved.target;
      overrideAllowedRoots = zResolved.allowedRoots;
    } else {
      const docs = await syncIndex(req.signal);
      if (!docs.length && !s.zoteroApi) return { ok: false, status: 'not_indexed', passages: [], candidates: [] };
      if (req.doc_id) target = docs.find(d => d.doc_id === req.doc_id || d.source_id === req.doc_id) ?? null;
      else if (req.path) {
        const wanted = expandHome(req.path);
        const realWanted = await realpath(wanted).catch(() => wanted);
        const { allowedRoots: rRoots } = await buildAllowedRoots(s);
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
        const pickedId = top[0].document.doc_id;
        if (pickedId?.startsWith('zot_')) {
          const zResolved = await resolveZoteroTarget({ doc_id: pickedId }, s);
          if (!zResolved.target) {
            return {
              ok: false, status: 'not_found', passages: [], candidates: [],
              ...(zResolved.degradation ? { degradations: [zResolved.degradation] } : {}),
            };
          }
          target = zResolved.target;
          overrideAllowedRoots = zResolved.allowedRoots;
        } else {
          target = docs.find(d => d.doc_id === pickedId) ?? null;
        }
      }
      if (!target) return { ok: false, status: 'not_found', passages: [], candidates: [] };
    }

    const allowedRoots = overrideAllowedRoots ?? (await buildAllowedRoots(s)).allowedRoots;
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
    const built = buildLocalPassages(cached, req);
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
