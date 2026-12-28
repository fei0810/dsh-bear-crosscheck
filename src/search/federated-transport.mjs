import { AsyncLocalStorage } from 'node:async_hooks';
import { normalizeDoi as normalizeCanonicalDoi } from './corpus-query.mjs';
import { getBohrCircuitState, resetBohrState } from './bohr-search.mjs';
import { getExaSearchStats, resetExaCircuit } from './exa-search.mjs';
import { getParallelPaidCircuitState, isNoiseOrBlockedDomain, isSafePublicUrl, resetParallelMcpCircuit } from './parallel-mcp.mjs';
import { markPooledKeyCooldown, pickPooledApiKey, readPublicBytes, withOutboundHttpPermit } from './public-literature.mjs';

export const POLITE_USER_AGENT = 'bear-harness/1.0';
export const PREPRINT_SOURCES = { bioRxiv: 'S4306402567', medRxiv: 'S3005729997' };
export function preprintFields(server) {
  return { is_preprint: true, ...(Object.hasOwn(PREPRINT_SOURCES, server) ? { preprint_server: server } : {}) };
}
export const politeContactEmail = (explicit = '') => String(explicit || process.env.BEAR_POLITE_CONTACT || process.env.BEAR_CONTACT_EMAIL || '').trim();

export const SUPPORTED_SEARCH_MODES = [
  'auto',
  'biomed',
  'materials_chem',
  'cs_physics',
  'econ_policy',
  'clinical_trial',
  'chemical',
  'patents_standards',
  'web_discovery',
  'methodology',
];

// Only endpoints that passed live probe verification in search-probe/API_CAPABILITY_MATRIX.json.
// DOAJ is intentionally excluded due to live HTTP 502 Bad Gateway origin failures.
export const VERIFIED_PROVIDERS = [
  'bohr_paid',
  'exa_paid',
  'parallel_paid',
  'openalex',
  's2',
  'crossref',
  'ncbi_eutils',
  'europe_pmc',
  'arxiv',
  'unpaywall',
  'clinicaltrials_v2',
];

