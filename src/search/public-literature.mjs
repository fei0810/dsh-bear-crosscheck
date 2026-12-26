import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const europePmc = 'https://www.ebi.ac.uk/europepmc/webservices/rest';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

const outboundHttpState = { active: 0, waiters: [] };
const outboundHostStates = new Map();
const STRICT_RATE_HOSTS = new Set(['api.crossref.org', 'eutils.ncbi.nlm.nih.gov', 'export.arxiv.org']);

export function resetOutboundHttpState() {
  if (outboundHttpState.active === 0 && outboundHttpState.waiters.length === 0) {
    outboundHostStates.clear();
  }
}

function normalizeHostKey(rawHost) {
  if (!rawHost || typeof rawHost !== 'string') return null;
  const cleaned = rawHost.trim().toLowerCase().replace(/:\d+$/, '');
  return cleaned || null;
}

function getHostState(hostKey) {
  let st = outboundHostStates.get(hostKey);
  if (!st) {
    st = { active: 0, waiters: [], cooldownUntil: 0 };
    if (outboundHostStates.size >= 256) outboundHostStates.delete(outboundHostStates.keys().next().value);
    outboundHostStates.set(hostKey, st);
  }
  return st;
}

export function noteHostRateLimit(host, retryAfterMs = 4000) {
  const hostKey = normalizeHostKey(host);
  if (!hostKey) return 0;
  const boundedMs = Math.max(500, Math.min(15000, Number(retryAfterMs) || 4000));
  const st = getHostState(hostKey);
  st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + boundedMs);
  return st.cooldownUntil;
}

export function getHostCooldownRemainingMs(host) {
  const hostKey = normalizeHostKey(host);
  if (!hostKey) return 0;
  const st = outboundHostStates.get(hostKey);
  return st ? Math.max(0, st.cooldownUntil - Date.now()) : 0;
}

const apiKeyPoolStates = new Map();

function getKeyPoolState(provider) {
  const key = String(provider || 'default').trim().toLowerCase();
  if (!apiKeyPoolStates.has(key)) {
    apiKeyPoolStates.set(key, {
      index: 0,
      cooldownUntil: new Map(),
      disabled: new Set(),
    });
  }
  return apiKeyPoolStates.get(key);
}

/**
 * Parse comma/whitespace-delimited API keys into a deduplicated ordered array.
 */
export function parseApiKeyPool(raw) {
  if (typeof raw !== 'string') return [];
  const seen = new Set();
  const keys = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    keys.push(trimmed);
  }
  return keys;
}

/**
 * Select the next healthy API key for a provider using round-robin rotation.
 */
export function selectPooledApiKey(provider, raw) {
  const keys = parseApiKeyPool(raw);
  if (!keys.length) {
    return { key: null, poolSize: 0, allDisabled: false, minWaitMs: 0 };
  }
  const state = getKeyPoolState(provider);
  const now = Date.now();
  let hasEnabled = false;
  let minWaitMs = Infinity;
  const n = keys.length;
  const start = state.index % n;
  for (let offset = 0; offset < n; offset += 1) {
    const idx = (start + offset) % n;
    const candidate = keys[idx];
    if (state.disabled.has(candidate)) continue;
    hasEnabled = true;
    const until = state.cooldownUntil.get(candidate) ?? 0;
    if (until <= now) {
      state.index = (idx + 1) % n;
      return { key: candidate, poolSize: n, allDisabled: false, minWaitMs: 0 };
    }
    minWaitMs = Math.min(minWaitMs, Math.max(0, until - now));
  }
  if (!hasEnabled) {
    return { key: null, poolSize: n, allDisabled: true, minWaitMs: 0 };
  }
  return {
    key: null,
    poolSize: n,
    allDisabled: false,
    minWaitMs: Number.isFinite(minWaitMs) ? minWaitMs : 0,
  };
}

export function pickPooledApiKey(provider, raw) {
  return selectPooledApiKey(provider, raw).key;
}

