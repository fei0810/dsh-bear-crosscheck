/**
 * @fileoverview Zotero 7+ Local HTTP API 只读直连客户端（零导出、零第三方依赖、硬锁回环）。
 *
 * 安全与隐私约束：
 *   - 使用 `node:http` 固定连接 `127.0.0.1:<port>`，绝不经过 HTTP(S)_PROXY、绝不跟随 3xx 重定向；
 *   - 默认关闭（opt-in），仅在用户显式启用 `zotero_api: true` / `BEAR_ZOTERO_API=1` 时探测；
 *   - 元数据检索与本地 PDF 读盘解耦：附件路径必须通过显式 `dirs` / `attachment_roots` 白名单校验，
 *     绝不继承 `.bib` 同目录授权，也绝不自动递归扫描 `~/Zotero/storage`；
 *   - 近期检索结果与附件候选映射原子缓存至 `stateRoot/zotero-api-cache.json`，Zotero 关闭后仍可离线检索，
 *     每次读取 PDF 时仍重新校验当前授权根目录，撤销授权即刻失效。
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDoi, normalizeTitle } from '../src/search/corpus-query.mjs';
import { expandHome, normalizeLocalBasename, resolveSafeFile } from './local-paths.mjs';
import { surnameTokens } from './manuscript-audit.mjs';

const CACHE_SCHEMA_VERSION = 1;
const MAX_CACHE_ENTRIES = 500;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const NEGATIVE_CACHE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 2500;
const MAX_CHILDREN_LOOKUPS = 25;
const MAX_FALLBACK_SUBQUERIES = 4;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'using', 'based', 'study', 'analysis']);

const isWinAbs = s => /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(String(s ?? ''));

function queryTokens(raw) {
  return (String(raw ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])
    .filter(w => !STOP_WORDS.has(w));
}

function safePort(raw) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1024 && n <= 65535 ? n : 23119;
}

function formatZoteroCreators(creators) {
  if (!Array.isArray(creators)) return [];
  return creators
    .map(c => {
      if (!c || typeof c !== 'object') return '';
      if (c.name) return String(c.name).trim();
      return [c.firstName, c.lastName].filter(Boolean).join(' ').trim();
    })
    .filter(Boolean)
    .slice(0, 20);
}

function extractYear(rawDate) {
  const m = /\b((?:19|20)\d{2})\b/.exec(String(rawDate ?? ''));
  return m ? Number(m[1]) : null;
}

function isPdfAttachment(child) {
  const d = child?.data;
  if (!d || d.itemType !== 'attachment') return false;
  if (String(d.contentType || '').toLowerCase() === 'application/pdf') return true;
  return /\.pdf$/i.test(String(d.filename || d.path || ''));
}

function parseLocalFileUrl(rawHref) {
  const s = String(rawHref ?? '').trim();
  if (!s.toLowerCase().startsWith('file:')) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'file:') return null;
    if (u.hostname && u.hostname.toLowerCase() !== 'localhost') return null;
    if (u.username || u.password) return null;
    const fp = fileURLToPath(u);
    if (fp.startsWith('\\\\')) return null;
    return fp;
  } catch {
    return null;
  }
}

export function buildZoteroAttachmentCandidates(child, allowedRoots = []) {
  const out = [];
  const push = p => {
    const clean = String(p ?? '').trim();
    if (!clean || out.includes(clean)) return;
    out.push(clean);
  };
  const d = child?.data ?? {};
  const encHref = child?.links?.enclosure?.href;
  const fromHref = parseLocalFileUrl(encHref);
  if (fromHref) push(fromHref);

  const rawPath = String(d.path || '').trim();
  const filename = String(d.filename || '').trim();
  const key = String(child?.key || '').trim();

  if (rawPath.startsWith('storage:')) {
    const name = rawPath.slice('storage:'.length).replace(/^[\\/]+/, '') || filename;
    if (key && name && !name.includes('..')) {
      for (const root of allowedRoots) push(join(root, key, name));
    }
  } else if (rawPath.startsWith('attachments:')) {
    const rel = rawPath.slice('attachments:'.length).replace(/^[\\/]+/, '');
    if (rel && !rel.split(/[\\/]/).includes('..')) {
      for (const root of allowedRoots) push(resolve(root, rel));
    }
  } else if (rawPath) {
    if (isWinAbs(rawPath)) {
      if (process.platform === 'win32') push(resolve(rawPath));
    } else if (isAbsolute(rawPath)) {
      push(resolve(rawPath));
    } else if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
      push(expandHome(rawPath));
    }
  }

  if ((d.linkMode === 'imported_file' || d.linkMode === 'imported_url') && key && filename && !filename.includes('..')) {
    for (const root of allowedRoots) push(join(root, key, filename));
  }
  return out;
}

export async function buildZoteroAllowedRoots({ dirs = [], attachmentRoots = [] } = {}) {
  const roots = [];
  const seen = new Set();
  for (const dir of [...dirs, ...attachmentRoots]) {
    const realRoot = await realpath(dir).catch(() => '');
    if (!realRoot || seen.has(realRoot)) continue;
    const rst = await stat(realRoot).catch(() => null);
    if (!rst?.isDirectory()) continue;
    seen.add(realRoot);
    roots.push(realRoot);
  }
  return roots;
}

function loopbackGetJson({ port, path, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  return new Promise(resolvePromise => {
    if (signal?.aborted) {
      resolvePromise({ ok: false, reason: 'cancelled' });
      return;
    }
    let settled = false;
    const finish = val => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolvePromise(val);
    };

    const req = http.request({
      host: '127.0.0.1',
      port: safePort(port),
      path,
      method: 'GET',
      agent: false,
      headers: {
        'Zotero-API-Version': '3',
        Accept: 'application/json',
      },
    }, res => {
      const code = Number(res.statusCode) || 0;
      if (code >= 300 && code < 400) {
        res.resume();
        finish({ ok: false, reason: 'zotero_invalid_response', httpStatus: code });
        return;
      }
      if (code === 403) {
        res.resume();
        finish({ ok: false, reason: 'zotero_api_disabled', httpStatus: code });
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        finish({ ok: false, reason: 'zotero_invalid_response', httpStatus: code });
        return;
      }
      let bytes = 0;
      const chunks = [];
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          req.destroy();
          finish({ ok: false, reason: 'zotero_invalid_response', httpStatus: code });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!Array.isArray(parsed)) {
            finish({ ok: false, reason: 'zotero_invalid_response', httpStatus: code });
            return;
          }
          finish({ ok: true, data: parsed, httpStatus: code, headers: res.headers });
        } catch {
          finish({ ok: false, reason: 'zotero_invalid_response', httpStatus: code });
        }
      });
      res.on('error', () => finish({ ok: false, reason: 'zotero_unavailable' }));
    });

    const onAbort = () => {
      req.destroy();
      finish({ ok: false, reason: 'cancelled' });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish({ ok: false, reason: 'zotero_timeout' });
    });
    req.on('error', err => {
      const code = String(err?.code || '');
      if (code === 'ETIMEDOUT' || code === 'ABORT_ERR') finish({ ok: false, reason: 'zotero_timeout' });
      else finish({ ok: false, reason: 'zotero_unavailable' });
    });
    req.end();
  });
}

async function atomicWriteJson(filePath, payload) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  try { await rename(tmp, filePath); } catch (err) { await rm(tmp, { force: true }).catch(() => {}); throw err; }
}

function scoreEntry(entry, query, wantDoi, exactTitle) {
  if (wantDoi && entry.doi === wantDoi) return { score: 2.0, matched_fields: ['doi'] };
  const titleNorm = normalizeTitle(entry.title);
  const qNorm = normalizeTitle(query);
  if (exactTitle) {
    return titleNorm && qNorm && titleNorm === qNorm
      ? { score: 1.8, matched_fields: ['title_exact'] }
      : { score: 0, matched_fields: [] };
  }
  const qToks = queryTokens(query);
  if (!qToks.length) return { score: 0, matched_fields: [] };
  const titleWords = new Set(queryTokens(entry.title));
  const authorWords = new Set((entry.authors ?? []).flatMap(a => surnameTokens(a)));
  const absWords = new Set(queryTokens(`${entry.abstract || ''} ${entry.venue || ''} ${entry.filename || ''}`));
  const matched = new Set();
  let hits = 0;
  for (const t of qToks) {
    if (titleWords.has(t)) { hits += 2; matched.add('title'); }
    else if (authorWords.has(t)) { hits += 1.5; matched.add('authors'); }
    else if (absWords.has(t)) { hits += 1; matched.add('text'); }
  }
  if (titleNorm && qNorm && titleNorm === qNorm) { hits += 4; matched.add('title_exact'); }
  return { score: Math.min(1, hits / Math.max(2, qToks.length * 1.6)), matched_fields: [...matched] };
}

function buildZoteroSubqueries(rawQuery) {
  const s = String(rawQuery ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return [];
  const cjk = [...new Set(s.match(/[\u4e00-\u9fff]{2,}/g) ?? [])];
  const enWords = (s.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) ?? [])
    .filter(w => !STOP_WORDS.has(w.toLowerCase()));
  const out = [];
  const seen = new Set();
  const push = q => {
    const clean = String(q ?? '').trim();
    const key = clean.toLowerCase();
    if (!clean || key === s.toLowerCase() || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  // Prefer distinctive English hyphenated/long domain terms and Chinese chunks.
  const enRanked = [...new Set(enWords)].sort((a, b) => {
    const aScore = (a.includes('-') ? 100 : 0) + a.length;
    const bScore = (b.includes('-') ? 100 : 0) + b.length;
    return bScore - aScore;
  });
  for (const w of enRanked.slice(0, 3)) push(w);
  for (const z of cjk.slice(0, 2)) push(z);
  return out.slice(0, MAX_FALLBACK_SUBQUERIES);
}

function isTopContentItem(it) {
  const t = it?.data?.itemType;
  return Boolean(it?.key) && t && t !== 'attachment' && t !== 'note' && t !== 'annotation';
}

function degradationFor(reason, port) {
  const map = {
    zotero_unavailable: `Zotero Local API (127.0.0.1:${port}) is unreachable; make sure Zotero 7+ is running (using cached Zotero entries when available).`,
    zotero_api_disabled: `Zotero Local API returned HTTP 403; enable "Allow other applications on this computer to communicate with Zotero" in Zotero Settings -> Advanced.`,
    zotero_timeout: `Zotero Local API request timed out on 127.0.0.1:${port}.`,
    zotero_invalid_response: `Local service on 127.0.0.1:${port} returned an unexpected or redirect response and was rejected.`,
    zotero_attachment_outside_allowed_roots: 'Zotero PDF attachment exists outside explicitly authorized retrieval.local_library.dirs / attachment_roots and was not read.',
    zotero_attachment_not_local: 'Zotero entry matched metadata only; no local PDF attachment was found.',
  };
  return {
    capability: 'retrieval.local_library.zotero_api',
    reason_code: reason,
    impact: map[reason] || `Zotero Local API error: ${reason}`,
    retryable: reason === 'zotero_unavailable' || reason === 'zotero_timeout',
  };
}

export function createZoteroClient({ stateRoot }) {
  const cachePath = join(stateRoot, 'zotero-api-cache.json');
  let cacheEntries = null;
  let unavailableUntil = 0;

  async function ensureCacheLoaded() {
    if (cacheEntries) return cacheEntries;
    const raw = await readFile(cachePath, 'utf8').catch(() => null);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.version === CACHE_SCHEMA_VERSION && Array.isArray(parsed.entries)) {
          cacheEntries = new Map(parsed.entries.filter(e => e?.doc_id).map(e => [e.doc_id, e]));
          return cacheEntries;
        }
      } catch { /* corrupt cache */ }
    }
    cacheEntries = new Map();
    return cacheEntries;
  }

  async function saveCacheEntries() {
    if (!cacheEntries) return;
    while (cacheEntries.size > MAX_CACHE_ENTRIES) {
      cacheEntries.delete(cacheEntries.keys().next().value);
    }
    await atomicWriteJson(cachePath, {
      version: CACHE_SCHEMA_VERSION,
      updated_at: new Date().toISOString(),
      entries: [...cacheEntries.values()],
    }).catch(() => {});
  }

  async function classifyMissingCandidate(cand, allowedRoots) {
    if (!Array.isArray(allowedRoots) || !allowedRoots.length) return 'outside_allowed_roots';
    const normCand = resolve(cand);
    const lexInside = allowedRoots.some(r => normCand === r || normCand.startsWith(r + sep));
    if (!lexInside) return 'outside_allowed_roots';
    const rp = await realpath(cand).catch(() => null);
    if (!rp) return 'not_local';
    const realInside = allowedRoots.some(r => rp === r || rp.startsWith(r + sep));
    return realInside ? 'not_local' : 'outside_allowed_roots';
  }

  async function resolveAttachmentState(child, allowedRoots) {
    if (!child) return { attachment_status: 'not_local', safeFile: null, candidates: [] };
    const candidates = buildZoteroAttachmentCandidates(child, allowedRoots);
    let sawOutside = false;
    for (const cand of candidates) {
      const safeFile = await resolveSafeFile(cand, allowedRoots);
      if (safeFile) return { attachment_status: 'authorized', safeFile, candidates };
      const cls = await classifyMissingCandidate(cand, allowedRoots);
      if (cls === 'outside_allowed_roots') sawOutside = true;
    }
    if (sawOutside) {
      return { attachment_status: 'outside_allowed_roots', safeFile: null, candidates };
    }
    return { attachment_status: 'not_local', safeFile: null, candidates };
  }

  async function pickBestPdfAttachment(pdfChildren, allowedRoots) {
    if (!pdfChildren.length) return { child: null, attState: { attachment_status: 'not_local', safeFile: null, candidates: [] } };
    let firstOutside = null;
    let firstAny = null;
    for (const child of pdfChildren) {
      const attState = await resolveAttachmentState(child, allowedRoots);
      if (attState.attachment_status === 'authorized') return { child, attState };
      if (!firstOutside && attState.attachment_status === 'outside_allowed_roots') firstOutside = { child, attState };
      if (!firstAny) firstAny = { child, attState };
    }
    return firstOutside ?? firstAny;
  }

  function makeEntry(item, child, attState) {
    const d = item?.data ?? {};
    const itemKey = String(item?.key || '').trim();
    const attKey = child?.key ? String(child.key).trim() : '';
    const docId = `zot_${itemKey}_${attKey || 'meta'}`;
    return {
      source_id: docId,
      doc_id: docId,
      origin: 'zotero_local_api',
      item_key: itemKey,
      attachment_key: attKey || null,
      title: String(d.title || child?.data?.filename || 'Untitled').trim(),
      authors: formatZoteroCreators(d.creators),
      year: extractYear(d.date),
      venue: String(d.publicationTitle || d.proceedingsTitle || d.bookTitle || d.repository || '').trim() || null,
      doi: normalizeDoi(d.DOI || '') || null,
      abstract: String(d.abstractNote || '').trim(),
      filename: child?.data?.filename ? normalizeLocalBasename(child.data.filename) : null,
      attachment_status: attState.attachment_status,
      candidates: attState.candidates,
      updated_at: new Date().toISOString(),
    };
  }

  async function search({ query, doi = null, limit = 10, exactTitle = false, port = 23119, allowedRoots = [], signal } = {}) {
    const cleanPort = safePort(port);
    const cache = await ensureCacheLoaded();
    const wantDoi = normalizeDoi(doi ?? query);
    const degradations = [];

    const fallbackFromCache = reason => {
      degradations.push(degradationFor(reason, cleanPort));
      const cachedList = [...cache.values()];
      const scored = cachedList
        .map(entry => ({ entry, ...scoreEntry(entry, query, wantDoi, exactTitle) }))
        .filter(r => r.score >= 0.2 || r.matched_fields.includes('doi') || r.matched_fields.includes('title_exact'))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
      return {
        status: scored.length ? 'completed' : 'empty',
        successful: false,
        reason_code: reason,
        entries: scored.map(s => ({ ...s.entry, score: Number(s.score.toFixed(3)), matched_fields: s.matched_fields })),
        degradations,
        cached_fallback: true,
      };
    };

    if (Date.now() < unavailableUntil) {
      return fallbackFromCache('zotero_unavailable');
    }

    const qParam = wantDoi || String(query ?? '').trim();
    const effectiveLimit = Math.min(MAX_CHILDREN_LOOKUPS, Math.max(1, Number(limit) || 10));
    const qLimit = Math.min(25, Math.max(5, effectiveLimit));
    const qMode = wantDoi ? '&qmode=everything' : '';
    const apiPath = `/api/users/0/items/top?q=${encodeURIComponent(qParam)}${qMode}&limit=${qLimit}`;
    const res = await loopbackGetJson({ port: cleanPort, path: apiPath, signal });
    if (!res.ok) {
      if (res.reason === 'zotero_unavailable') unavailableUntil = Date.now() + NEGATIVE_CACHE_MS;
      if (res.reason === 'cancelled') return { status: 'cancelled', successful: false, entries: [], degradations: [] };
      return fallbackFromCache(res.reason);
    }

    unavailableUntil = 0;
    let topItems = res.data.filter(isTopContentItem);

    // Zotero ?q= uses strict AND matching; on 0 hits for multi-term/bilingual queries,
    // fan out concise sub-queries with qmode=everything and re-rank locally by full-query overlap.
    if (!topItems.length && !wantDoi && !exactTitle) {
      const subQueries = buildZoteroSubqueries(query);
      if (subQueries.length) {
        const byKey = new Map();
        const subResults = await Promise.all(subQueries.map(sq => loopbackGetJson({
          port: cleanPort,
          path: `/api/users/0/items/top?q=${encodeURIComponent(sq)}&qmode=everything&limit=15`,
          signal,
        })));
        for (const sr of subResults) {
          if (!sr.ok) continue;
          for (const it of sr.data) {
            if (isTopContentItem(it) && !byKey.has(it.key)) byKey.set(it.key, it);
          }
        }
        topItems = [...byKey.values()]
          .map(it => {
            const d = it?.data ?? {};
            const sc = scoreEntry({
              title: String(d.title || ''),
              authors: formatZoteroCreators(d.creators),
              venue: String(d.publicationTitle || d.proceedingsTitle || ''),
              abstract: String(d.abstractNote || ''),
              doi: normalizeDoi(d.DOI || '') || null,
            }, query, '', false);
            return { it, score: sc.score };
          })
          .sort((a, b) => b.score - a.score)
          .map(x => x.it);
      }
    }

    const sliceTop = topItems.slice(0, effectiveLimit);
    const resolvedItems = new Array(sliceTop.length);
    let cursor = 0;
    const workerCount = Math.min(4, sliceTop.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < sliceTop.length && !signal?.aborted) {
        const idx = cursor++;
        const item = sliceTop[idx];
        let pdfChildren = [];
        const numChildren = Number(item?.meta?.numChildren) || 0;
        if (numChildren > 0) {
          const chRes = await loopbackGetJson({
            port: cleanPort,
            path: `/api/users/0/items/${encodeURIComponent(item.key)}/children?limit=20`,
            signal,
          });
          if (chRes.ok) {
            pdfChildren = chRes.data.filter(isPdfAttachment);
          }
        }
        const picked = await pickBestPdfAttachment(pdfChildren, allowedRoots);
        resolvedItems[idx] = { item, pdfChild: picked.child, attState: picked.attState };
      }
    });
    await Promise.all(workers);

    const entries = [];
    let sawOutsideRoot = false;
    let dirty = false;
    for (const rec of resolvedItems) {
      if (!rec) continue;
      const { item, pdfChild, attState } = rec;
      if (attState.attachment_status === 'outside_allowed_roots') sawOutsideRoot = true;
      const entry = makeEntry(item, pdfChild, attState);
      cache.delete(entry.doc_id);
      cache.set(entry.doc_id, entry);
      dirty = true;
      const sc = scoreEntry(entry, query, wantDoi, exactTitle);
      const effectiveScore = sc.score > 0 ? sc.score : (wantDoi && entry.doi === wantDoi ? 2.0 : 0.45);
      entries.push({ ...entry, score: Number(effectiveScore.toFixed(3)), matched_fields: sc.matched_fields.length ? sc.matched_fields : ['zotero_q'] });
    }
    if (dirty) await saveCacheEntries();
    if (sawOutsideRoot) degradations.push(degradationFor('zotero_attachment_outside_allowed_roots', cleanPort));

    entries.sort((a, b) => b.score - a.score);
    const sliced = entries.slice(0, limit);
    return {
      status: sliced.length ? 'completed' : 'empty',
      successful: true,
      entries: sliced,
      degradations,
      cached_fallback: false,
    };
  }

  async function findByDocId(docId) {
    const cache = await ensureCacheLoaded();
    return cache.get(String(docId ?? '')) ?? null;
  }

  async function probe({ port = 23119 } = {}) {
    const cleanPort = safePort(port);
    const res = await loopbackGetJson({ port: cleanPort, path: '/api/users/0/items/top?limit=1', timeoutMs: 1200 });
    return {
      reachable: res.ok,
      reason_code: res.ok ? null : res.reason,
      zotero_version: res.ok ? String(res.headers?.['x-zotero-version'] || '') : null,
    };
  }

  return { search, findByDocId, probe, degradationFor };
}