export function sanitizeDiagnosticUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  let text = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(?:email|mailto|api_key|apikey|access_key|token)$/i.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.username = '';
    parsed.password = '';
    text = parsed.href;
  } catch {
    text = text.replace(/([?&])(?:email|mailto|api_key|apikey)=[^&#\s]*/gi, '$1');
    text = text.replace(/[?&]+$/, '').replace(/\?&/, '?');
  }
  return text.replace(/([?&](?:email|mailto|api_key|apikey|access_key|token)=)[^&#\s]*/gi, '$1[redacted]');
}

function sanitizeOutputPayload(value) {
  const raw = JSON.stringify(value);
  if (!raw || !/[?&](?:email|mailto|api_key|apikey|access_key|token)=/i.test(raw)) {
    return value;
  }
  const scrubbed = raw.replace(/([?&](?:email|mailto|api_key|apikey|access_key|token)=)[^"&#\s]+/gi, '$1[redacted]');
  return JSON.parse(scrubbed);
}

const MAX_FEDERATED_JSON_BYTES = 38000;
const jsonEscapedBytes = val => Buffer.byteLength(JSON.stringify(val), 'utf8');
const sliceSafeCodePoints = (str, maxLen) => {
  if (typeof str !== 'string' || str.length <= maxLen) return String(str ?? '');
  let end = Math.max(0, maxLen);
  if (end > 0 && str.charCodeAt(end - 1) >= 0xd800 && str.charCodeAt(end - 1) <= 0xdbff) end--;
  return str.slice(0, end);
};

function enforcePayloadCharBudget(payload) {
  let clean = sanitizeOutputPayload(payload);
  if (jsonEscapedBytes(clean) <= MAX_FEDERATED_JSON_BYTES) return clean;

  // Step 1: Trim each hit's summary and cap fulltext_urls to 3
  clean = {
    ...clean,
    results: (clean.results ?? []).map(h => ({
      ...h,
      summary: typeof h.summary === 'string' ? sliceSafeCodePoints(h.summary, 1100) : '',
      fulltext_urls: Array.isArray(h.fulltext_urls) ? h.fulltext_urls.slice(0, 3) : [],
    })),
  };
  if (jsonEscapedBytes(clean) <= MAX_FEDERATED_JSON_BYTES) return clean;

  // Step 2: Reduce result count until serialized UTF-8 byte budget is satisfied
  const trimmedResults = [...clean.results];
  while (trimmedResults.length > 1 && jsonEscapedBytes({ ...clean, results: trimmedResults }) > MAX_FEDERATED_JSON_BYTES) {
    trimmedResults.pop();
  }
  let bounded = {
    ...clean,
    total_hits: trimmedResults.length,
    citable_hits: trimmedResults.filter(h => h.citable).length,
    results: trimmedResults,
    truncated_for_embed_cap: true,
  };
  // Step 3: Trim long fields at UTF-16-safe boundaries while preserving DOI/identifiers/OA URLs intact
  if (jsonEscapedBytes(bounded) > MAX_FEDERATED_JSON_BYTES) {
    bounded = {
      ...bounded,
      query: sliceSafeCodePoints(String(bounded.query ?? ''), 400),
      provider_diagnostics: Array.isArray(bounded.provider_diagnostics) ? bounded.provider_diagnostics.slice(0, 6) : [],
      results: bounded.results.map(h => ({
        ...h,
        title: sliceSafeCodePoints(String(h.title ?? ''), 400),
        venue: typeof h.venue === 'string' ? sliceSafeCodePoints(h.venue, 160) : null,
        canonical_url: String(h.canonical_url ?? '').slice(0, 600),
        authors: Array.isArray(h.authors) ? h.authors.slice(0, 8).map(a => sliceSafeCodePoints(String(a), 80)) : [],
        summary: sliceSafeCodePoints(String(h.summary ?? ''), 900),
        fulltext_urls: Array.isArray(h.fulltext_urls)
          ? h.fulltext_urls.slice(0, 2).map(u => ({ ...u, url: String(u?.url ?? '').slice(0, 600) }))
          : [],
        structured_fields: {},
      })),
    };
  }
  while (bounded.results.length > 1 && jsonEscapedBytes(bounded) > MAX_FEDERATED_JSON_BYTES) {
    bounded.results.pop();
    bounded.total_hits = bounded.results.length;
    bounded.citable_hits = bounded.results.filter(h => h.citable).length;
  }
  if (jsonEscapedBytes(bounded) > MAX_FEDERATED_JSON_BYTES && bounded.results.length === 1) {
    bounded.results[0] = { ...bounded.results[0], summary: sliceSafeCodePoints(String(bounded.results[0].summary ?? ''), 300) };
  }
  if (jsonEscapedBytes(bounded) > MAX_FEDERATED_JSON_BYTES) {
    bounded = {
      ...bounded,
      total_hits: 0,
      citable_hits: 0,
      results: [],
      provider_diagnostics: [],
      truncated: true,
    };
  }
  return bounded;
}

function isWikipediaOrBlockedSource(urlStr) {
  return isNoiseOrBlockedDomain(urlStr);
}

const SYNTHETIC_DOI_RE = /^10\.0\d{3}\//;
const SYNTHETIC_DOI_URL_RE = /^https?:\/\/(?:dx\.)?doi\.org\/10\.0\d{3}\//i;

export function isSyntheticDoi(value) {
  if (!value) return false;
  const cleaned = String(value)
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '');
  return SYNTHETIC_DOI_RE.test(cleaned);
}

function normalizeDoi(value) {
  if (!value) return null;
  const normalized = normalizeCanonicalDoi(String(value));
  if (!normalized || SYNTHETIC_DOI_RE.test(normalized)) return null;
  return normalized;
}

function normalizePmid(value) {
  if (!value) return null;
  const s = String(value)
    .trim()
    .replace(/^https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/([1-9]\d{0,8})\/?$/i, '$1')
    .replace(/^PMID\s*:\s*/i, '');
  return /^[1-9]\d{0,8}$/.test(s) ? s : null;
}

function normalizePmcid(value) {
  if (!value) return null;
  const s = String(value)
    .trim()
    .replace(/^https?:\/\/(?:www\.)?(?:pmc\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov\/pmc|europepmc\.org)\/articles\/(PMC[1-9]\d{0,9})\/?$/i, '$1')
    .replace(/^PMCID\s*:\s*/i, '')
    .toUpperCase();
  if (/^[1-9]\d{0,9}$/.test(s)) return null;
  return /^PMC[1-9]\d{0,9}$/.test(s) ? s : null;
}

function normalizeArxiv(value) {
  if (!value) return null;
  const s = String(value)
    .trim()
    .replace(/^https?:\/\/(?:export\.)?arxiv\.org\/(?:abs|pdf|html)\//i, '')
    .replace(/^https?:\/\/ar5iv(?:\.labs\.arxiv)?\.org\/html\//i, '')
    .replace(/^arxiv:\s*/i, '')
    .replace(/\.pdf$/i, '')
    .replace(/\/$/, '');
  const m = /^(\d{4}\.\d{4,5}|[a-z][a-z.-]+\/\d{7})(?:v\d+)?$/i.exec(s);
  return m ? m[1].toLowerCase() : null;
}

function normalizeNct(value) {
  if (!value) return null;
  const m = /\b(NCT\d{8})\b/i.exec(String(value).trim());
  return m ? m[1].toUpperCase() : null;
}

function normalizeComparableUrl(value) {
  if (!isSafePublicUrl(value)) return null;
  try {
    const u = new URL(value.trim());
    u.hash = '';
    const cleaned = sanitizeDiagnosticUrl(u.href);
    return cleaned.replace(/\/$/, '');
  } catch {
    return null;
  }
}

function stripXmlTags(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_m, d) => { const c = Number(d); return Number.isFinite(c) && c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ' '; })
    .replace(/&#x([0-9a-fA-F]+);/gi, (_m, h) => { const c = parseInt(h, 16); return Number.isFinite(c) && c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ' '; })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseYear(value) {
  if (Number.isInteger(value) && value >= 1700 && value <= 2100) return value;
  const m = /\b((?:18|19|20)\d{2})\b/.exec(String(value ?? ''));
  if (!m) return null;
  const y = Number(m[1]);
  return y >= 1700 && y <= 2100 ? y : null;
}

// Per-provider Token Bucket + 2-tier 429 Circuit Breaker
const BUCKET_CONFIGS = {
  bohr_paid: { capacity: 4, refillPerSec: 2.0, defaultCooldownMs: 15000 },
  exa_paid: { capacity: 8, refillPerSec: 5.0, defaultCooldownMs: 25000 },
  parallel_paid: { capacity: 4, refillPerSec: 3.0, defaultCooldownMs: 12000 },
  ncbi_eutils: { capacity: 3, refillPerSec: 2.8, defaultCooldownMs: 35000 },
  arxiv: { capacity: 3, refillPerSec: 1.0, defaultCooldownMs: 35000 },
  crossref: { capacity: 8, refillPerSec: 5.0, defaultCooldownMs: 35000 },
  openalex: { capacity: 8, refillPerSec: 6.0, defaultCooldownMs: 25000 },
  openalex_lookup: { capacity: 10, refillPerSec: 8.0, defaultCooldownMs: 20000 },
  s2: { capacity: 2, refillPerSec: 0.9, defaultCooldownMs: 45000 },
  europe_pmc: { capacity: 4, refillPerSec: 2.0, defaultCooldownMs: 45000 },
  unpaywall: { capacity: 8, refillPerSec: 5.0, defaultCooldownMs: 35000 },
  default: { capacity: 6, refillPerSec: 3.5, defaultCooldownMs: 35000 },
};

const providerStates = new Map();
const searchQueryCache = new Map();
const requestCacheIds = new WeakMap();
let nextRequestCacheId = 1;
function requestCacheTag(req) {
  if (!req || req === fetch) return 0;
  let id = requestCacheIds.get(req);
  if (!id) { id = nextRequestCacheId++; requestCacheIds.set(req, id); }
  return id;
}
const searchTimingStorage = new AsyncLocalStorage();
const exaPriorityKeyStates = {
  disabled: new Set(),
  cooldownUntil: new Map(),
};
let initialJitterDone = false;
export function shouldApplyInitialJitter() {
  if (initialJitterDone) return false;
  initialJitterDone = true;
  return true;
}

function parseOrderedKeyPool(rawKey) {
  return String(rawKey ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function pickPriorityExaKey(pool, now = Date.now()) {
  if (!Array.isArray(pool) || !pool.length) {
    return { key: null, index: -1, allDisabled: false, minWaitMs: 0 };
  }
  let disabledCount = 0;
  let minWaitMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pool.length; i++) {
    const key = pool[i];
    if (exaPriorityKeyStates.disabled.has(key)) {
      disabledCount += 1;
      continue;
    }
    const until = exaPriorityKeyStates.cooldownUntil.get(key) ?? 0;
    if (until > now) {
      minWaitMs = Math.min(minWaitMs, until - now);
      continue;
    }
    return { key, index: i, allDisabled: false, minWaitMs: 0 };
  }
  return {
    key: null,
    index: -1,
    allDisabled: disabledCount >= pool.length,
    minWaitMs: Number.isFinite(minWaitMs) ? minWaitMs : 0,
  };
}

function getProviderState(provider) {
  let state = providerStates.get(provider);
  if (!state) {
    const cfg = BUCKET_CONFIGS[provider] ?? BUCKET_CONFIGS.default;
    state = {
      provider,
      capacity: cfg.capacity,
      refillPerSec: cfg.refillPerSec,
      defaultCooldownMs: cfg.defaultCooldownMs,
      tokens: cfg.capacity,
      lastRefillMs: Date.now(),
      quotaOpen: false,
      quotaReason: null,
      quotaOpenUntil: 0,
      cooldownUntil: 0,
      consecutive402: 0,
      consecutive429: 0,
      consecutiveTimeouts: 0,
      consecutiveErrors: 0,
    };
    providerStates.set(provider, state);
  }
  return state;
}

function refillTokens(state, now = Date.now()) {
  const elapsedSec = Math.max(0, (now - state.lastRefillMs) / 1000);
  if (elapsedSec > 0) {
    state.tokens = Math.min(state.capacity, state.tokens + elapsedSec * state.refillPerSec);
    state.lastRefillMs = now;
  }
}

function acquireProviderSlot(provider, { maxWaitMs = provider === 'crossref' ? 600 : 35 } = {}) {
  const now = Date.now();
  const state = getProviderState(provider);
  if (state.quotaOpen) {
    if (state.quotaOpenUntil > 0 && now >= state.quotaOpenUntil) {
      state.quotaOpen = false;
      state.quotaReason = null;
      state.quotaOpenUntil = 0;
    } else {
      return { allowed: false, status: 'circuit_quota_open', reason: state.quotaReason, waitMs: 0 };
    }
  }
  if (now < state.cooldownUntil) {
    return {
      allowed: false,
      status: 'circuit_transient_cooldown',
      retry_after_ms: state.cooldownUntil - now,
      waitMs: 0,
    };
  }
  refillTokens(state, now);
  if (state.tokens >= 1) {
    state.tokens -= 1;
    return { allowed: true, status: 'ok', waitMs: 0 };
  }
  const neededSec = (1 - state.tokens) / state.refillPerSec;
  const waitMs = Math.ceil(neededSec * 1000);
  if (waitMs <= maxWaitMs) {
    state.tokens = 0;
    state.lastRefillMs = now + waitMs;
    return { allowed: true, status: 'ok', waitMs };
  }
  return { allowed: false, status: 'token_bucket_busy', retry_after_ms: waitMs, waitMs: 0 };
}

function parseRetryAfterHeaderMs(headers, fallbackMs = 35000) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return fallbackMs;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(120000, Math.max(1000, Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(120000, Math.max(1000, dateMs - Date.now()));
  }
  return fallbackMs;
}

function recordProviderHttpOutcome(provider, response, bodyPreview = '') {
  const state = getProviderState(provider);
  if (response.ok) {
    state.consecutive402 = 0;
    state.consecutive429 = 0;
    state.consecutiveTimeouts = 0;
    state.consecutiveErrors = 0;
    const rem = response.headers?.get?.('x-ratelimit-remaining');
    if (rem === '0') {
      state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + state.defaultCooldownMs);
    }
    return { status: 'ok' };
  }

  const httpStatus = response.status;
  const quotaHeaderExhausted =
    response.headers?.get?.('x-ratelimit-remaining-usd') === '0' &&
    httpStatus === 429;
  const quotaBodyMatch = /(?:quota\s+exceeded|daily\s+limit|monthly\s+limit|insufficient_quota|billing|payment\s+required|account\s+required)/i.test(bodyPreview);

  const KEYLESS_PUBLIC_PROVIDERS = new Set(['openalex', 'openalex_lookup', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv']);
  const quotaTtlMs = KEYLESS_PUBLIC_PROVIDERS.has(provider) ? 45000 : 180000;

  if (httpStatus === 402 && (provider === 'parallel_paid' || provider === 'exa_paid')) {
    state.consecutive402 = (state.consecutive402 || 0) + 1;
    if (state.consecutive402 < 3) {
      const cdMs = process.env.BEAR_PARALLEL_402_COOLDOWN_MS !== undefined
        ? Math.max(10, Number(process.env.BEAR_PARALLEL_402_COOLDOWN_MS) || 12000)
        : 12000;
      state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + cdMs);
      return { status: 'circuit_transient_cooldown', tier: 'transient', retry_after_ms: cdMs };
    }
    state.quotaOpen = true;
    state.quotaReason = 'http_402_3strikes';
    state.quotaOpenUntil = Date.now() + quotaTtlMs;
    return { status: 'circuit_quota_open', tier: 'quota', reason: state.quotaReason };
  }

  if (httpStatus === 401 || httpStatus === 402 || httpStatus === 403 || quotaHeaderExhausted || (httpStatus === 429 && quotaBodyMatch)) {
    state.quotaOpen = true;
    state.quotaReason = quotaBodyMatch ? 'quota_exhausted_body' : quotaHeaderExhausted ? 'quota_exhausted_header' : `http_${httpStatus}`;
    state.quotaOpenUntil = Date.now() + quotaTtlMs;
    return { status: 'circuit_quota_open', tier: 'quota', reason: state.quotaReason };
  }

  if (httpStatus === 429) {
    state.consecutive429 += 1;
    const baseCooldownMs = parseRetryAfterHeaderMs(response.headers, state.defaultCooldownMs);
    const cooldownMs = Math.min(120000, baseCooldownMs * Math.min(3, state.consecutive429));
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + cooldownMs);
    return { status: 'circuit_transient_cooldown', tier: 'transient', retry_after_ms: cooldownMs };
  }

  if (httpStatus >= 500) {
    state.consecutiveErrors += 1;
    const cooldownMs = (state.consecutiveErrors >= 3 || (provider === 'europe_pmc' && state.consecutiveErrors >= 2))
      ? 180000
      : (provider === 'europe_pmc' ? 60000 : 15000);
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + cooldownMs);
    return { status: `http_${httpStatus}`, retry_after_ms: cooldownMs };
  }

  return { status: `http_${httpStatus}` };
}

function recordProviderTimeout(provider) {
  const state = getProviderState(provider);
  state.consecutiveTimeouts += 1;
  state.consecutiveErrors += 1;
  if (state.consecutiveErrors >= 3 || (provider === 'europe_pmc' && state.consecutiveErrors >= 2)) {
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + 180000);
  } else if (provider === 'europe_pmc') {
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + 60000);
  } else if (state.consecutiveTimeouts >= 2) {
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + 45000);
  }
}

function recordProviderNetworkError(provider) {
  const state = getProviderState(provider);
  state.consecutiveErrors += 1;
  if (state.consecutiveErrors >= 3 || (provider === 'europe_pmc' && state.consecutiveErrors >= 2)) {
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + 180000);
  } else if (provider === 'europe_pmc') {
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + 60000);
  }
}