/**
 * Place a specific pooled key in temporary cooldown (429) or disable it permanently (401/402/403).
 */
export function markPooledKeyCooldown(provider, usedKey, cooldownMs = 15000, { openCircuit = false } = {}) {
  const key = typeof usedKey === 'string' ? usedKey.trim() : '';
  if (!key) return;
  const state = getKeyPoolState(provider);
  if (openCircuit) {
    state.disabled.add(key);
    return;
  }
  const duration = Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : 0;
  if (duration > 0) {
    state.cooldownUntil.set(key, Date.now() + duration);
  }
}

export function resetApiKeyPoolState(provider) {
  if (provider) {
    apiKeyPoolStates.delete(String(provider).trim().toLowerCase());
    return;
  }
  apiKeyPoolStates.clear();
}

async function acquireSemaphoreSlot(state, limit, signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  if (state.active < limit) {
    state.active++;
    return 0;
  }
  const waitStart = Date.now();
  await new Promise((resolvePermit, rejectPermit) => {
    const entry = {
      resolve: () => {
        signal?.removeEventListener('abort', onAbort);
        resolvePermit();
      },
    };
    const onAbort = () => {
      const idx = state.waiters.indexOf(entry);
      if (idx >= 0) state.waiters.splice(idx, 1);
      rejectPermit(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    state.waiters.push(entry);
  });
  return Math.max(0, Date.now() - waitStart);
}

function releaseSemaphoreSlot(state, limit) {
  const next = state.active <= limit ? state.waiters.shift() : null;
  if (next) {
    next.resolve();
  } else {
    state.active = Math.max(0, state.active - 1);
  }
}

export async function withOutboundHttpPermit(fn, { maxConcurrent = 16, host = null, maxPerHost = 4, signal, onPermitWait } = {}) {
  const globalLimit = Math.max(1, Number(maxConcurrent) || 16);
  const hostKey = normalizeHostKey(host);
  const rawHostCap = Math.max(1, Number(maxPerHost) || 4);
  const hostLimit = hostKey && STRICT_RATE_HOSTS.has(hostKey) ? Math.min(rawHostCap, 2) : rawHostCap;
  const hostState = hostKey ? getHostState(hostKey) : null;

  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  const waitStart = Date.now();
  let hostAcquired = false;
  let globalAcquired = false;
  try {
    if (hostState) {
      await acquireSemaphoreSlot(hostState, hostLimit, signal);
      hostAcquired = true;
    }
    await acquireSemaphoreSlot(outboundHttpState, globalLimit, signal);
    globalAcquired = true;
    const waitMs = Math.max(0, Date.now() - waitStart);
    if (typeof onPermitWait === 'function') {
      onPermitWait({ waitMs, waitStart, waitEnd: Date.now() });
    }
    return await fn();
  } finally {
    if (globalAcquired) releaseSemaphoreSlot(outboundHttpState, globalLimit);
    if (hostAcquired && hostState) releaseSemaphoreSlot(hostState, hostLimit);
  }
}

export const literatureDoi = value => {
  const doi = String(value ?? '').trim().toLowerCase();
  return /^10\.\d{4,9}\/[a-z0-9._;()/:+<>-]+$/.test(doi) ? doi : null;
};

export function publicationWindow(from, to) {
  for (const date of [from, to]) {
    if (date === undefined) continue;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)
      throw new Error('Publication dates must use valid YYYY-MM-DD calendar dates');
  }
  if (from && to && from > to) throw new Error('Publication window start must not follow the end');
}

export async function readPublicBytes(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
}

// Both DSH Cite and the final DOI check share this controller within a run.
export function createCrossrefFetch(request = fetch, { defaultCooldownMs = 45000, minIntervalMs = 400, maxConsecutive429 = 2, maxCooldownMs = 180000 } = {}) {
  let previous = Promise.resolve(), lastStart = 0, blockedUntil = 0, consecutive429 = 0;
  let halfOpenPromise = null;
  const cache = new Map();
  const normalizeCacheKey = target => {
    if (/^\/works\/10\./i.test(target.pathname)) {
      try {
        return `${target.origin}/works/${encodeURIComponent(decodeURIComponent(target.pathname.slice(7)).toLowerCase())}${target.search}`;
      } catch {
        return `${target.origin}${target.pathname.toLowerCase()}${target.search}`;
      }
    }
    return target.href;
  };
  const cooldownResponse = (halfOpenState = '0', extraHeaders = []) => new Response(null, {
    status: 429,
    headers: [['x-bear-crossref-cooldown', '1'], ['x-bear-crossref-half-open', halfOpenState], ...extraHeaders],
  });
  const computeCooldownMs = response => {
    const header = response.headers.get('retry-after');
    const delayMs = header === null ? NaN : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(delayMs)) return Math.max(minIntervalMs, Math.min(maxCooldownMs, delayMs));
    if (consecutive429 < maxConsecutive429) return minIntervalMs;
    const backoffPow = Math.min(2, Math.max(0, consecutive429 - maxConsecutive429));
    return Math.min(maxCooldownMs, defaultCooldownMs * (2 ** backoffPow));
  };
  const enqueueRequest = (target, init, cacheKey, cacheable, isHalfOpenProbe) => {
    const next = previous.then(async () => {
      init.signal?.throwIfAborted();
      const saved = cacheable && cache.get(cacheKey);
      if (saved) return new Response(saved.bytes, { status: 200, headers: saved.headers });
      if (!isHalfOpenProbe && Date.now() < blockedUntil) {
        return cooldownResponse('0');
      }
      const delay = Math.max(0, lastStart + minIntervalMs - Date.now());
      if (delay) await wait(delay, undefined, { signal: init.signal });
      lastStart = Date.now();
      const response = await request(target.href, { ...init, redirect: 'error' });
      if (response.status === 429) {
        consecutive429 += 1;
        if (response.headers.get('retry-after') !== null || consecutive429 >= maxConsecutive429) {
          blockedUntil = Math.max(blockedUntil, Date.now() + computeCooldownMs(response));
        }
        await response.body?.cancel();
        return new Response(null, { status: 429, headers: response.headers });
      }
      if (!response.ok) {
        await response.body?.cancel();
        return new Response(null, { status: response.status, headers: response.headers });
      }
      consecutive429 = 0;
      blockedUntil = 0;
      const bytes = await readPublicBytes(response, 4 * 1024 * 1024);
      if (!bytes) return new Response(null, { status: 502, headers: { 'x-bear-response-too-large': '1' } });
      if (cacheable && bytes.length <= 1024 * 1024) {
        if (cache.size >= 128) cache.delete(cache.keys().next().value);
        cache.set(cacheKey, { bytes, headers: [...response.headers.entries()] });
      }
      return new Response(bytes, { status: response.status, headers: response.headers });
    });
    previous = next.catch(() => {});
    return next;
  };
  return async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    let target;
    try { target = new URL(url); } catch { throw new Error('Unexpected Crossref destination'); }
    if (target.origin !== 'https://api.crossref.org' || target.username || target.password) {
      throw new Error('Unexpected Crossref destination');
    }
    init.signal?.throwIfAborted();
    const cacheable = method === 'GET';
    const cacheKey = normalizeCacheKey(target);
    if (cacheable) {
      const fastSaved = cache.get(cacheKey);
      if (fastSaved) return new Response(fastSaved.bytes, { status: 200, headers: fastSaved.headers });
    }
    if (Date.now() < blockedUntil) {
      return cooldownResponse('0');
    }
    if (consecutive429 >= maxConsecutive429) {
      if (halfOpenPromise) {
        const probeOutcome = await halfOpenPromise;
        init.signal?.throwIfAborted();
        if (!probeOutcome.recovered) return cooldownResponse('shared_fail');
        if (cacheable) {
          const postProbeSaved = cache.get(cacheKey);
          if (postProbeSaved) return new Response(postProbeSaved.bytes, { status: 200, headers: postProbeSaved.headers });
        }
        return enqueueRequest(target, init, cacheKey, cacheable, false);
      }
      let resolveProbe;
      const probeGate = new Promise(r => { resolveProbe = r; });
      halfOpenPromise = probeGate;
      try {
        const probeResponse = await enqueueRequest(target, init, cacheKey, cacheable, true);
        const recovered = probeResponse.status !== 429 && (probeResponse.ok || probeResponse.status < 500);
        if (recovered && consecutive429 > 0) consecutive429 = 0;
        resolveProbe({ recovered });
        return probeResponse;
      } catch (err) {
        resolveProbe({ recovered: false });
        throw err;
      } finally {
        if (halfOpenPromise === probeGate) halfOpenPromise = null;
      }
    }
    return enqueueRequest(target, init, cacheKey, cacheable, false);
  };
}

export function literatureIdentifier(value) {
  const id = String(value ?? '').trim()
    .replace(/^https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/([1-9]\d{0,8})\/?$/i, '$1')
    .replace(/^https:\/\/(?:pmc\.ncbi\.nlm\.nih\.gov|europepmc\.org)\/articles\/(PMC[1-9]\d{0,9})\/?$/i, '$1');
  const pmid = /^(?:PMID\s*:\s*)?([1-9]\d{0,8})$/i.exec(id)?.[1];
  if (pmid) return { kind: 'pmid', value: pmid };
  if (/^PMC[1-9]\d{0,9}$/i.test(id)) return { kind: 'pmcid', value: id.toUpperCase() };
  const doi = literatureDoi(id.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, ''));
  return doi ? { kind: 'doi', value: doi } : null;
}

function articleRecord(row) {
  const pmid = /^[1-9]\d{0,8}$/.test(row.pmid ?? '') ? row.pmid :
    row.source === 'MED' && /^[1-9]\d{0,8}$/.test(row.id ?? '') ? row.id : null;
  const pmcid = /^PMC[1-9]\d{0,9}$/.test(row.pmcid ?? '') ? row.pmcid : null;
  return {
    pmid, pmcid, doi: literatureDoi(row.doi), title: typeof row.title === 'string' ? row.title : null,
    authors: (Array.isArray(row.authorList?.author) ? row.authorList.author : []).filter(author => author && typeof author === 'object').map(author => ({
      name: author.fullName ?? author.collectiveName ?? null, family: author.lastName ?? null, given: author.firstName ?? null,
    })),
    year: row.pubYear ?? null, journal: row.journalInfo?.journal?.title ?? row.journalTitle ?? null,
    publication_types: row.pubTypeList?.pubType ?? [],
    abstract: typeof row.abstractText === 'string' ? row.abstractText : null, open_access: row.isOpenAccess === 'Y',
    url: pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : pmcid ? `https://europepmc.org/articles/${pmcid}` : null,
    fulltext_url: row.isOpenAccess === 'Y' && pmcid ? `${europePmc}/${pmcid}/fullTextXML` : null,
  };
}