export function resetFederatedSearchState() {
  providerStates.clear();
  searchQueryCache.clear();
  exaPriorityKeyStates.disabled.clear();
  exaPriorityKeyStates.cooldownUntil.clear();
  initialJitterDone = false;
  resetExaCircuit();
  resetParallelMcpCircuit();
  resetBohrState();
}

export function getFederatedCircuitSnapshot() {
  const out = {};
  for (const [name, st] of providerStates.entries()) {
    out[name] = {
      quotaOpen: st.quotaOpen,
      quotaReason: st.quotaReason,
      inCooldown: Date.now() < st.cooldownUntil,
      cooldownRemainingMs: Math.max(0, st.cooldownUntil - Date.now()),
      consecutive429: st.consecutive429,
      tokens: Number(st.tokens.toFixed(2)),
    };
  }
  out.bohr_paid_internal = getBohrCircuitState();
  out.parallel_paid_internal = getParallelPaidCircuitState();
  return out;
}

function mergeWaitIntervalsMs(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return 0;
  const sorted = intervals
    .filter(iv => Number.isFinite(iv?.start) && Number.isFinite(iv?.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0) return 0;
  let total = 0;
  let curStart = sorted[0].start;
  let curEnd = sorted[0].end;
  for (let i = 1; i < sorted.length; i++) {
    const iv = sorted[i];
    if (iv.start <= curEnd) {
      curEnd = Math.max(curEnd, iv.end);
    } else {
      total += curEnd - curStart;
      curStart = iv.start;
      curEnd = iv.end;
    }
  }
  total += curEnd - curStart;
  return Math.max(0, total);
}

async function guardedJsonOrTextFetch(provider, rawUrl, {
  signal,
  earlyExitSignal = null,
  request = fetch,
  timeoutMs = 9000,
  maxBytes = 1536 * 1024,
  maxBucketWaitMs = provider === 'crossref' ? 600 : 35,
  headers = {},
  method = 'GET',
  body,
  redirect = 'error',
  parseJson = true,
  suppressQuotaCircuitOnAuth = false,
} = {}) {
  const safeDiagUrl = sanitizeDiagnosticUrl(rawUrl);
  if (!isSafePublicUrl(rawUrl)) {
    return { ok: false, status: 'blocked_unsafe_url', url: safeDiagUrl };
  }
  if (earlyExitSignal?.aborted && !signal?.aborted) {
    return { ok: false, status: 'early_exit_cancelled', url: safeDiagUrl };
  }

  const slot = acquireProviderSlot(provider, { maxWaitMs: maxBucketWaitMs });
  if (!slot.allowed) {
    return {
      ok: false,
      status: slot.status,
      url: safeDiagUrl,
      ...(slot.retry_after_ms ? { retry_after_ms: slot.retry_after_ms } : {}),
    };
  }
  const activeTiming = searchTimingStorage.getStore();
  if (slot.waitMs > 0) {
    const slotWaitStart = Date.now();
    await new Promise(resolveWait => setTimeout(resolveWait, slot.waitMs));
    const slotWaitEnd = Date.now();
    if (activeTiming) activeTiming.slot_waits.push({ start: slotWaitStart, end: slotWaitEnd });
  }

  let targetHost = null;
  try { targetHost = new URL(rawUrl).hostname; } catch {}
  const permitSignal = earlyExitSignal
    ? (signal ? AbortSignal.any([signal, earlyExitSignal]) : earlyExitSignal)
    : signal;

  let httpResult;
  try {
    httpResult = await withOutboundHttpPermit(async () => {
      const timeoutSig = AbortSignal.timeout(Math.max(400, Math.min(25000, timeoutMs)));
      const callSignal = AbortSignal.any([
        ...(signal ? [signal] : []),
        ...(earlyExitSignal ? [earlyExitSignal] : []),
        timeoutSig,
      ]);
      let response;
      try {
        response = await request(rawUrl, {
          method,
          redirect,
          signal: callSignal,
          headers: {
            'user-agent': POLITE_USER_AGENT,
            accept: parseJson ? 'application/json' : 'application/xml, text/xml, text/plain, */*',
            ...headers,
          },
          ...(body !== undefined ? { body } : {}),
        });
      } catch {
        // Early-exit cancellation from a faster sibling must NEVER trip provider timeout/error circuit breakers.
        if (earlyExitSignal?.aborted && !signal?.aborted && !timeoutSig.aborted) {
          return { ok: false, status: 'early_exit_cancelled', url: safeDiagUrl };
        }
        if (callSignal.aborted || signal?.aborted) recordProviderTimeout(provider);
        else recordProviderNetworkError(provider);
        return {
          ok: false,
          status: callSignal.aborted || signal?.aborted ? `${provider}_timeout` : `${provider}_network_error`,
          url: safeDiagUrl,
        };
      }

      if (!response.ok) {
        let errPreview = '';
        try {
          const errBytes = await readPublicBytes(response, 8192);
          errPreview = errBytes ? errBytes.toString('utf8') : '';
        } catch {
          await response.body?.cancel?.().catch(() => {});
        }
        const isKeyAuthOrQuota = response.status === 401
          || response.status === 402
          || response.status === 403
          || (
            response.status === 429
            && (
              response.headers?.get?.('x-ratelimit-remaining-usd') === '0'
              || /(?:quota\s+exceeded|daily\s+limit|monthly\s+limit|insufficient_quota|billing|payment\s+required|account\s+required)/i.test(errPreview)
            )
          );
        if (suppressQuotaCircuitOnAuth && isKeyAuthOrQuota) {
          return {
            ok: false,
            status: `${provider}_key_quota_or_auth`,
            http_status: response.status,
            key_auth_or_quota: true,
            url: safeDiagUrl,
          };
        }
        const recorded = recordProviderHttpOutcome(provider, response, errPreview);
        return {
          ok: false,
          status: `${provider}_${recorded.status}`,
          http_status: response.status,
          url: safeDiagUrl,
          ...(recorded.retry_after_ms ? { retry_after_ms: recorded.retry_after_ms } : {}),
        };
      }

      recordProviderHttpOutcome(provider, response, '');
      const bytes = await readPublicBytes(response, maxBytes);
      if (!bytes) {
        return { ok: false, status: `${provider}_response_too_large`, url: safeDiagUrl };
      }
      return { ok: true, bytes };
    }, {
      maxConcurrent: 24,
      host: targetHost,
      maxPerHost: 4,
      signal: permitSignal,
      onPermitWait: ({ waitMs, waitStart, waitEnd }) => {
        if (activeTiming && waitMs > 0 && waitEnd > waitStart) {
          activeTiming.permit_waits.push({ start: waitStart, end: waitEnd });
        }
      },
    });
  } catch {
    if (earlyExitSignal?.aborted && !signal?.aborted) {
      return { ok: false, status: 'early_exit_cancelled', url: safeDiagUrl };
    }
    return {
      ok: false,
      status: signal?.aborted ? `${provider}_timeout` : `${provider}_network_error`,
      url: safeDiagUrl,
    };
  }
  if (!httpResult.ok) return httpResult;
  const text = httpResult.bytes.toString('utf8');
  if (!parseJson) {
    return { ok: true, status: 'completed', url: safeDiagUrl, text };
  }
  try {
    return { ok: true, status: 'completed', url: safeDiagUrl, payload: JSON.parse(text) };
  } catch {
    return { ok: false, status: `${provider}_invalid_json`, url: safeDiagUrl };
  }
}

export function safeReasonCode(value, fallback = 'provider_failed') {
  const text = String(value ?? '').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return text || fallback;
}

export function uniqueDegradations(rows) {
  const out = [];
  const seen = new Set();
  for (const row of rows ?? []) {
    if (!row || typeof row !== 'object') continue;
    const key = `${row.capability}\u0000${row.reason_code}\u0000${row.impact}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function isProviderCooledDown(provider) {
  if (provider === 'bohr_paid') {
    const sState = getBohrCircuitState();
    if (sState?.quotaOpen) return true;
  }
  if (provider === 'exa_paid') {
    const eStats = getExaSearchStats();
    if (eStats?.taskBudgetOpen) return true;
  }
  if (provider === 'parallel_paid') {
    const pState = getParallelPaidCircuitState();
    if (pState?.quotaOpen || pState?.inCooldown || pState?.taskBudgetOpen) return true;
  }
  const st = providerStates.get(provider);
  if (!st) return false;
  return Boolean(st.quotaOpen || Date.now() < st.cooldownUntil);
}


export {
  SYNTHETIC_DOI_URL_RE,
  sanitizeOutputPayload,
  exaPriorityKeyStates,
  acquireProviderSlot,
  recordProviderHttpOutcome,
  recordProviderTimeout,
  recordProviderNetworkError,
  enforcePayloadCharBudget,
  isWikipediaOrBlockedSource,
  normalizeDoi,
  normalizePmid,
  normalizePmcid,
  normalizeArxiv,
  normalizeNct,
  normalizeComparableUrl,
  stripXmlTags,
  parseYear,
  searchQueryCache,
  requestCacheTag,
  searchTimingStorage,
  parseOrderedKeyPool,
  pickPriorityExaKey,
  mergeWaitIntervalsMs,
  guardedJsonOrTextFetch,
  isProviderCooledDown,
};