export async function lookupEuropePmc(ids, signal, request = fetch) {
  if (!ids.length || ids.length > 24 || ids.some(id => literatureIdentifier(id.value)?.kind !== id.kind))
    throw new Error('Provide 1 to 24 normalized PubMed identifiers or DOIs');
  const clauses = ids.map(({ kind, value }) => {
    if (kind === 'pmid') return `(EXT_ID:${value} AND SRC:MED)`;
    if (kind === 'pmcid') return `PMCID:${value}`;
    return `DOI:"${value}"`;
  });
  const url = new URL(europePmc + '/search');
  url.search = new URLSearchParams({ query: clauses.join(' OR '), format: 'json', resultType: 'core', pageSize: '100' });
  const response = await request(url.href, { signal, redirect: 'error', headers: { accept: 'application/json' } });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: 'europe_pmc_http_' + response.status, url: url.href, records: [] };
  }
  const raw = await readPublicBytes(response, 4 * 1024 * 1024);
  if (!raw) return { status: 'europe_pmc_response_too_large', url: url.href, records: [] };
  let value;
  try { value = JSON.parse(raw); } catch {}
  const rows = value?.resultList?.result;
  if (!Array.isArray(rows)) return { status: 'europe_pmc_invalid_response', url: url.href, records: [] };
  return { status: value.hitCount > rows.length ? 'europe_pmc_incomplete_result' : 'retrieved', url: url.href, sha256: digest(raw),
    records: rows.filter(row => row && typeof row === 'object').map(articleRecord)
      .filter(row => ids.some(id => row[id.kind] === id.value)) };
}

export function projectJatsXmlNode(rawBytesOrStr) {
  const raw = Buffer.isBuffer(rawBytesOrStr)
    ? rawBytesOrStr.toString('utf8')
    : String(rawBytesOrStr ?? '');
  if (!raw || /<!ENTITY\b/i.test(raw)) return null;
  const decodeXml = str => String(str ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_m, d) => { const c = Number(d); return Number.isFinite(c) && c > 0 ? String.fromCodePoint(c) : ''; })
    .replace(/&#x([0-9a-fA-F]+);/gi, (_m, h) => { const c = parseInt(h, 16); return Number.isFinite(c) && c > 0 ? String.fromCodePoint(c) : ''; })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  const plainText = xmlFrag => decodeXml(String(xmlFrag ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const findFirstTag = (xml, tagName) => {
    const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tagName}(?:\\s+[^>]*)?>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?${tagName}>`, 'i');
    return re.exec(xml);
  };
  let scope = raw;
  const setMatch = findFirstTag(raw, 'pmc-articleset');
  if (setMatch) {
    const articles = [...setMatch[1].matchAll(/<(?:[a-z0-9_-]+:)?article(?:\s+[^>]*)?>[\s\S]*?<\/(?:[a-z0-9_-]+:)?article>/gi)];
    if (articles.length === 1) scope = articles[0][0];
  }
  const articleOpen = /<(?:[a-z0-9_-]+:)?article(?:\s+[^>]*)?>/i.exec(scope);
  const frontMatch = findFirstTag(scope, 'front');
  const bodyMatch = findFirstTag(scope, 'body');
  if (!articleOpen || !frontMatch || !bodyMatch) return null;
  const metaMatch = findFirstTag(frontMatch[1], 'article-meta');
  if (!metaMatch) return null;
  const metaXml = metaMatch[1];
  const floatsMatch = findFirstTag(scope, 'floats-group') ?? findFirstTag(scope, 'floats-wrap');
  const bodyXml = floatsMatch
    ? `${bodyMatch[1]}\n<sec id="floats" sec-type="Tables and Figures">${floatsMatch[1]}</sec>`
    : bodyMatch[1];

  const ids = {};
  const idMap = { pmc: 'pmcid', pmcid: 'pmcid', pmid: 'pmid', doi: 'doi' };
  const idRe = /<(?:[a-z0-9_-]+:)?article-id\b([^>]*)>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?article-id>/gi;
  let idm;
  while ((idm = idRe.exec(metaXml)) !== null) {
    const attrM = /pub-id-type\s*=\s*["']([^"']+)["']/i.exec(idm[1]);
    const kind = idMap[(attrM?.[1] ?? '').toLowerCase()];
    if (!kind) continue;
    let val = plainText(idm[2]);
    if (kind === 'pmcid') {
      val = val.toUpperCase();
      if (/^\d+$/.test(val)) val = 'PMC' + val;
    }
    if (val) (ids[kind] ??= []).push(val);
  }
  const titleGroup = findFirstTag(metaXml, 'title-group');
  const articleTitle = titleGroup ? findFirstTag(titleGroup[1], 'article-title') : findFirstTag(metaXml, 'article-title');
  const title = articleTitle ? plainText(articleTitle[1]) : '';

  let cleanBody = bodyXml;
  for (const skipTag of ['ref-list', 'sub-article', 'supplementary-material']) {
    const skipRe = new RegExp(`<(?:[a-z0-9_-]+:)?${skipTag}(?:\\s+[^>]*)?>[\\s\\S]*?<\\/(?:[a-z0-9_-]+:)?${skipTag}>`, 'gi');
    cleanBody = cleanBody.replace(skipRe, ' ');
  }

  // Extract top-level blocks in exact document order while tracking <sec id="..."> hierarchy
  const tokenRe = /<(\/?)(?:[a-z0-9_-]+:)?(sec|table-wrap|fig|title|p)(?:\s+([^>]*))?(\/?)>/gi;
  const blocks = [];
  const blockSections = [];
  const tableBlocks = [];
  const secStack = [];
  let secSeq = 0;
  let paragraphs = 0;
  let tables = 0;
  let cursor = 0;
  const findClose = (src, startAfterOpen, tagName) => {
    const openRe = new RegExp(`<\\/?(?:[a-z0-9_-]+:)?${tagName}(?:\\s+[^>]*)?>`, 'gi');
    openRe.lastIndex = startAfterOpen;
    let depth = 1;
    let m;
    while ((m = openRe.exec(src)) !== null) {
      const tok = m[0];
      if (tok.startsWith('</')) {
        depth--;
        if (depth === 0) return { contentEnd: m.index, afterClose: openRe.lastIndex };
      } else if (!tok.endsWith('/>')) {
        depth++;
      }
    }
    return null;
  };
  const currentSec = () => secStack.at(-1) ?? { id: 'body', title: null };
  const pushBlock = (textVal, secOverride = null) => {
    const sec = secOverride ?? currentSec();
    blocks.push(textVal);
    blockSections.push({ id: sec.id, title: sec.title });
  };
  const emitTableWrap = (twAttrs, twInner) => {
    const idAttr = /\bid\s*=\s*["']([\w.:-]+)["']/i.exec(twAttrs)?.[1] ?? '';
    const labelM = findFirstTag(twInner, 'label');
    const label = (labelM ? plainText(labelM[1]) : '') || idAttr || `Table ${tables + 1}`;
    const capM = findFirstTag(twInner, 'caption');
    const capText = capM ? plainText(capM[1]) : '';
    const footM = findFirstTag(twInner, 'table-wrap-foot');
    const lines = [];
    const trRe = /<(?:[a-z0-9_-]+:)?tr(?:\s+[^>]*)?>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?tr>/gi;
    let trM;
    while ((trM = trRe.exec(twInner)) !== null) {
      const cells = [];
      const cellRe = /<(?:[a-z0-9_-]+:)?(td|th)(?:\s+([^>]*))?>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?\1>/gi;
      let cm;
      while ((cm = cellRe.exec(trM[1])) !== null) {
        const cattr = cm[2] ?? '';
        const spans = [];
        const rs = /\browspan\s*=\s*["']([^"']+)["']/i.exec(cattr)?.[1];
        const cs = /\bcolspan\s*=\s*["']([^"']+)["']/i.exec(cattr)?.[1];
        if (rs && rs !== '1') spans.push(`rowspan=${rs}`);
        if (cs && cs !== '1') spans.push(`colspan=${cs}`);
        cells.push(plainText(cm[3]) + (spans.length ? ` [${spans.join(' ')}]` : ''));
      }
      if (cells.length) lines.push(cells.join(' | '));
    }
    if (lines.length) {
      tables++;
      tableBlocks.push([blocks.length, label, idAttr || null]);
    }
    const parts = [capText, ...lines, footM ? plainText(footM[1]) : ''].filter(Boolean);
    const tableTitle = capText ? `${label}. ${capText}`.slice(0, 180) : label;
    pushBlock('### ' + label + '\n' + parts.join('\n'), { id: idAttr || currentSec().id, title: tableTitle });
  };
  const emitFig = figInner => {
    const capM = findFirstTag(figInner, 'caption');
    const capText = capM ? plainText(capM[1]) : '';
    if (capText) {
      const labelM = findFirstTag(figInner, 'label');
      const label = labelM ? plainText(labelM[1]) : '';
      pushBlock((label ? `${label} ` : '') + capText);
    }
  };

  while (true) {
    tokenRe.lastIndex = cursor;
    const m = tokenRe.exec(cleanBody);
    if (!m) break;
    const isClose = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] ?? '';
    const isSelfClose = m[4] === '/' || m[0].endsWith('/>');
    if (tag === 'sec') {
      cursor = tokenRe.lastIndex;
      if (isSelfClose) continue;
      if (isClose) {
        secStack.pop();
      } else {
        const idAttr = /\bid\s*=\s*["']([\w.:-]+)["']/i.exec(attrs)?.[1];
        const secType = /\bsec-type\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
        secSeq += 1;
        secStack.push({
          id: idAttr || (secType ? secType.replace(/[^A-Za-z0-9._-]+/g, '_') : `sec_${secSeq}`),
          title: secType ? secType.replace(/[-_]+/g, ' ') : null,
        });
      }
      continue;
    }
    if (isClose || isSelfClose) {
      cursor = tokenRe.lastIndex;
      continue;
    }
    const closed = findClose(cleanBody, tokenRe.lastIndex, tag);
    if (!closed) {
      cursor = tokenRe.lastIndex;
      continue;
    }
    const inner = cleanBody.slice(tokenRe.lastIndex, closed.contentEnd);
    cursor = closed.afterClose;
    if (tag === 'p') {
      if (/<(?:[a-z0-9_-]+:)?(?:table-wrap|fig)\b/i.test(inner)) {
        const nestedFloats = [];
        const stripped = inner.replace(
          /<(?:[a-z0-9_-]+:)?(table-wrap|fig)(?:\s+([^>]*))?>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?\1>/gi,
          (_full, fTag, fAttrs = '', fInner = '') => {
            nestedFloats.push({ tag: fTag.toLowerCase(), attrs: fAttrs, inner: fInner });
            return ' ';
          },
        );
        const val = plainText(stripped);
        if (val) {
          pushBlock(val);
          paragraphs++;
        }
        for (const nf of nestedFloats) {
          if (nf.tag === 'table-wrap') emitTableWrap(nf.attrs, nf.inner);
          else emitFig(nf.inner);
        }
      } else {
        const val = plainText(inner);
        if (val) {
          pushBlock(val);
          paragraphs++;
        }
      }
    } else if (tag === 'title') {
      const val = plainText(inner);
      if (val) {
        const active = secStack.at(-1);
        if (active && (!active.title || active.title === active.id)) {
          active.title = val.length <= 180 ? val : val.slice(0, 180).replace(/\s+\S*$/u, '') + '…';
        }
        pushBlock('## ' + val);
      }
    } else if (tag === 'table-wrap') {
      emitTableWrap(attrs, inner);
    } else if (tag === 'fig') {
      emitFig(inner);
    }
  }
  if (!paragraphs && !tables) return null;
  const offsets = [];
  let pos = 0;
  for (const block of blocks) {
    offsets.push(pos);
    pos += block.length + 2;
  }
  const sections = [];
  for (let i = 0; i < blocks.length; i++) {
    const start = offsets[i];
    const end = start + blocks[i].length;
    const sec = blockSections[i];
    const prev = sections.at(-1);
    if (prev && prev.id === sec.id && prev.title === sec.title) {
      prev.end = end;
    } else {
      sections.push({ id: sec.id, ...(sec.title ? { title: sec.title } : {}), start, end });
    }
  }
  return {
    ids: Object.fromEntries(Object.entries(ids).map(([k, vals]) => [k, [...new Set(vals)].sort()])),
    title,
    text: blocks.join('\n\n'),
    paragraphs,
    tables,
    sections,
    table_locations: tableBlocks.map(([index, label, id]) => ({
      label,
      ...(id ? { id } : {}),
      start: offsets[index],
      end: offsets[index] + blocks[index].length,
    })),
  };
}

export async function fetchOpenArticle(record, { signal, project = projectJatsXmlNode, request = fetch, maxBytes = 4 * 1024 * 1024, contactEmail = '', endpointTimeoutMs = 3500 } = {}) {
  if (!/^PMC[1-9]\d{0,9}$/.test(record.pmcid ?? '')) return { status: 'open_fulltext_not_listed' };
  const tryJatsEndpoint = async (requestUrl, diagUrl) => {
    const attemptSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(endpointTimeoutMs)])
      : AbortSignal.timeout(endpointTimeoutMs);
    try {
      const response = await request(requestUrl, { signal: attemptSignal, redirect: 'error', headers: { accept: 'application/xml, text/xml' } });
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        return { ok: false, status: 'open_fulltext_http_' + response.status, url: diagUrl };
      }
      const raw = await readPublicBytes(response, maxBytes);
      if (!raw) return { ok: false, status: 'open_fulltext_response_too_large', url: diagUrl };
      const article = await project(raw);
      if (!article) return { ok: false, status: 'open_fulltext_invalid_article', url: diagUrl };
      const expected = { pmcid: record.pmcid, pmid: record.pmid, doi: record.doi };
      const mismatched = Object.keys(expected).some(kind => {
        const values = article.ids[kind] ?? [];
        return values.length > 1 || (expected[kind] && values.length && values[0].toLowerCase() !== expected[kind].toLowerCase());
      });
      // Some deposits omit the PMCID in XML front matter but include their DOI or PMID.
      const matched = Object.keys(expected).some(kind => expected[kind] &&
        article.ids[kind]?.[0]?.toLowerCase() === expected[kind].toLowerCase());
      if (mismatched || !matched) return { ok: false, status: 'open_fulltext_identifier_mismatch', url: diagUrl, returned_ids: article.ids };
      return {
        ok: true,
        payload: {
          status: 'retrieved', url: diagUrl, source_sha256: digest(raw), source_bytes: raw.length,
          projection: 'jats_article_body_v1', ...article, text_sha256: digest(article.text),
        },
      };
    } catch {
      return { ok: false, status: attemptSignal.aborted ? 'open_fulltext_timeout' : 'open_fulltext_request_failed', url: diagUrl };
    }
  };

  // Prefer NCBI E-utilities efetch db=pmc JATS XML first, falling back to Europe PMC fullTextXML
  // with independent per-endpoint timeouts so one slow origin never starves the other.
  const politeEmail = String(contactEmail || process.env.BEAR_POLITE_CONTACT || process.env.BEAR_CONTACT_EMAIL || '').trim();
  const pmcNum = record.pmcid.replace(/^PMC/i, '');
  const ncbiUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=${encodeURIComponent(pmcNum)}&retmode=xml${politeEmail ? `&email=${encodeURIComponent(politeEmail)}` : ''}`;
  const ncbiDiagUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=${encodeURIComponent(pmcNum)}&retmode=xml`;
  const epmcUrl = `${europePmc}/${record.pmcid}/fullTextXML`;

  const attempts = record.open_access === false
    ? [[ncbiUrl, ncbiDiagUrl]]
    : [[ncbiUrl, ncbiDiagUrl], [epmcUrl, epmcUrl]];

  let lastFailure = { status: 'open_fulltext_not_listed', url: ncbiDiagUrl };
  for (const [reqUrl, diagUrl] of attempts) {
    if (signal?.aborted) break;
    const outcome = await tryJatsEndpoint(reqUrl, diagUrl);
    if (outcome.ok) return outcome.payload;
    lastFailure = { status: outcome.status, url: outcome.url, ...(outcome.returned_ids ? { returned_ids: outcome.returned_ids } : {}) };
  }
  return lastFailure;
}
