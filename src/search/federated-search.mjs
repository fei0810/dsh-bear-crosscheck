import { createS2Fetch, searchS2 } from './s2-search.mjs';
import { getBohrCircuitState, resetBohrState, searchBohr } from './bohr-search.mjs';
import { reusablePaper } from './session-papers.mjs';
import { matchesRequestedWork, normalizeDoi as normalizeCanonicalDoi } from './corpus-query.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { literatureDoi, markPooledKeyCooldown, pickPooledApiKey, publicationWindow, readPublicBytes, withOutboundHttpPermit } from './public-literature.mjs';
import { clearExaCircuitOnly, cooldownExaKey, disableExaKey, getExaSearchStats, resetExaCircuit, searchExaRich } from './exa-search.mjs';
import {
  ACADEMIC_DOMAIN_PROFILES,
  NOISE_UGC_DOMAINS,
  academicDomainsForMode,
  discoverParallelWeb,
  extractEmbeddedIdentifiers,
  getParallelMcpCircuitState,
  getParallelPaidCircuitState,
  isNoiseOrBlockedDomain,
  isSafePublicUrl,
  parseParallelMcpMessages,
  resetParallelMcpCircuit,
} from './parallel-mcp.mjs';

export { ACADEMIC_DOMAIN_PROFILES, NOISE_UGC_DOMAINS, academicDomainsForMode, isNoiseOrBlockedDomain };

const __dirname = dirname(fileURLToPath(import.meta.url));
const s2RequestQueues = new WeakMap();
const POLITE_USER_AGENT = 'bear-harness/1.0';
const politeContactEmail = (explicit = '') => String(explicit || process.env.BEAR_POLITE_CONTACT || process.env.BEAR_CONTACT_EMAIL || '').trim();
const DEFAULT_ANCHOR_DB_CONTAINER = '/opt/harness/data/methodology-anchors.sqlite';
const DEFAULT_ANCHOR_DB_LOCAL = resolve(__dirname, '../../data/methodology-anchors.sqlite');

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
  'methodology_anchors',
  'bohr_paid',
  'exa_paid',
  'parallel_paid',
  'openalex',
  's2',
  'crossref',
  'ncbi_eutils',
  'europe_pmc',
  'arxiv',
  'openaire',
  'datacite',
  'hal',
  'unpaywall',
  'clinicaltrials_v2',
  'pubchem',
  'chembl',
  'ietf',
  'worldbank',
  'mediawiki_seed',
  'parallel_mcp',
  'exa_mcp',
  'google_patents',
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
  exa_mcp: { capacity: 4, refillPerSec: 1.5, defaultCooldownMs: 35000 },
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

function acquireProviderSlot(provider, { maxWaitMs = provider === 'crossref' ? 600 : (provider === 'exa_mcp' ? 1500 : 35) } = {}) {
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

  const KEYLESS_PUBLIC_PROVIDERS = new Set(['openalex', 'openalex_lookup', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'openaire', 'datacite', 'hal']);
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
    const rawRetryMs = parseRetryAfterHeaderMs(response.headers, state.defaultCooldownMs);
    const baseCooldownMs = (provider === 'exa_mcp' && state.consecutive429 === 1 && rawRetryMs === state.defaultCooldownMs)
      ? 8000
      : rawRetryMs;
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
  } else if (provider === 'europe_pmc' || provider === 'google_patents') {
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
  } else if (provider === 'europe_pmc' || provider === 'google_patents') {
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
  out.parallel_mcp_internal = getParallelMcpCircuitState();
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
  maxBucketWaitMs = provider === 'crossref' ? 600 : (provider === 'exa_mcp' ? 1500 : 35),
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

export function normalizeCanonicalHit(partial = {}, fallbackIndex = 1) {
  const doi = normalizeDoi(partial.identifiers?.doi ?? partial.doi);
  const pmid = normalizePmid(partial.identifiers?.pmid ?? partial.pmid);
  const pmcid = normalizePmcid(partial.identifiers?.pmcid ?? partial.pmcid);
  const arxiv = normalizeArxiv(partial.identifiers?.arxiv ?? partial.arxiv);
  const nct = normalizeNct(partial.identifiers?.nct ?? partial.nct);

  const kind = [
    'scholarly_work',
    'methodology_anchor',
    'clinical_trial',
    'chemical_compound',
    'standard_or_policy',
    'patent',
    'web_discovery',
  ].includes(partial.kind)
    ? partial.kind
    : 'scholarly_work';

  const summary = typeof partial.summary === 'string'
    ? partial.summary.replace(/\s+/g, ' ').trim().slice(0, 4800)
    : '';

  let acquisitionLevel = partial.acquisition_level;
  if (!Object.hasOwn(ACQUISITION_CLAIM_SCOPE, acquisitionLevel)) {
    if (kind === 'web_discovery') acquisitionLevel = 'discovery_only';
    else if (kind === 'clinical_trial' || kind === 'chemical_compound') acquisitionLevel = 'structured_registry';
    else acquisitionLevel = summary.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata';
  }
  if (kind === 'web_discovery') {
    acquisitionLevel = 'discovery_only';
  }

  let canonicalUrl = '';
  if (acquisitionLevel !== 'discovery_only') {
    if (doi) canonicalUrl = `https://doi.org/${doi}`;
    else if (pmid) canonicalUrl = `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
    else if (arxiv) canonicalUrl = `https://arxiv.org/abs/${arxiv}`;
    else if (nct) canonicalUrl = `https://clinicaltrials.gov/study/${nct}`;
  }
  if (!canonicalUrl && typeof partial.canonical_url === 'string' && isSafePublicUrl(partial.canonical_url)) {
    const sanitized = sanitizeDiagnosticUrl(partial.canonical_url.trim());
    if (!isWikipediaOrBlockedSource(sanitized) && !SYNTHETIC_DOI_URL_RE.test(sanitized)) {
      canonicalUrl = sanitized;
    }
  }
  if (!canonicalUrl && doi) canonicalUrl = `https://doi.org/${doi}`;
  if (!canonicalUrl && pmid) canonicalUrl = `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  if (!canonicalUrl && arxiv) canonicalUrl = `https://arxiv.org/abs/${arxiv}`;
  if (!canonicalUrl && nct) canonicalUrl = `https://clinicaltrials.gov/study/${nct}`;

  const fulltextMap = new Map();
  const pushFulltext = (format, url, source) => {
    if (!url || !isSafePublicUrl(url) || isWikipediaOrBlockedSource(url) || SYNTHETIC_DOI_URL_RE.test(url.trim())) return;
    const clean = sanitizeDiagnosticUrl(url.trim());
    if (!fulltextMap.has(clean)) {
      fulltextMap.set(clean, {
        format: typeof format === 'string' && format.trim() ? format.trim().toLowerCase() : 'landing',
        url: clean,
        source: typeof source === 'string' && source.trim() ? source.trim() : 'unknown',
      });
    }
  };

  for (const ft of Array.isArray(partial.fulltext_urls) ? partial.fulltext_urls : []) {
    if (ft && typeof ft === 'object') pushFulltext(ft.format, ft.url, ft.source);
  }
  if (arxiv) {
    pushFulltext('html', `https://ar5iv.labs.arxiv.org/html/${arxiv}`, 'ar5iv');
    pushFulltext('pdf', `https://arxiv.org/pdf/${arxiv}.pdf`, 'arxiv');
  }
  if (pmcid && partial.open_access === true) {
    pushFulltext('xml', `https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`, 'europe_pmc');
    pushFulltext('html', `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`, 'pmc');
  }

  const authors = [...new Set(
    (Array.isArray(partial.authors) ? partial.authors : [])
      .filter(a => typeof a === 'string' && a.trim())
      .map(a => a.replace(/\s+/g, ' ').trim().slice(0, 180)),
  )].slice(0, 20);

  const title = typeof partial.title === 'string' && partial.title.trim()
    ? stripXmlTags(partial.title).slice(0, 800)
    : '';

  const year = parseYear(partial.year);
  const venue = typeof partial.venue === 'string' && partial.venue.trim()
    ? stripXmlTags(partial.venue).slice(0, 400)
    : null;

  const sourcesMatched = [...new Set(
    (Array.isArray(partial.sources_matched) ? partial.sources_matched : [])
      .filter(s => typeof s === 'string' && s.trim()),
  )];

  const wasMetadataScopeDemoted = acquisitionLevel === 'bibliographic_metadata'
    && partial.evidence_scope === 'metadata_only_do_not_cite_claims';
  const citable = Boolean(
    acquisitionLevel !== 'discovery_only' &&
    (partial.citable !== false || wasMetadataScopeDemoted) &&
    title &&
    canonicalUrl &&
    !isWikipediaOrBlockedSource(canonicalUrl) &&
    !SYNTHETIC_DOI_URL_RE.test(canonicalUrl),
  );

  const idSeed = doi || pmid || arxiv || nct || canonicalUrl || `${title}|${fallbackIndex}`;
  const hitId = typeof partial.hit_id === 'string' && partial.hit_id.trim()
    ? partial.hit_id.trim()
    : 'hit_' + createHash('sha256').update(idSeed).digest('hex').slice(0, 12);

  const evidenceScope = !citable
    ? 'discovery_only_do_not_cite'
    : acquisitionLevel === 'bibliographic_abstract'
      ? 'abstract_only'
      : acquisitionLevel === 'structured_registry'
        ? 'structured_registry_only'
        : acquisitionLevel === 'bibliographic_metadata'
          ? 'metadata_only_do_not_cite_claims'
          : 'discovery_only_do_not_cite';

  const fulltextList = [...fulltextMap.values()];
  const pickOaFetchUrl = () => {
    const htmlPref = fulltextList.find(u => /^(?:https?:\/\/)/i.test(u.url) && u.format === 'html' && !/\.pdf(?:$|[?#])/i.test(u.url));
    if (htmlPref) return htmlPref.url;
    const domainPref = fulltextList.find(u => /(?:pmc\.ncbi\.nlm\.nih\.gov|europepmc\.org\/articles|ar5iv\.labs\.arxiv\.org|arxiv\.org\/html|mdpi\.com|frontiersin\.org|biomedcentral\.com|plos\.org|elifesciences\.org|rfc-editor\.org)/i.test(u.url) && !/\.pdf(?:$|[?#])/i.test(u.url));
    if (domainPref) return domainPref.url;
    const anyNonPdf = fulltextList.find(u => !/\.pdf(?:$|[?#])/i.test(u.url));
    return anyNonPdf?.url ?? fulltextList[0]?.url ?? null;
  };
  const oaFetchUrl = pickOaFetchUrl();

  return normalizeHitClaimScope({
    hit_id: hitId,
    kind,
    acquisition_level: acquisitionLevel,
    evidence_scope: evidenceScope,
    citable,
    title,
    authors,
    year,
    venue,
    identifiers: { doi, pmid, pmcid, arxiv, nct },
    canonical_url: canonicalUrl,
    ...(oaFetchUrl ? { oa_fetch_url: oaFetchUrl } : {}),
    fulltext_urls: fulltextList,
    summary,
    structured_fields: partial.structured_fields && typeof partial.structured_fields === 'object' && !Array.isArray(partial.structured_fields)
      ? partial.structured_fields
      : {},
    sources_matched: sourcesMatched,
    ...((partial.retracted === true || partial.structured_fields?.is_retracted === true) ? { retracted: true } : {}),
    ...(Number.isFinite(partial.upstream_relevance_score) ? { upstream_relevance_score: partial.upstream_relevance_score } : {}),
  });
}

const KIND_PRIORITY = {
  clinical_trial: 5,
  chemical_compound: 5,
  patent: 4,
  standard_or_policy: 4,
  scholarly_work: 3,
  methodology_anchor: 2,
  web_discovery: 1,
};

const LEVEL_PRIORITY = {
  bibliographic_abstract: 4,
  structured_registry: 3,
  bibliographic_metadata: 2,
  discovery_only: 1,
};

function identityKeysForHit(hit) {
  const keys = [];
  const { doi, pmid, pmcid, arxiv, nct } = hit.identifiers ?? {};
  if (doi) keys.push(`doi:${doi}`);
  if (pmid) keys.push(`pmid:${pmid}`);
  if (pmcid) keys.push(`pmcid:${pmcid}`);
  if (arxiv) keys.push(`arxiv:${arxiv}`);
  if (nct) keys.push(`nct:${nct}`);
  const normUrl = normalizeComparableUrl(hit.canonical_url);
  if (normUrl) keys.push(`url:${normUrl.toLowerCase()}`);
  return keys;
}

export function mergeCanonicalHits(rawHits = []) {
  const normalized = rawHits
    .map((h, idx) => normalizeCanonicalHit(h, idx + 1))
    .filter(h => h.title && h.canonical_url && !isWikipediaOrBlockedSource(h.canonical_url));

  if (normalized.length <= 1) return normalized;

  const parent = normalized.map((_, i) => i);
  const find = i => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const keyOwner = new Map();
  for (let i = 0; i < normalized.length; i++) {
    for (const key of identityKeysForHit(normalized[i])) {
      if (keyOwner.has(key)) union(keyOwner.get(key), i);
      else keyOwner.set(key, i);
    }
  }

  const groups = new Map();
  for (let i = 0; i < normalized.length; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(normalized[i]);
  }

  const mergedOut = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      mergedOut.push(group[0]);
      continue;
    }

    const verifiedMembers = group.filter(h => h.acquisition_level !== 'discovery_only');
    const pool = verifiedMembers.length > 0 ? verifiedMembers : group;

    const bestKindHit = [...pool].sort((a, b) => (KIND_PRIORITY[b.kind] ?? 0) - (KIND_PRIORITY[a.kind] ?? 0))[0];
    const bestLevelHit = [...pool].sort((a, b) => (LEVEL_PRIORITY[b.acquisition_level] ?? 0) - (LEVEL_PRIORITY[a.acquisition_level] ?? 0))[0];

    const crossrefHit = verifiedMembers.find(h => h.sources_matched.includes('crossref'));
    const anchorHit = verifiedMembers.find(h => h.sources_matched.includes('methodology_anchors'));

    // Authors: prefer Crossref exact author list, then anchor/PubMed/OpenAlex with most authors
    const authors = (crossrefHit?.authors?.length ? crossrefHit.authors : null)
      ?? [...pool].sort((a, b) => b.authors.length - a.authors.length)[0]?.authors
      ?? [];

    // Venue & Year: prefer Crossref exact journal metadata, then anchor/verified
    const venue = crossrefHit?.venue
      ?? anchorHit?.venue
      ?? pool.find(h => h.venue)?.venue
      ?? null;
    const year = crossrefHit?.year
      ?? anchorHit?.year
      ?? pool.find(h => h.year)?.year
      ?? null;

    // Title: prefer verified scholarly title over truncated web title
    const title = crossrefHit?.title
      || anchorHit?.title
      || pool.find(h => h.title)?.title
      || group[0].title;

    // Summary: strictly take verified abstract/summary when verifiedMembers exist; never promote a web_discovery snippet into bibliographic_abstract!
    const bestVerifiedSummary = [...verifiedMembers]
      .map(h => h.summary)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)[0] ?? '';
    const summary = verifiedMembers.length > 0
      ? bestVerifiedSummary
      : [...group].map(h => h.summary).filter(Boolean).sort((a, b) => b.length - a.length)[0] ?? '';

    const identifiers = {
      doi: pool.find(h => h.identifiers.doi)?.identifiers.doi ?? group.find(h => h.identifiers.doi)?.identifiers.doi ?? null,
      pmid: pool.find(h => h.identifiers.pmid)?.identifiers.pmid ?? group.find(h => h.identifiers.pmid)?.identifiers.pmid ?? null,
      pmcid: pool.find(h => h.identifiers.pmcid)?.identifiers.pmcid ?? group.find(h => h.identifiers.pmcid)?.identifiers.pmcid ?? null,
      arxiv: pool.find(h => h.identifiers.arxiv)?.identifiers.arxiv ?? group.find(h => h.identifiers.arxiv)?.identifiers.arxiv ?? null,
      nct: pool.find(h => h.identifiers.nct)?.identifiers.nct ?? group.find(h => h.identifiers.nct)?.identifiers.nct ?? null,
    };

    const fulltextUrls = [
      ...group.flatMap(h => h.fulltext_urls),
      ...(verifiedMembers.length > 0
        ? group
            .map(h => h.canonical_url)
            .filter(u => u && !/^https?:\/\/(?:dx\.)?doi\.org\//i.test(u) && !isWikipediaOrBlockedSource(u))
            .map(url => ({ format: 'landing', url, source: 'publisher' }))
        : []),
    ];
    const sourcesMatched = [...new Set(group.flatMap(h => h.sources_matched))];
    const structuredFields = Object.assign({}, ...group.map(h => h.structured_fields));
    const upstreamScores = group.map(h => h.upstream_relevance_score).filter(Number.isFinite);
    const maxUpstreamScore = upstreamScores.length ? Math.max(...upstreamScores) : undefined;

    const effectiveLevel = bestLevelHit.acquisition_level;
    const hasMetadataCitableMember = group.some(
      h => h.acquisition_level === 'bibliographic_metadata' && h.evidence_scope === 'metadata_only_do_not_cite_claims',
    );

    mergedOut.push(normalizeCanonicalHit({
      kind: bestKindHit.kind,
      acquisition_level: effectiveLevel,
      citable: group.some(h => h.citable) || hasMetadataCitableMember,
      title,
      authors,
      year,
      venue,
      identifiers,
      canonical_url: pool[0].canonical_url,
      fulltext_urls: fulltextUrls,
      summary,
      structured_fields: structuredFields,
      sources_matched: sourcesMatched,
      ...(maxUpstreamScore !== undefined ? { upstream_relevance_score: maxUpstreamScore } : {}),
    }));
  }

  // Rank verified abstracts & methodology anchors first, then structured registries, then metadata, then discovery_only
  return mergedOut.sort((a, b) => {
    if (a.citable !== b.citable) return a.citable ? -1 : 1;
    const lp = (LEVEL_PRIORITY[b.acquisition_level] ?? 0) - (LEVEL_PRIORITY[a.acquisition_level] ?? 0);
    if (lp !== 0) return lp;
    return b.sources_matched.length - a.sources_matched.length;
  });
}

// ============================================================================
// SQLite FTS5 Methodology Anchor Search (Python3 built-in sqlite3, zero npm deps)
// ============================================================================

const DISCIPLINE_ALIASES = {
  biomed: 'biomedicine_pharmacy',
  clinical_trial: 'biomedicine_pharmacy',
  chemical: 'materials_chemistry',
  materials_chem: 'materials_chemistry',
  cs_physics: 'info_electronics_cs',
  econ_policy: 'economics_management_stats',
};

const ANCHOR_CJK_EXPANSIONS = [
  [/双重差分|平行趋势/, ['difference', 'differences', 'parallel', 'trends', 'staggered']],
  [/工具变量|弱工具/, ['instrumental', 'variable', 'weak', 'instrument']],
  [/断点回归/, ['regression', 'discontinuity']],
  [/合成控制/, ['synthetic', 'control']],
  [/倾向得分/, ['propensity', 'score', 'matching']],
  [/生存分析|比例风险|竞争风险/, ['survival', 'Cox', 'proportional', 'hazards', 'competing', 'risk']],
  [/随机对照|临床试验/, ['CONSORT', 'randomised', 'randomized', 'trial']],
  [/系统综述|荟萃分析|元分析/, ['PRISMA', 'systematic', 'meta', 'bias']],
  [/观察性研究|队列研究/, ['STROBE', 'observational', 'cohort']],
  [/诊断试验/, ['STARD', 'diagnostic', 'accuracy']],
  [/预测模型/, ['TRIPOD', 'prediction', 'calibration']],
  [/动物实验|临床前/, ['ARRIVE', 'preclinical', 'animal']],
  [/证据分级|偏倚风险/, ['GRADE', 'Cochrane', 'bias', 'ROBINS']],
  [/塔菲尔|法拉第效率|过电位|电催化/, ['Tafel', 'Faradaic', 'efficiency', 'overpotential', 'electrocatalyst', 'ECSA']],
  [/钙钛矿|光伏稳定性/, ['ISOS', 'perovskite', 'photovoltaic', 'stability']],
  [/库仑效率|电池测试/, ['coulombic', 'efficiency', 'battery', 'cycling']],
  [/光电子能谱|衍射|比表面积/, ['XPS', 'XRD', 'BET', 'characterization']],
  [/密度泛函|泛函基准/, ['DFT', 'density', 'functional', 'benchmark']],
  [/生命周期评价|功能单位|系统边界/, ['lifecycle', 'assessment', 'LCA', 'allocation', 'boundary']],
  [/不确定度|误差传递|蒙特卡洛/, ['uncertainty', 'GUM', 'Monte', 'Carlo', 'calibration']],
  [/编码者间信度|内容分析/, ['Krippendorff', 'kappa', 'intercoder', 'reliability']],
  [/测量等值性|项目反应/, ['measurement', 'invariance', 'psychometric', 'IRT']],
  [/微生物组|共现网络|组成型数据/, ['microbiome', 'compositional', 'SPIEC', 'SparCC', 'rarefaction']],
  [/加速寿命|威布尔|阿伦尼乌斯/, ['accelerated', 'Weibull', 'Arrhenius', 'reliability']],
  [/数据泄露|交叉验证|模型校准/, ['leakage', 'validation', 'calibration', 'benchmark']],
  [/亚阈值摆幅|接触电阻/, ['subthreshold', 'contact', 'resistance', 'semiconductor']],
  [/两相流|沸腾传热|压降/, ['boiling', 'two', 'phase', 'heat', 'transfer', 'pressure']],
];

const ANCHOR_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'using', 'based',
  'study', 'analysis', 'method', 'methods', 'review', 'paper', 'doi', 'https', 'org',
]);

function cleanAnchorDoiToken(raw) {
  let s = String(raw ?? '').replace(/[.,;:>\]]+$/, '');
  while (s.endsWith(')') && (s.match(/\)/g)?.length ?? 0) > (s.match(/\(/g)?.length ?? 0)) {
    s = s.slice(0, -1).replace(/[.,;:>\]]+$/, '');
  }
  while (s.endsWith('}') && (s.match(/\}/g)?.length ?? 0) > (s.match(/\{/g)?.length ?? 0)) {
    s = s.slice(0, -1).replace(/[.,;:>\]]+$/, '');
  }
  return s;
}

async function queryAnchorsSqliteSync(resolvedDbPath, rawQuery, mappedDiscipline, boundedLimit) {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return []; }
  const cleanQ = rawQuery.trim();
  const limit = Math.max(1, Math.min(25, Number(boundedLimit) || 6));
  const expandedEn = [];
  for (const [pattern, words] of ANCHOR_CJK_EXPANSIONS) {
    if (pattern.test(cleanQ)) expandedEn.push(...words);
  }
  const rawEnTokens = (cleanQ.match(/[A-Za-z0-9_]{2,}/g) ?? []).filter(t => !ANCHOR_STOPWORDS.has(t.toLowerCase()));
  const tokens = [];
  const seenLower = new Set();
  for (const t of [...rawEnTokens, ...expandedEn]) {
    const low = t.toLowerCase();
    if (!seenLower.has(low)) {
      seenLower.add(low);
      tokens.push(t);
    }
    if (tokens.length >= 10) break;
  }

  const doiCandidates = (cleanQ.match(/10\.\d{4,9}\/[A-Za-z0-9._;()/:+-]+/g) ?? []).map(cleanAnchorDoiToken).filter(Boolean);
  const strippedNonDoi = cleanQ.replace(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*[:=]?\s*)?10\.\d{4,9}\/[A-Za-z0-9._;()/:+-]+/gi, ' ');
  const pureDoiQuery = doiCandidates.length > 0 && !/[A-Za-z]{3,}|[\u4e00-\u9fff]{2,}/.test(strippedNonDoi);

  const db = new DatabaseSync(resolvedDbPath, { readOnly: true });
  try {
    const tableRows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'view')").all();
    const tables = new Map(tableRows.map(r => [r.name, r.sql || '']));
    const mainTable = tables.has('anchors') ? 'anchors' : (tables.has('methodology_anchors') ? 'methodology_anchors' : null);
    if (!mainTable) return [];
    const ftsTable = tables.has('anchors_fts') ? 'anchors_fts' : (tables.has('methodology_anchors_fts') ? 'methodology_anchors_fts' : null);

    const rows = [];
    const seenDois = new Set();
    const appendRows = list => {
      for (const r of list) {
        const d = r?.doi;
        if (d && !seenDois.has(d)) {
          seenDois.add(d);
          rows.push({ ...r });
          if (rows.length >= limit) break;
        }
      }
    };

    const cols = 'a.doi, a.discipline, a.subtopic, a.title, a.authors_json, a.year, a.venue, a.abstract, a.cited_by_count, a.canonical_url, a.oa_url';

    if (doiCandidates.length > 0) {
      const sliceDois = doiCandidates.slice(0, 8);
      const placeholders = sliceDois.map(() => '?').join(',');
      const paramsDoi = sliceDois.map(d => d.toLowerCase());
      if (mappedDiscipline) {
        const sqlDoi = `SELECT ${cols} FROM ${mainTable} a WHERE lower(a.doi) IN (${placeholders}) AND a.discipline = ? LIMIT ?`;
        appendRows(db.prepare(sqlDoi).all(...paramsDoi, mappedDiscipline, limit));
      } else {
        const sqlDoi = `SELECT ${cols} FROM ${mainTable} a WHERE lower(a.doi) IN (${placeholders}) LIMIT ?`;
        appendRows(db.prepare(sqlDoi).all(...paramsDoi, limit));
      }
    }

    if (pureDoiQuery) return rows;

    if (ftsTable && tokens.length > 0 && rows.length < limit) {
      const ftsTokens = tokens.slice(0, 6).map(t => t.replace(/[^A-Za-z0-9_]/g, '')).filter(Boolean);
      for (const joiner of [' AND ', ' OR ']) {
        if (rows.length >= limit || ftsTokens.length === 0) break;
        const ftsExpr = ftsTokens.map(t => `"${t}"`).join(joiner);
        try {
          if (mappedDiscipline) {
            const sql = `SELECT ${cols} FROM ${ftsTable} f JOIN ${mainTable} a ON a.rowid = f.rowid WHERE ${ftsTable} MATCH ? AND a.discipline = ? ORDER BY bm25(${ftsTable}) ASC, a.cited_by_count DESC LIMIT ?`;
            appendRows(db.prepare(sql).all(ftsExpr, mappedDiscipline, limit));
          } else {
            const sql = `SELECT ${cols} FROM ${ftsTable} f JOIN ${mainTable} a ON a.rowid = f.rowid WHERE ${ftsTable} MATCH ? ORDER BY bm25(${ftsTable}) ASC, a.cited_by_count DESC LIMIT ?`;
            appendRows(db.prepare(sql).all(ftsExpr, limit));
          }
        } catch {}
      }
    }

    if (rows.length < limit && tokens.length > 0) {
      const likeClauses = [];
      const likeParams = [];
      for (const t of tokens.slice(0, 5)) {
        const pat = `%${t}%`;
        likeClauses.push('(CASE WHEN a.title LIKE ? THEN 3 ELSE 0 END + CASE WHEN a.subtopic LIKE ? THEN 2 ELSE 0 END + CASE WHEN a.abstract LIKE ? THEN 1 ELSE 0 END)');
        likeParams.push(pat, pat, pat);
      }
      const scoreExpr = likeClauses.join(' + ');
      const whereParts = [`(${scoreExpr}) > 0`];
      const whereParams = [...likeParams];
      if (mappedDiscipline) {
        whereParts.push('a.discipline = ?');
        whereParams.push(mappedDiscipline);
      }
      const sql = `SELECT ${cols}, (${scoreExpr}) AS _score FROM ${mainTable} a WHERE ${whereParts.join(' AND ')} ORDER BY _score DESC, a.cited_by_count DESC LIMIT ?`;
      try {
        appendRows(db.prepare(sql).all(...likeParams, ...whereParams, limit));
      } catch {}
    }

    return rows;
  } finally {
    try { db.close(); } catch {}
  }
}

export async function searchMethodologyAnchors(query, {
  dbPath,
  discipline,
  limit = 6,
  signal,
} = {}) {
  if (typeof query !== 'string' || !query.trim() || signal?.aborted) return [];
  const resolvedDbPath = dbPath !== undefined
    ? dbPath
    : (existsSync(DEFAULT_ANCHOR_DB_CONTAINER) ? DEFAULT_ANCHOR_DB_CONTAINER : DEFAULT_ANCHOR_DB_LOCAL);

  if (!resolvedDbPath || !existsSync(resolvedDbPath)) return [];

  const mappedDiscipline = discipline
    ? (DISCIPLINE_ALIASES[discipline] ?? discipline)
    : null;

  let rawRows = [];
  try {
    rawRows = await queryAnchorsSqliteSync(resolvedDbPath, query.trim().slice(0, 600), mappedDiscipline, limit);
  } catch {
    rawRows = [];
  }

  return rawRows.map((row, idx) => {
    let authors = [];
    try {
      const parsedAuthors = typeof row.authors_json === 'string' ? JSON.parse(row.authors_json) : row.authors_json;
      if (Array.isArray(parsedAuthors)) {
        authors = parsedAuthors.map(a => typeof a === 'string' ? a : (a?.name ?? '')).filter(Boolean);
      }
    } catch {}
    const doi = normalizeDoi(row.doi);
    const oaUrl = typeof row.oa_url === 'string' && isSafePublicUrl(row.oa_url) ? row.oa_url : null;
    return normalizeCanonicalHit({
      kind: 'methodology_anchor',
      acquisition_level: row.abstract ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      title: row.title,
      authors,
      year: Number(row.year) || null,
      venue: row.venue || null,
      identifiers: { doi },
      canonical_url: row.canonical_url || (doi ? `https://doi.org/${doi}` : ''),
      fulltext_urls: oaUrl ? [{ format: oaUrl.toLowerCase().endsWith('.pdf') ? 'pdf' : 'landing', url: oaUrl, source: 'methodology_anchors' }] : [],
      summary: row.abstract || '',
      structured_fields: {
        discipline: row.discipline ?? null,
        subtopic: row.subtopic ?? null,
        cited_by_count: Number.isFinite(Number(row.cited_by_count)) ? Number(row.cited_by_count) : null,
      },
      sources_matched: ['methodology_anchors'],
    }, idx + 1);
  });
}

// ============================================================================
// Live Verified Provider Adapters
// ============================================================================

function reconstructOpenAlexAbstract(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return '';
  const words = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!word || !Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 15000) words[pos] = word;
    }
  }
  return words.filter(w => typeof w === 'string').join(' ').trim();
}

function extractOpenAlexOaUrls(row) {
  const fulltextUrls = [];
  const seen = new Set();
  const pushUrl = (format, raw) => {
    if (typeof raw !== 'string' || !isSafePublicUrl(raw)) return;
    const clean = sanitizeDiagnosticUrl(raw.trim());
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    fulltextUrls.push({ format, url: clean, source: 'openalex' });
  };
  const locs = [
    ...(row?.best_oa_location && typeof row.best_oa_location === 'object' ? [row.best_oa_location] : []),
    ...(Array.isArray(row?.locations) ? row.locations.filter(l => l && typeof l === 'object' && l.is_oa === true) : []),
  ];
  for (const loc of locs) {
    if (loc.is_oa !== true) continue;
    if (loc.pdf_url) pushUrl('pdf', loc.pdf_url);
    if (loc.landing_page_url) pushUrl('landing', loc.landing_page_url);
  }
  return fulltextUrls;
}

async function fetchOpenAlexWithKeylessFallback(provider, urlHref, { openalexApiKey = '', signal, earlyExitSignal = null, request, timeoutMs } = {}) {
  const oaKey = pickPooledApiKey('openalex', openalexApiKey) ?? '';
  if (oaKey) {
    const res = await guardedJsonOrTextFetch(provider, urlHref, {
      signal,
      earlyExitSignal,
      request,
      timeoutMs,
      headers: { authorization: `Bearer ${oaKey}` },
      suppressQuotaCircuitOnAuth: true,
    });
    if (res.ok) return res;
    if (res.key_auth_or_quota) {
      markPooledKeyCooldown('openalex', oaKey, 0, { openCircuit: true });
      if (signal?.aborted || earlyExitSignal?.aborted) return res;
      return guardedJsonOrTextFetch(provider, urlHref, {
        signal,
        earlyExitSignal,
        request,
        timeoutMs,
        headers: {},
        suppressQuotaCircuitOnAuth: false,
      });
    }
    if (res.http_status === 429) {
      markPooledKeyCooldown('openalex', oaKey, 8000, { openCircuit: false });
    }
    return res;
  }
  return guardedJsonOrTextFetch(provider, urlHref, {
    signal,
    earlyExitSignal,
    request,
    timeoutMs,
    headers: {},
    suppressQuotaCircuitOnAuth: false,
  });
}

const PREPRINT_SOURCES = { bioRxiv: 'S4306402567', medRxiv: 'S3005729997' };
function preprintFields(server) {
  return { is_preprint: true, ...(Object.hasOwn(PREPRINT_SOURCES, server) ? { preprint_server: server } : {}) };
}
async function adapterOpenAlex(query, { from, to, preprintServer, limit = 6, openalexApiKey = '', contactEmail = '', signal, request, timeoutMs }) {
  const select = 'id,doi,ids,title,publication_date,publication_year,type,authorships,primary_location,open_access,best_oa_location,locations,abstract_inverted_index,is_retracted,cited_by_count';
  const filters = [
    preprintServer ? `primary_location.source.id:${PREPRINT_SOURCES[preprintServer]}` : null,
    from ? `from_publication_date:${from}` : null,
    to ? `to_publication_date:${to}` : null,
  ].filter(Boolean).join(',');
  const mailto = politeContactEmail(contactEmail);
  const url = new URL('https://api.openalex.org/works');
  url.search = new URLSearchParams({
    search: query,
    per_page: String(Math.min(12, Math.max(2, limit))),
    select,
    ...(mailto ? { mailto } : {}),
    ...(filters ? { filter: filters } : {}),
  });
  const res = await fetchOpenAlexWithKeylessFallback('openalex', url.href, {
    openalexApiKey,
    signal,
    request,
    timeoutMs,
  });
  if (!res.ok) {
    return { provider: 'openalex', status: res.status, url: res.url, hits: [] };
  }

  const rows = Array.isArray(res.payload?.results) ? res.payload.results : [];
  const hits = [];
  for (const row of rows) {
    if (!row || typeof row.title !== 'string' || !row.title.trim() || row.is_retracted === true) continue;
    const doi = normalizeDoi(row.doi ?? row.ids?.doi);
    const pmid = normalizePmid(row.ids?.pmid);
    const pmcid = normalizePmcid(row.ids?.pmcid);
    const arxiv = normalizeArxiv(row.ids?.arxiv);
    const abstract = reconstructOpenAlexAbstract(row.abstract_inverted_index);
    const fulltextUrls = extractOpenAlexOaUrls(row);
    const workUrl = typeof row.id === 'string' && isSafePublicUrl(row.id) ? row.id : '';
    hits.push(normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(abstract.length < 80 ? { metadata_only: true } : {}),
      open_access: Boolean(row.open_access?.is_oa || fulltextUrls.length || pmcid),
      title: row.title,
      authors: (Array.isArray(row.authorships) ? row.authorships : []).map(a => a?.author?.display_name).filter(Boolean),
      year: row.publication_year,
      venue: row.primary_location?.source?.display_name ?? null,
      identifiers: { doi, pmid, pmcid, arxiv },
      canonical_url: doi ? `https://doi.org/${doi}` : workUrl,
      fulltext_urls: fulltextUrls,
      summary: abstract.length >= 80 ? abstract : '',
      structured_fields: {
        ...(row.type === 'preprint' || preprintServer ? preprintFields(preprintServer || row.primary_location?.source?.display_name) : {}),
        openalex_id: row.id ?? null,
        cited_by_count: Number.isInteger(row.cited_by_count) ? row.cited_by_count : null,
      },
      sources_matched: ['openalex'],
    }));
  }
  return { provider: 'openalex', status: 'completed', url: res.url, hits };
}

export function isSupplementaryComponentHit({ doi, title, type } = {}) {
  const normType = String(type ?? '').trim().toLowerCase();
  if (['component', 'peer-review', 'grant'].includes(normType)) return true;
  const cleanDoi = String(doi ?? '').trim();
  if (/\/(?:supp|suppl|fig|table)[-_]?\d+(?:\.\d+)?$/i.test(cleanDoi) || /^10\.7554\/elife\.\d+\.\d{3}$/i.test(cleanDoi)) {
    return true;
  }
  const cleanTitle = String(title ?? '').trim();
  if (/^(?:supplemental|supplementary)\s+(?:information|material|materials|data|file|files|figure|table|appendix)\b/i.test(cleanTitle)
      || /^figure\s+\d+\s*[—–-]\s*figure\s+supplement\b/i.test(cleanTitle)
      || /^(?:additional\s+file|multimedia\s+component)\s+\d+\b/i.test(cleanTitle)) {
    return true;
  }
  return false;
}

function parseCrossrefItem(item) {
  if (!item || typeof item !== 'object') return null;
  const doi = normalizeDoi(item.DOI);
  const title = Array.isArray(item.title) ? item.title[0] : item.title;
  if (!doi || typeof title !== 'string' || !title.trim()) return null;
  if (isSupplementaryComponentHit({ doi, title, type: item.type })) return null;
  const authors = (Array.isArray(item.author) ? item.author : [])
    .map(a => [a?.given, a?.family].filter(Boolean).join(' ') || a?.name || '')
    .filter(Boolean);
  const year = item.issued?.['date-parts']?.[0]?.[0] ?? item.published?.['date-parts']?.[0]?.[0] ?? null;
  const venue = Array.isArray(item['container-title']) ? item['container-title'][0] : item['container-title'];
  const abstract = typeof item.abstract === 'string' ? stripXmlTags(item.abstract) : '';
  const fulltextUrls = [];
  for (const l of (Array.isArray(item.link) ? item.link : [])) {
    if (!l?.URL || !isSafePublicUrl(l.URL)) continue;
    const ct = String(l['content-type'] ?? '');
    if (/api\.elsevier\.com|tdm\.wiley\.com/i.test(l.URL)) continue;
    if (/pdf|html|unspecified/i.test(ct) || !ct) {
      fulltextUrls.push({
        format: /pdf/i.test(ct) || /\.pdf(?:$|[?#])/i.test(l.URL) ? 'pdf' : 'landing',
        url: l.URL,
        source: 'crossref',
      });
    }
    if (fulltextUrls.length >= 3) break;
  }
  const primaryResUrl = item.resource?.primary?.URL;
  if (typeof primaryResUrl === 'string' && isSafePublicUrl(primaryResUrl) && !/^https?:\/\/(?:dx\.)?doi\.org\//i.test(primaryResUrl)) {
    fulltextUrls.push({ format: 'landing', url: primaryResUrl, source: 'crossref' });
  }
  const isRetracted = Boolean(
    (Array.isArray(item['update-by']) && item['update-by'].some(u => /retract/i.test(String(u?.type ?? ''))))
    || item.relation?.['is-retracted-by']?.length
    || /^\s*RETRACTED\s*:\s+/i.test(title),
  );
  const hit = normalizeCanonicalHit({
    kind: 'scholarly_work',
    acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
    citable: true,
    ...(abstract.length < 80 ? { metadata_only: true } : {}),
    title,
    authors,
    year,
    venue: venue ?? null,
    identifiers: { doi },
    canonical_url: `https://doi.org/${doi}`,
    fulltext_urls: fulltextUrls.slice(0, 4),
    summary: abstract.length >= 80 ? abstract : '',
    structured_fields: { ...(item.type === 'posted-content' && (item.subtype === 'preprint' || ['bioRxiv', 'medRxiv'].includes(item['group-title'])) ? preprintFields(item['group-title']) : {}), ...(isRetracted ? { is_retracted: true } : {}), type: item.type ?? null, language: item.language ?? null,
      related_versions: Object.entries(item.relation ?? {}).filter(([kind]) => /translation|version|preprint/i.test(kind))
        .flatMap(([kind, entries]) => (Array.isArray(entries) ? entries : []).map(entry => ({ kind, doi: normalizeDoi(entry.id) })))
        .filter(entry => entry.doi).slice(0, 8) },
    sources_matched: ['crossref'],
  });
  return isRetracted ? { ...hit, retracted: true } : hit;
}

async function adapterCrossref(query, { from, to, exactTitle, limit = 6, contactEmail = '', signal, request, timeoutMs }) {
  const filters = [
    from ? `from-pub-date:${from}` : null,
    to ? `until-pub-date:${to}` : null,
  ].filter(Boolean).join(',');
  const mailto = politeContactEmail(contactEmail);
  const url = new URL('https://api.crossref.org/works');
  url.search = new URLSearchParams({
    [exactTitle ? 'query.bibliographic' : 'query']: query,
    rows: String(Math.min(10, Math.max(2, limit))),
    select: 'DOI,title,author,issued,container-title,abstract,URL,type,link,resource,relation',
    ...(mailto ? { mailto } : {}),
    ...(filters ? { filter: filters } : {}),
  });
  const res = await guardedJsonOrTextFetch('crossref', url.href, { signal, request, timeoutMs });
  if (!res.ok) return { provider: 'crossref', status: res.status, url: res.url, hits: [] };
  const items = Array.isArray(res.payload?.message?.items) ? res.payload.message.items : [];
  return {
    provider: 'crossref',
    status: 'completed',
    url: res.url,
    hits: items.map(parseCrossrefItem).filter(Boolean),
  };
}

const SIMPLE_BATCH_DOI_RE = /^[a-z0-9./_-]+$/i;

function chunkRegularDois(dois, { maxCount = 20, maxEncodedChars = 1500, itemOverhead = 18 } = {}) {
  const batches = [];
  let cur = [];
  let curLen = 0;
  for (const d of dois) {
    const est = encodeURIComponent(d).length + itemOverhead;
    if (cur.length >= maxCount || (cur.length > 0 && curLen + est > maxEncodedChars)) {
      batches.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(d);
    curLen += est;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

function parseOpenAlexWorkRow(row, { includeRetracted = false } = {}) {
  if (!row || typeof row.title !== 'string' || !row.title.trim()) return null;
  if (row.is_retracted === true && !includeRetracted) return null;
  const doi = normalizeDoi(row.doi ?? row.ids?.doi);
  if (!doi) return null;
  const pmid = normalizePmid(row.ids?.pmid);
  const pmcid = normalizePmcid(row.ids?.pmcid);
  const arxiv = normalizeArxiv(row.ids?.arxiv);
  const abstract = reconstructOpenAlexAbstract(row.abstract_inverted_index);
  const fulltextUrls = extractOpenAlexOaUrls(row);
  const hit = normalizeCanonicalHit({
    kind: 'scholarly_work',
    acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
    citable: true,
    ...(abstract.length < 80 ? { metadata_only: true } : {}),
    open_access: Boolean(row.open_access?.is_oa || fulltextUrls.length || pmcid),
    title: row.title,
    authors: (Array.isArray(row.authorships) ? row.authorships : []).map(a => a?.author?.display_name).filter(Boolean),
    year: row.publication_year,
    venue: row.primary_location?.source?.display_name ?? null,
    identifiers: { doi, pmid, pmcid, arxiv },
    canonical_url: `https://doi.org/${doi}`,
    fulltext_urls: fulltextUrls,
    summary: abstract.length >= 80 ? abstract : '',
    structured_fields: {
      ...(row.type === 'preprint' ? preprintFields(row.primary_location?.source?.display_name) : {}),
      ...(row.is_retracted === true ? { is_retracted: true } : {}),
      openalex_id: row.id ?? null,
      cited_by_count: Number.isInteger(row.cited_by_count) ? row.cited_by_count : null,
    },
    sources_matched: ['openalex'],
  });
  return row.is_retracted === true ? { ...hit, retracted: true } : hit;
}

async function lookupCrossrefDois(dois, { signal, earlyExitSignal = null, request, timeoutMs = 7500, contactEmail = '', maxDois = 25, batchSize = 20 } = {}) {
  const uniqueDois = [...new Set(dois.map(normalizeDoi).filter(Boolean))].slice(0, maxDois);
  if (!uniqueDois.length) return [];
  const mailto = politeContactEmail(contactEmail);
  const regular = uniqueDois.filter(d => SIMPLE_BATCH_DOI_RE.test(d));
  const special = uniqueDois.filter(d => !SIMPLE_BATCH_DOI_RE.test(d));
  const hits = [];

  const fetchSingle = async doi => {
    const singleUrl = new URL(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
    if (mailto) singleUrl.search = new URLSearchParams({ mailto });
    const res = await guardedJsonOrTextFetch('crossref', singleUrl.href, {
      signal,
      earlyExitSignal,
      request,
      timeoutMs,
    });
    if (!res.ok || !res.payload?.message) return null;
    return parseCrossrefItem(res.payload.message);
  };

  const batches = chunkRegularDois(regular, { maxCount: batchSize, maxEncodedChars: 1400, itemOverhead: 6 });
  const batchPromises = batches.map(async batch => {
    const url = new URL('https://api.crossref.org/works');
    url.search = new URLSearchParams({
      filter: batch.map(d => `doi:${d}`).join(','),
      rows: String(Math.min(50, batch.length * 2)),
      ...(mailto ? { mailto } : {}),
    });
    const batchRes = await guardedJsonOrTextFetch('crossref', url.href, { signal, earlyExitSignal, request, timeoutMs });
    if (batchRes.ok && Array.isArray(batchRes.payload?.message?.items) && batchRes.payload.message.items.length > 0) {
      return batchRes.payload.message.items.map(parseCrossrefItem).filter(Boolean);
    }
    if (batch.length <= 8 && !signal?.aborted && !earlyExitSignal?.aborted && batchRes.status !== 'early_exit_cancelled') {
      const settled = await Promise.allSettled(batch.map(fetchSingle));
      return settled.filter(s => s.status === 'fulfilled' && s.value).map(s => s.value);
    }
    return [];
  });
  const runSpecialSequentially = async () => {
    const out = [];
    for (let i = 0; i < special.length; i++) {
      if (signal?.aborted || earlyExitSignal?.aborted) break;
      const item = await fetchSingle(special[i]);
      if (item) out.push(item);
    }
    return out;
  };
  const settledAll = await Promise.allSettled([...batchPromises, ...(special.length ? [runSpecialSequentially()] : [])]);
  for (const s of settledAll) {
    if (s.status !== 'fulfilled' || !s.value) continue;
    if (Array.isArray(s.value)) hits.push(...s.value);
    else hits.push(s.value);
  }
  return hits;
}

async function lookupOpenAlexDois(dois, { openalexApiKey = '', signal, earlyExitSignal = null, request, timeoutMs = 7500, contactEmail = '', includeRetracted = false, maxDois = 25, batchSize = 20 } = {}) {
  const uniqueDois = [...new Set(dois.map(normalizeDoi).filter(Boolean))].slice(0, maxDois);
  if (!uniqueDois.length) return [];
  const select = 'id,doi,ids,title,publication_date,publication_year,type,authorships,primary_location,open_access,best_oa_location,locations,abstract_inverted_index,is_retracted,cited_by_count';
  const mailto = politeContactEmail(contactEmail);
  const regular = uniqueDois.filter(d => SIMPLE_BATCH_DOI_RE.test(d));
  const special = uniqueDois.filter(d => !SIMPLE_BATCH_DOI_RE.test(d));
  const hits = [];

  const batches = chunkRegularDois(regular, { maxCount: batchSize, maxEncodedChars: 1500, itemOverhead: 20 });
  const batchPromises = batches.map(async batch => {
    const filterVal = batch.map(d => `https://doi.org/${d}`).join('|');
    const url = new URL('https://api.openalex.org/works');
    url.search = new URLSearchParams({
      filter: `doi:${filterVal}`,
      per_page: String(Math.min(50, batch.length * 2)),
      select,
      ...(mailto ? { mailto } : {}),
    });
    const res = await fetchOpenAlexWithKeylessFallback('openalex_lookup', url.href, {
      openalexApiKey,
      signal,
      earlyExitSignal,
      request,
      timeoutMs,
    });
    if (!res.ok || !Array.isArray(res.payload?.results)) return [];
    return res.payload.results.map(row => parseOpenAlexWorkRow(row, { includeRetracted })).filter(Boolean);
  });

  const specialPromises = special.map(async doi => {
    const url = new URL(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`);
    url.search = new URLSearchParams({
      select,
      ...(mailto ? { mailto } : {}),
    });
    const res = await fetchOpenAlexWithKeylessFallback('openalex_lookup', url.href, {
      openalexApiKey,
      signal,
      earlyExitSignal,
      request,
      timeoutMs,
    });
    if (!res.ok || !res.payload || typeof res.payload !== 'object') return null;
    return parseOpenAlexWorkRow(res.payload, { includeRetracted });
  });

  const settledAll = await Promise.allSettled([...batchPromises, ...specialPromises]);
  for (const s of settledAll) {
    if (s.status !== 'fulfilled' || !s.value) continue;
    if (Array.isArray(s.value)) hits.push(...s.value);
    else hits.push(s.value);
  }
  return hits;
}

async function lookupEuropePmcDois(dois, { signal, request, timeoutMs = 6000 }) {
  const uniqueDois = [...new Set(dois.map(normalizeDoi).filter(Boolean))].slice(0, 6);
  if (!uniqueDois.length) return [];
  const clauses = uniqueDois.map(d => `DOI:"${d}"`).join(' OR ');
  const r = await adapterEuropePmc(clauses, { limit: uniqueDois.length, signal, request, timeoutMs });
  return r.hits ?? [];
}

export async function lookupSemanticScholarDois(dois, { s2ApiKey = '', signal, request = fetch, timeoutMs = 6000 } = {}) {
  const key = pickPooledApiKey('s2', s2ApiKey) ?? '';
  if (!key) return [];
  const uniqueDois = [...new Set((Array.isArray(dois) ? dois : []).map(normalizeDoi).filter(Boolean))].slice(0, 20);
  if (!uniqueDois.length) return [];
  const endpoint = 'https://api.semanticscholar.org/graph/v1/paper/batch?fields=title,year,authors,venue,externalIds,openAccessPdf,abstract,citationCount';
  const res = await guardedJsonOrTextFetch('s2', endpoint, {
    method: 'POST',
    signal,
    request,
    timeoutMs: Math.min(8000, Math.max(1000, timeoutMs)),
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
    },
    body: JSON.stringify({ ids: uniqueDois.map(d => `DOI:${d}`) }),
  });
  if (!res.ok) {
    if ([401, 402, 403].includes(res.http_status)) {
      markPooledKeyCooldown('s2', key, 0, { openCircuit: true });
    } else if (res.http_status === 429) {
      markPooledKeyCooldown('s2', key, 45000);
    }
    return [];
  }
  if (!Array.isArray(res.payload)) return [];
  const hits = [];
  for (let i = 0; i < res.payload.length; i++) {
    const row = res.payload[i];
    if (!row || typeof row !== 'object' || typeof row.title !== 'string' || !row.title.trim()) continue;
    const ext = row.externalIds && typeof row.externalIds === 'object' ? row.externalIds : {};
    const doi = normalizeDoi(ext.DOI ?? uniqueDois[i]);
    if (!doi) continue;
    const pmid = normalizePmid(ext.PubMed);
    const rawPmc = ext.PubMedCentral ? String(ext.PubMedCentral).trim() : '';
    const pmcid = normalizePmcid(rawPmc ? (rawPmc.toUpperCase().startsWith('PMC') ? rawPmc : `PMC${rawPmc}`) : null);
    const arxiv = normalizeArxiv(ext.ArXiv);
    const abstract = typeof row.abstract === 'string' ? row.abstract.trim() : '';
    const rawOaUrl = typeof row.openAccessPdf?.url === 'string' && isSafePublicUrl(row.openAccessPdf.url)
      ? sanitizeDiagnosticUrl(row.openAccessPdf.url.trim())
      : null;
    const fulltextUrls = rawOaUrl
      ? [{ format: /\.pdf(?:$|[?#])/i.test(rawOaUrl) ? 'pdf' : 'landing', url: rawOaUrl, source: 's2' }]
      : [];
    const authors = (Array.isArray(row.authors) ? row.authors : [])
      .map(a => (typeof a === 'string' ? a : a?.name))
      .filter(Boolean);
    hits.push(normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(abstract.length < 80 ? { metadata_only: true } : {}),
      open_access: Boolean(rawOaUrl || pmcid),
      title: row.title,
      authors,
      year: parseYear(row.year),
      venue: typeof row.venue === 'string' && row.venue.trim() ? row.venue.trim() : null,
      identifiers: { doi, pmid, pmcid, arxiv },
      canonical_url: `https://doi.org/${doi}`,
      fulltext_urls: fulltextUrls,
      summary: abstract.length >= 80 ? abstract : '',
      structured_fields: {
        citation_count: Number.isInteger(row.citationCount) ? row.citationCount : null,
      },
      sources_matched: ['s2'],
    }));
  }
  return hits;
}

export function parsePubmedXmlArticles(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.includes('<PubmedArticle')) return [];
  const hits = [];
  for (const match of xmlText.matchAll(/<PubmedArticle\b[\s\S]*?<\/PubmedArticle>/g)) {
    const block = match[0];
    const pmid = normalizePmid(/<PMID\b[^>]*>(\d+)<\/PMID>/.exec(block)?.[1]);
    const title = stripXmlTags(/<ArticleTitle\b[^>]*>([\s\S]*?)<\/ArticleTitle>/.exec(block)?.[1] ?? '');
    if (!pmid || !title) continue;

    let doi = null;
    let pmcid = null;
    for (const idMatch of block.matchAll(/<ArticleId\s+IdType="([^"]+)"[^>]*>([\s\S]*?)<\/ArticleId>/gi)) {
      const kind = idMatch[1].toLowerCase();
      const val = stripXmlTags(idMatch[2]);
      if (kind === 'doi' && !doi) doi = normalizeDoi(val);
      if (kind === 'pmc' && !pmcid) pmcid = normalizePmcid(val.startsWith('PMC') ? val : `PMC${val}`);
    }

    const abstractParts = [];
    for (const abMatch of block.matchAll(/<AbstractText\b([^>]*)>([\s\S]*?)<\/AbstractText>/gi)) {
      const label = /\bLabel="([^"]+)"/i.exec(abMatch[1])?.[1];
      const text = stripXmlTags(abMatch[2]);
      if (text) abstractParts.push(label ? `${label}: ${text}` : text);
    }
    const abstract = abstractParts.join(' ');

    const authors = [];
    for (const auMatch of block.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/gi)) {
      const auBlock = auMatch[1];
      const last = stripXmlTags(/<LastName>([\s\S]*?)<\/LastName>/.exec(auBlock)?.[1] ?? '');
      const fore = stripXmlTags(/<ForeName>([\s\S]*?)<\/ForeName>/.exec(auBlock)?.[1] ?? '');
      const collective = stripXmlTags(/<CollectiveName>([\s\S]*?)<\/CollectiveName>/.exec(auBlock)?.[1] ?? '');
      const full = [fore, last].filter(Boolean).join(' ') || collective;
      if (full) authors.push(full);
    }

    const venue = stripXmlTags(/<Journal>[\s\S]*?<Title>([\s\S]*?)<\/Title>/.exec(block)?.[1] ?? '') || null;
    const year = parseYear(/<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/.exec(block)?.[1]
      ?? /<PubDate>[\s\S]*?<MedlineDate>([\s\S]*?)<\/MedlineDate>/.exec(block)?.[1]);

    hits.push(normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(abstract.length < 80 ? { metadata_only: true } : {}),
      title,
      authors,
      year,
      venue,
      identifiers: { doi, pmid, pmcid },
      canonical_url: doi ? `https://doi.org/${doi}` : `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      fulltext_urls: pmcid ? [{ format: 'html', url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`, source: 'pmc' }] : [],
      summary: abstract.length >= 80 ? abstract : '',
      sources_matched: ['ncbi_eutils'],
    }));
  }
  return hits;
}

const PUBMED_LOW_SPEC_RE = /^(?:range|linear|saturation|normalization|analysis|study|studies|changes|altered|expression|levels|effects|effect|using|versus)$/i;

export function compactPubmedQuery(query) {
  const raw = String(query ?? '').trim();
  if (!raw || /\b(?:AND|OR|NOT)\b|\[[A-Za-z]{2,}\]|"/u.test(raw)) return null;
  const allTokens = [];
  const seen = new Set();
  for (const m of raw.match(/[A-Za-z0-9α-ωΑ-Ωβμ-]{3,}/gu) ?? []) {
    const low = m.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    allTokens.push(m);
  }
  if (allTokens.length <= 5) return null;
  const kept = allTokens.filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()) && !PUBMED_LOW_SPEC_RE.test(t));
  const pool = kept.length >= 3 ? kept : allTokens.filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()));
  const acronyms = pool.filter(t => /^[A-Z0-9][A-Z0-9-]{1,}$/.test(t) || (/[A-Z]/.test(t) && /\d/.test(t)));
  const regular = pool.filter(t => !acronyms.includes(t));
  const compact = [...acronyms, ...regular].slice(0, 5).join(' ');
  return compact && compact.toLowerCase() !== raw.toLowerCase() ? compact : null;
}

async function adapterNcbiEutils(query, { from, to, ncbiApiKey, contactEmail: explicitContactEmail = '', limit = 6, pmids = [], signal, request, timeoutMs }) {
  const base = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
  let idList = [...new Set(pmids.map(normalizePmid).filter(Boolean))].slice(0, 8);
  let searchDiagUrl = '';

  const contactEmail = politeContactEmail(explicitContactEmail);
  if (!idList.length) {
    const runEsearch = async term => {
      const searchUrl = new URL(`${base}/esearch.fcgi`);
      searchUrl.search = new URLSearchParams({
        db: 'pubmed',
        term,
        retmax: String(Math.min(8, Math.max(2, limit))),
        retmode: 'json',
        sort: 'relevance',
        tool: 'bear_harness',
        ...(ncbiApiKey ? { api_key: ncbiApiKey } : {}),
        ...(contactEmail ? { email: contactEmail } : {}),
        ...(from ? { mindate: from.replaceAll('-', '/'), datetype: 'pdat' } : {}),
        ...(to ? { maxdate: to.replaceAll('-', '/'), datetype: 'pdat' } : {}),
      });
      return guardedJsonOrTextFetch('ncbi_eutils', searchUrl.href, {
        signal,
        request,
        timeoutMs,
        maxBucketWaitMs: 380,
      });
    };
    const esearch = await runEsearch(query);
    searchDiagUrl = esearch.url;
    if (!esearch.ok) return { provider: 'ncbi_eutils', status: esearch.status, url: esearch.url, hits: [] };
    idList = (esearch.payload?.esearchresult?.idlist ?? []).map(normalizePmid).filter(Boolean);
    if (!idList.length) {
      const relaxed = compactPubmedQuery(query);
      if (relaxed) {
        const fallbackSearch = await runEsearch(relaxed);
        searchDiagUrl = fallbackSearch.url || searchDiagUrl;
        if (fallbackSearch.ok) {
          idList = (fallbackSearch.payload?.esearchresult?.idlist ?? []).map(normalizePmid).filter(Boolean);
        }
      }
      if (!idList.length) return { provider: 'ncbi_eutils', status: 'empty', url: searchDiagUrl, hits: [] };
    }
  }

  const fetchUrl = new URL(`${base}/efetch.fcgi`);
  fetchUrl.search = new URLSearchParams({
    db: 'pubmed',
    id: idList.join(','),
    retmode: 'xml',
    tool: 'bear_harness',
    ...(ncbiApiKey ? { api_key: ncbiApiKey } : {}),
    ...(contactEmail ? { email: contactEmail } : {}),
  });
  const efetch = await guardedJsonOrTextFetch('ncbi_eutils', fetchUrl.href, {
    signal,
    request,
    timeoutMs,
    maxBucketWaitMs: 420,
    parseJson: false,
  });
  if (!efetch.ok) return { provider: 'ncbi_eutils', status: efetch.status, url: efetch.url, hits: [] };
  const hits = parsePubmedXmlArticles(efetch.text);
  return { provider: 'ncbi_eutils', status: hits.length ? 'completed' : 'empty', url: searchDiagUrl || efetch.url, hits };
}

async function adapterEuropePmc(query, { sourceFilter = null, preprintServer, from, to, limit = 5, signal, request, timeoutMs = 9000 }) {
  const fetchEpmcRows = async qText => {
    const filters = [sourceFilter, preprintServer && `SRC:PPR AND PUBLISHER:"${preprintServer}"`,
      preprintServer && (from || to) && `FIRST_PDATE:[${from || '*'} TO ${to || '*'}]`].filter(Boolean);
    const effectiveQuery = filters.length ? [...filters, qText].map(part => `(${part})`).join(' AND ') : qText;
    const url = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
    url.search = new URLSearchParams({
      query: effectiveQuery,
      format: 'json',
      resultType: 'core',
      synonym: 'false',
      pageSize: String(Math.min(8, Math.max(2, limit))),
    });
    const res = await guardedJsonOrTextFetch('europe_pmc', url.href, {
      signal,
      request,
      timeoutMs: Math.min(9000, timeoutMs),
    });
    return {
      res,
      rows: res.ok && Array.isArray(res.payload?.resultList?.result) ? res.payload.resultList.result : [],
    };
  };

  let cleanedQuery = String(query ?? '').trim();
  if (sourceFilter === 'SRC:PAT') {
    cleanedQuery = cleanedQuery
      .replace(/\b(?:patent|patents|application|applications|prior\s+art)\b/gi, ' ')
      .replace(/专利/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || String(query ?? '').trim();
  }
  let { res, rows } = await fetchEpmcRows(cleanedQuery);
  if (!res.ok) return { provider: 'europe_pmc', status: res.status, url: res.url, hits: [] };

  if (rows.length === 0 && sourceFilter === 'SRC:PAT') {
    const stop = new Set(['based', 'with', 'from', 'into', 'using', 'composition', 'compositions', 'method', 'methods', 'process', 'prepare', 'preparation', 'water']);
    const asciiTerms = [...new Set(
      (cleanedQuery.match(/[A-Za-z][A-Za-z0-9-]{3,}/g) ?? [])
        .map(w => w.toLowerCase())
        .filter(w => !stop.has(w)),
    )]
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);
    if (asciiTerms.length >= 2) {
      const retry = await fetchEpmcRows(asciiTerms.join(' AND '));
      if (retry.res.ok && retry.rows.length > 0) {
        res = retry.res;
        rows = retry.rows;
      }
    }
  }
  const hits = rows.map(row => {
    if (!row || typeof row.title !== 'string' || !row.title.trim()) return null;
    const doi = normalizeDoi(row.doi);
    const pmid = normalizePmid(row.pmid ?? (row.source === 'MED' ? row.id : null));
    const pmcid = normalizePmcid(row.pmcid);
    const publisher = row.bookOrReportDetails?.publisher;
    if (preprintServer && (row.source !== 'PPR' || (publisher && publisher.toLowerCase() !== preprintServer.toLowerCase()))) return null;
    const isPatent = row.source === 'PAT' || sourceFilter === 'SRC:PAT';
    const abstract = typeof row.abstractText === 'string' ? stripXmlTags(row.abstractText) : '';
    const authors = (Array.isArray(row.authorList?.author) ? row.authorList.author : [])
      .map(a => a?.fullName ?? a?.collectiveName ?? '')
      .filter(Boolean);
    const epmcUrl = row.source && row.id
      ? `https://europepmc.org/article/${encodeURIComponent(row.source)}/${encodeURIComponent(row.id)}`
      : '';
    const fulltextUrls = [];
    const epmcFtList = Array.isArray(row.fullTextUrlList?.fullTextUrl) ? row.fullTextUrlList.fullTextUrl : [];
    for (const ft of epmcFtList) {
      if (!ft?.url || !isSafePublicUrl(ft.url)) continue;
      if (ft.availabilityCode !== 'OA' && !/free|open/i.test(String(ft.availability ?? ''))) continue;
      const docStyle = String(ft.documentStyle ?? '').toLowerCase();
      fulltextUrls.push({
        format: docStyle === 'pdf' ? 'pdf' : docStyle === 'xml' ? 'xml' : 'html',
        url: ft.url,
        source: 'europe_pmc',
      });
      if (fulltextUrls.length >= 3) break;
    }
    if (pmcid && !fulltextUrls.some(u => u.url.includes(pmcid))) {
      fulltextUrls.push({ format: 'xml', url: `https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`, source: 'europe_pmc' });
    }
    return normalizeCanonicalHit({
      kind: isPatent ? 'patent' : 'scholarly_work',
      acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(abstract.length < 80 ? { metadata_only: true } : {}),
      open_access: row.isOpenAccess === 'Y' || Boolean(pmcid),
      title: row.title,
      authors,
      year: row.pubYear,
      venue: row.journalInfo?.journal?.title ?? row.journalTitle ?? (isPatent ? 'Patent Literature' : null),
      identifiers: { doi, pmid, pmcid },
      canonical_url: doi ? `https://doi.org/${doi}` : pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : epmcUrl,
      fulltext_urls: fulltextUrls,
      summary: abstract.length >= 80 ? abstract : '',
      structured_fields: isPatent ? { patent_id: row.id ?? null } : row.source === 'PPR' ? preprintFields(preprintServer || publisher) : {},
      sources_matched: ['europe_pmc'],
    });
  }).filter(Boolean);

  return { provider: 'europe_pmc', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

export function parseArxivAtomEntries(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.includes('<entry>')) return [];
  const hits = [];
  for (const match of xmlText.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entry = match[1];
    const idRaw = stripXmlTags(/<id>([\s\S]*?)<\/id>/.exec(entry)?.[1] ?? '');
    const arxiv = normalizeArxiv(idRaw);
    const title = stripXmlTags(/<title>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? '');
    if (!arxiv || !title) continue;
    const summary = stripXmlTags(/<summary>([\s\S]*?)<\/summary>/.exec(entry)?.[1] ?? '');
    const doi = normalizeDoi(/<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/i.exec(entry)?.[1]);
    const published = stripXmlTags(/<published>([\s\S]*?)<\/published>/.exec(entry)?.[1] ?? '');
    const journalRef = stripXmlTags(/<arxiv:journal_ref[^>]*>([\s\S]*?)<\/arxiv:journal_ref>/i.exec(entry)?.[1] ?? '');
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)]
      .map(m => stripXmlTags(m[1]))
      .filter(Boolean);

    hits.push(normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: summary.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(summary.length < 80 ? { metadata_only: true } : {}),
      title,
      authors,
      year: parseYear(published),
      venue: journalRef || 'arXiv',
      identifiers: { doi, arxiv },
      canonical_url: doi ? `https://doi.org/${doi}` : `https://arxiv.org/abs/${arxiv}`,
      fulltext_urls: [
        { format: 'html', url: `https://ar5iv.labs.arxiv.org/html/${arxiv}`, source: 'ar5iv' },
        { format: 'pdf', url: `https://arxiv.org/pdf/${arxiv}.pdf`, source: 'arxiv' },
      ],
      summary: summary.length >= 80 ? summary : '',
      sources_matched: ['arxiv'],
    }));
  }
  return hits;
}

async function adapterArxiv(query, { limit = 6, signal, request, timeoutMs }) {
  const cleanTerms = query.replace(/["()]/g, ' ').trim().split(/\s+/).slice(0, 8).join(' AND ');
  const url = new URL('https://export.arxiv.org/api/query');
  url.search = new URLSearchParams({
    search_query: `all:${cleanTerms || query}`,
    start: '0',
    max_results: String(Math.min(8, Math.max(2, limit))),
  });
  const res = await guardedJsonOrTextFetch('arxiv', url.href, { signal, request, timeoutMs, parseJson: false });
  if (!res.ok) return { provider: 'arxiv', status: res.status, url: res.url, hits: [] };
  const hits = parseArxivAtomEntries(res.text);
  return { provider: 'arxiv', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

async function adapterOpenAire(query, { from, to, limit = 5, signal, request, timeoutMs }) {
  const url = new URL('https://api.openaire.eu/graph/v2/researchProducts');
  url.search = new URLSearchParams({
    search: query,
    type: 'publication',
    pageSize: String(Math.min(8, Math.max(2, limit))),
    ...(from ? { fromPublicationDate: from } : {}),
    ...(to ? { toPublicationDate: to } : {}),
  });
  const res = await guardedJsonOrTextFetch('openaire', url.href, { signal, request, timeoutMs });
  if (!res.ok) return { provider: 'openaire', status: res.status, url: res.url, hits: [] };

  const rows = Array.isArray(res.payload?.results) ? res.payload.results : [];
  const hits = rows.map(row => {
    if (!row || typeof row.mainTitle !== 'string' || !row.mainTitle.trim()) return null;
    const pids = Array.isArray(row.pids) ? row.pids : [];
    const doi = normalizeDoi(pids.find(p => p?.scheme === 'doi')?.value);
    const pmid = normalizePmid(pids.find(p => p?.scheme === 'pmid')?.value);
    const pmcid = normalizePmcid(pids.find(p => p?.scheme === 'pmc')?.value);
    if (!doi && !pmid) return null;
    const desc = Array.isArray(row.descriptions) && typeof row.descriptions[0] === 'string'
      ? stripXmlTags(row.descriptions[0])
      : '';
    const authors = (Array.isArray(row.authors) ? row.authors : [])
      .map(a => a?.fullName ?? [a?.name, a?.surname].filter(Boolean).join(' '))
      .filter(Boolean);
    const fulltextUrls = [];
    for (const inst of (Array.isArray(row.instances) ? row.instances : [])) {
      const rightCode = String(inst?.accessright?.code ?? '').toUpperCase();
      if (rightCode && rightCode !== 'OPEN') continue;
      for (const u of (Array.isArray(inst?.urls) ? inst.urls : [])) {
        if (typeof u !== 'string' || !isSafePublicUrl(u) || /^https?:\/\/(?:dx\.)?doi\.org\//i.test(u)) continue;
        fulltextUrls.push({ format: /\.pdf(?:$|[?#])/i.test(u) ? 'pdf' : 'landing', url: u, source: 'openaire' });
        if (fulltextUrls.length >= 3) break;
      }
      if (fulltextUrls.length >= 3) break;
    }
    return normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: desc.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(desc.length < 80 ? { metadata_only: true } : {}),
      open_access: fulltextUrls.length > 0 || Boolean(pmcid),
      title: row.mainTitle,
      authors,
      year: parseYear(row.publicationDate),
      venue: row.container?.name ?? row.publisher ?? null,
      identifiers: { doi, pmid, pmcid },
      canonical_url: doi ? `https://doi.org/${doi}` : `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      fulltext_urls: fulltextUrls,
      summary: desc.length >= 80 ? desc : '',
      sources_matched: ['openaire'],
    });
  }).filter(Boolean);
  return { provider: 'openaire', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

async function adapterDataCite(query, { limit = 5, signal, request, timeoutMs }) {
  const url = new URL('https://api.datacite.org/dois');
  url.search = new URLSearchParams({
    query,
    'page[size]': String(Math.min(8, Math.max(2, limit))),
  });
  const res = await guardedJsonOrTextFetch('datacite', url.href, { signal, request, timeoutMs });
  if (!res.ok) return { provider: 'datacite', status: res.status, url: res.url, hits: [] };

  const rows = Array.isArray(res.payload?.data) ? res.payload.data : [];
  const hits = rows.map(item => {
    const attr = item?.attributes;
    const doi = normalizeDoi(attr?.doi);
    const title = attr?.titles?.[0]?.title;
    if (!doi || typeof title !== 'string' || !title.trim()) return null;
    const desc = (Array.isArray(attr.descriptions) ? attr.descriptions : [])
      .map(d => typeof d?.description === 'string' ? stripXmlTags(d.description) : '')
      .filter(Boolean)
      .join(' ');
    const authors = (Array.isArray(attr.creators) ? attr.creators : [])
      .map(c => [c?.givenName, c?.familyName].filter(Boolean).join(' ') || c?.name || '')
      .filter(Boolean);
    return normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: desc.length >= 40 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      title,
      authors,
      year: attr.publicationYear,
      venue: typeof attr.publisher === 'string' ? attr.publisher : attr.publisher?.name ?? null,
      identifiers: { doi },
      canonical_url: `https://doi.org/${doi}`,
      summary: desc,
      sources_matched: ['datacite'],
    });
  }).filter(Boolean);
  return { provider: 'datacite', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

async function adapterHal(query, { limit = 5, signal, request, timeoutMs }) {
  const url = new URL('https://api.archives-ouvertes.fr/search/');
  url.search = new URLSearchParams({
    q: query,
    rows: String(Math.min(8, Math.max(2, limit))),
    wt: 'json',
    fl: 'docid,title_s,authFullName_s,doiId_s,producedDateY_i,journalTitle_s,abstract_s,uri_s,fileMain_s',
  });
  const res = await guardedJsonOrTextFetch('hal', url.href, { signal, request, timeoutMs });
  if (!res.ok) return { provider: 'hal', status: res.status, url: res.url, hits: [] };

  const docs = Array.isArray(res.payload?.response?.docs) ? res.payload.response.docs : [];
  const hits = docs.map(doc => {
    const title = Array.isArray(doc?.title_s) ? doc.title_s[0] : doc?.title_s;
    if (typeof title !== 'string' || !title.trim()) return null;
    const doi = normalizeDoi(doc.doiId_s);
    const halUri = typeof doc.uri_s === 'string' && isSafePublicUrl(doc.uri_s) ? doc.uri_s : '';
    if (!doi && !halUri) return null;
    const abstract = Array.isArray(doc.abstract_s) ? doc.abstract_s[0] : (doc.abstract_s ?? '');
    const fulltextUrls = [];
    if (typeof doc.fileMain_s === 'string' && isSafePublicUrl(doc.fileMain_s)) {
      fulltextUrls.push({ format: 'pdf', url: doc.fileMain_s, source: 'hal' });
    }
    if (halUri) fulltextUrls.push({ format: 'landing', url: halUri, source: 'hal' });
    return normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: abstract ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      title,
      authors: Array.isArray(doc.authFullName_s) ? doc.authFullName_s : [],
      year: doc.producedDateY_i,
      venue: doc.journalTitle_s ?? 'HAL Open Archive',
      identifiers: { doi },
      canonical_url: doi ? `https://doi.org/${doi}` : halUri,
      fulltext_urls: fulltextUrls,
      summary: typeof abstract === 'string' ? abstract : '',
      sources_matched: ['hal'],
    });
  }).filter(Boolean);
  return { provider: 'hal', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

function sanitizeClinicalTrialsEssieQuery(rawQuery) {
  const raw = String(rawQuery ?? '');
  const ncts = [...new Set((raw.match(/\bNCT\d{8}\b/gi) ?? []).map(s => s.toUpperCase()))];
  const withoutNct = raw.replace(/\bNCT\d{8}\b/gi, ' ');
  const cleaned = withoutNct
    .replace(/[()[\]{}:/\\?"'`~^!*<>|;=&+,]+/g, ' ')
    .replace(/\b(?:AND|OR|NOT)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  return { ncts, term: cleaned };
}

async function adapterClinicalTrials(query, { limit = 5, signal, request, timeoutMs }) {
  const { ncts, term } = sanitizeClinicalTrialsEssieQuery(query);
  if (!ncts.length && !term) {
    return { provider: 'clinicaltrials_v2', status: 'empty', url: 'https://clinicaltrials.gov/api/v2/studies', hits: [] };
  }
  const url = new URL('https://clinicaltrials.gov/api/v2/studies');
  url.search = new URLSearchParams({
    ...(ncts.length ? { 'filter.ids': ncts.slice(0, 10).join(',') } : {}),
    ...(!ncts.length && term ? { 'query.term': term } : {}),
    pageSize: String(Math.min(8, Math.max(2, limit))),
    format: 'json',
  });
  const res = await guardedJsonOrTextFetch('clinicaltrials_v2', url.href, { signal, request, timeoutMs });
  if (!res.ok) return { provider: 'clinicaltrials_v2', status: res.status, url: res.url, hits: [] };

  const studies = Array.isArray(res.payload?.studies) ? res.payload.studies : [];
  const hits = studies.map(item => {
    const p = item?.protocolSection;
    const nct = normalizeNct(p?.identificationModule?.nctId);
    const title = p?.identificationModule?.officialTitle ?? p?.identificationModule?.briefTitle;
    if (!nct || typeof title !== 'string' || !title.trim()) return null;
    const summary = p?.descriptionModule?.briefSummary ?? '';
    const startDate = p?.statusModule?.startDateStruct?.date ?? '';
    const sponsor = p?.sponsorCollaboratorsModule?.leadSponsor?.name ?? null;
    const phases = Array.isArray(p?.designModule?.phases) ? p.designModule.phases : [];
    const conditions = Array.isArray(p?.conditionsModule?.conditions) ? p.conditionsModule.conditions.slice(0, 8) : [];
    const interventions = (Array.isArray(p?.armsInterventionsModule?.interventions) ? p.armsInterventionsModule.interventions : [])
      .map(iv => iv?.name)
      .filter(Boolean)
      .slice(0, 8);

    return normalizeCanonicalHit({
      kind: 'clinical_trial',
      acquisition_level: 'structured_registry',
      citable: true,
      title,
      authors: sponsor ? [sponsor] : ['ClinicalTrials.gov'],
      year: parseYear(startDate) ?? parseYear(p?.statusModule?.lastUpdatePostDateStruct?.date) ?? 2026,
      venue: 'ClinicalTrials.gov',
      identifiers: { nct },
      canonical_url: `https://clinicaltrials.gov/study/${nct}`,
      summary,
      structured_fields: {
        nct_id: nct,
        overall_status: p?.statusModule?.overallStatus ?? null,
        phases,
        conditions,
        interventions,
        enrollment: p?.designModule?.enrollmentInfo?.count ?? null,
      },
      sources_matched: ['clinicaltrials_v2'],
    });
  }).filter(Boolean);
  return { provider: 'clinicaltrials_v2', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

async function adapterPubChemAndChembl(query, { signal, request, timeoutMs = 8500 }) {
  const compoundTerm = query.trim().replace(/\b(?:cas|smiles|inchikey|pubchem|chembl|properties|synthesis|mechanism|ic50)\b/gi, ' ').trim() || query.trim();
  const encoded = encodeURIComponent(compoundTerm.split(/\s+/).slice(0, 3).join(' '));

  const pcPropUrl = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/${encoded}/property/MolecularFormula,MolecularWeight,IUPACName,InChIKey,SMILES/JSON`;
  const pcDescUrl = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/${encoded}/description/JSON`;
  const chemblUrl = `https://www.ebi.ac.uk/chembl/api/data/molecule/search.json?q=${encoded}&limit=3`;

  const [pcProp, pcDesc, chembl] = await Promise.all([
    guardedJsonOrTextFetch('pubchem', pcPropUrl, { signal, request, timeoutMs }),
    guardedJsonOrTextFetch('pubchem', pcDescUrl, { signal, request, timeoutMs }),
    guardedJsonOrTextFetch('chembl', chemblUrl, { signal, request, timeoutMs }),
  ]);

  const hits = [];
  const prop = pcProp.ok ? pcProp.payload?.PropertyTable?.Properties?.[0] : null;
  if (prop?.CID) {
    const descList = pcDesc.ok && Array.isArray(pcDesc.payload?.InformationList?.Information)
      ? pcDesc.payload.InformationList.Information
      : [];
    const descEntry = descList.find(d => typeof d?.Description === 'string' && d.Description.length > 30);
    const title = descList.find(d => d?.Title)?.Title ?? prop.IUPACName ?? `PubChem CID ${prop.CID}`;
    const recordYear = parseYear(descEntry?.Date ?? descEntry?.PublicationDate) ?? 2026;
    hits.push(normalizeCanonicalHit({
      kind: 'chemical_compound',
      acquisition_level: 'structured_registry',
      citable: true,
      title: `${title} (CID ${prop.CID})`,
      authors: ['NCBI PubChem'],
      year: recordYear,
      venue: 'PubChem Compound Database',
      canonical_url: `https://pubchem.ncbi.nlm.nih.gov/compound/${prop.CID}`,
      summary: descEntry?.Description ?? `Molecular formula ${prop.MolecularFormula ?? 'N/A'}, MW ${prop.MolecularWeight ?? 'N/A'}, InChIKey ${prop.InChIKey ?? 'N/A'}.`,
      structured_fields: {
        cid: prop.CID,
        molecular_formula: prop.MolecularFormula ?? null,
        molecular_weight: prop.MolecularWeight ?? null,
        iupac_name: prop.IUPACName ?? null,
        inchikey: prop.InChIKey ?? null,
        smiles: prop.SMILES ?? prop.ConnectivitySMILES ?? null,
      },
      sources_matched: ['pubchem'],
    }));
  }

  const molecules = chembl.ok && Array.isArray(chembl.payload?.molecules) ? chembl.payload.molecules.slice(0, 3) : [];
  for (const mol of molecules) {
    const chemblId = mol?.molecule_chembl_id;
    if (!chemblId) continue;
    const name = mol.pref_name || chemblId;
    const props = mol.molecule_properties ?? {};
    hits.push(normalizeCanonicalHit({
      kind: 'chemical_compound',
      acquisition_level: 'structured_registry',
      citable: true,
      title: `${name} (${chemblId})`,
      authors: ['EMBL-EBI ChEMBL'],
      year: parseYear(mol.first_approval) ?? 2026,
      venue: 'ChEMBL Bioactivity Database',
      canonical_url: `https://www.ebi.ac.uk/chembl/compound_report_card/${encodeURIComponent(chemblId)}/`,
      summary: `ChEMBL compound ${chemblId} (${name}): max clinical phase ${mol.max_phase ?? 'N/A'}, molecule type ${mol.molecule_type ?? 'N/A'}, formula ${props.full_molformula ?? 'N/A'}, MW ${props.full_mwt ?? 'N/A'}.`,
      structured_fields: {
        chembl_id: chemblId,
        max_phase: mol.max_phase ?? null,
        first_approval: mol.first_approval ?? null,
        molecular_formula: props.full_molformula ?? null,
        alogp: props.alogp ?? null,
        smiles: mol.molecule_structures?.canonical_smiles ?? null,
        inchikey: mol.molecule_structures?.standard_inchi_key ?? null,
      },
      sources_matched: ['chembl'],
    }));
  }

  return {
    provider: 'pubchem_chembl',
    status: hits.length ? 'completed' : (!pcProp.ok && !chembl.ok ? pcProp.status : 'empty'),
    url: pcProp.url,
    hits,
  };
}

async function adapterIetfRfc(query, { limit = 4, signal, request, timeoutMs }) {
  const hits = [];
  const exactRfc = /\brfc\s*[-#]?\s*(\d{3,5})\b/i.exec(query)?.[1];
  if (exactRfc) {
    const rfcRes = await guardedJsonOrTextFetch('ietf', `https://www.rfc-editor.org/rfc/rfc${exactRfc}.json`, { signal, request, timeoutMs });
    if (rfcRes.ok && rfcRes.payload?.doc_id) {
      const p = rfcRes.payload;
      const num = exactRfc;
      const doi = normalizeDoi(p.doi) ?? `10.17487/rfc${num}`;
      hits.push(normalizeCanonicalHit({
        kind: 'standard_or_policy',
        acquisition_level: p.abstract ? 'bibliographic_abstract' : 'bibliographic_metadata',
        citable: true,
        title: `RFC ${num}: ${p.title ?? ''}`.trim(),
        authors: Array.isArray(p.authors) ? p.authors : [],
        year: parseYear(p.pub_date),
        venue: 'IETF RFC',
        identifiers: { doi },
        canonical_url: `https://www.rfc-editor.org/info/rfc${num}`,
        fulltext_urls: [
          { format: 'html', url: `https://www.rfc-editor.org/rfc/rfc${num}.html`, source: 'ietf' },
          { format: 'txt', url: `https://www.rfc-editor.org/rfc/rfc${num}.txt`, source: 'ietf' },
        ],
        summary: p.abstract ?? '',
        structured_fields: { rfc_number: Number(num), pub_status: p.pub_status ?? null },
        sources_matched: ['ietf'],
      }));
    }
  }

  const term = query.replace(/\b(?:ietf|rfc\s*\d*)\b/gi, ' ').trim();
  if (term && hits.length < limit) {
    const dtUrl = new URL('https://datatracker.ietf.org/api/v1/doc/document/');
    dtUrl.search = new URLSearchParams({
      title__icontains: term.split(/\s+/).slice(0, 3).join(' '),
      type: 'rfc',
      format: 'json',
      limit: String(Math.min(5, limit)),
    });
    const dtRes = await guardedJsonOrTextFetch('ietf', dtUrl.href, { signal, request, timeoutMs });
    const objs = dtRes.ok && Array.isArray(dtRes.payload?.objects) ? dtRes.payload.objects : [];
    for (const obj of objs) {
      const rfcNum = obj?.rfc_number ?? (/^rfc(\d+)$/i.exec(obj?.name ?? '')?.[1] ? Number(/^rfc(\d+)$/i.exec(obj.name)[1]) : null);
      if (!rfcNum || !obj?.title) continue;
      const doi = `10.17487/rfc${rfcNum}`;
      hits.push(normalizeCanonicalHit({
        kind: 'standard_or_policy',
        acquisition_level: obj.abstract ? 'bibliographic_abstract' : 'bibliographic_metadata',
        citable: true,
        title: `RFC ${rfcNum}: ${obj.title}`,
        authors: ['IETF'],
        year: parseYear(obj.time),
        venue: 'IETF RFC',
        identifiers: { doi },
        canonical_url: `https://www.rfc-editor.org/info/rfc${rfcNum}`,
        fulltext_urls: [{ format: 'html', url: `https://www.rfc-editor.org/rfc/rfc${rfcNum}.html`, source: 'ietf' }],
        summary: obj.abstract ?? '',
        structured_fields: { rfc_number: rfcNum, pages: obj.pages ?? null },
        sources_matched: ['ietf'],
      }));
    }
  }
  return { provider: 'ietf', status: hits.length ? 'completed' : 'empty', url: 'https://datatracker.ietf.org/api/v1/doc/document/', hits };
}

async function adapterWorldBank(query, { limit = 4, signal, request, timeoutMs }) {
  const url = new URL('https://search.worldbank.org/api/v2/wds');
  url.search = new URLSearchParams({
    format: 'json',
    qterm: query,
    rows: String(Math.min(6, Math.max(2, limit))),
  });
  const res = await guardedJsonOrTextFetch('worldbank', url.href, { signal, request, timeoutMs });
  if (!res.ok) return { provider: 'worldbank', status: res.status, url: res.url, hits: [] };

  const docsObj = res.payload?.documents && typeof res.payload.documents === 'object' ? res.payload.documents : {};
  const hits = [];
  for (const [key, doc] of Object.entries(docsObj)) {
    if (key === 'facets' || !doc || typeof doc !== 'object') continue;
    const title = doc.display_title ?? doc.title;
    const docUrl = typeof doc.url === 'string' && isSafePublicUrl(doc.url) ? doc.url : '';
    const doi = normalizeDoi(doc.doi);
    if (typeof title !== 'string' || !title.trim() || (!docUrl && !doi)) continue;
    const authors = doc.authors && typeof doc.authors === 'object'
      ? Object.values(doc.authors).map(a => a?.author).filter(Boolean)
      : ['World Bank'];
    const abstract = doc.abstracts?.['cdata!'] ?? '';
    const fulltextUrls = [];
    if (typeof doc.pdfurl === 'string' && isSafePublicUrl(doc.pdfurl)) {
      fulltextUrls.push({ format: 'pdf', url: doc.pdfurl, source: 'worldbank' });
    }
    hits.push(normalizeCanonicalHit({
      kind: 'standard_or_policy',
      acquisition_level: abstract ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      title,
      authors: authors.length ? authors : ['World Bank'],
      year: parseYear(doc.docdt),
      venue: doc.colti ?? 'World Bank Publications',
      identifiers: { doi },
      canonical_url: doi ? `https://doi.org/${doi}` : docUrl,
      fulltext_urls: fulltextUrls,
      summary: typeof abstract === 'string' ? abstract : '',
      sources_matched: ['worldbank'],
    }));
  }
  return { provider: 'worldbank', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

async function harvestMediaWikiSeedIdentifiers(query, { signal, request, timeoutMs = 2500 }) {
  const searchUrl = new URL('https://en.wikipedia.org/w/api.php');
  searchUrl.search = new URLSearchParams({
    action: 'query',
    list: 'search',
    srsearch: query,
    srlimit: '1',
    format: 'json',
  });
  const sRes = await guardedJsonOrTextFetch('mediawiki_seed', searchUrl.href, { signal, request, timeoutMs });
  if (!sRes.ok) return { status: sRes.status, dois: [], pmids: [], rfcs: [] };
  const pageTitle = sRes.payload?.query?.search?.[0]?.title;
  if (!pageTitle) return { status: 'empty', dois: [], pmids: [], rfcs: [] };

  const parseUrl = new URL('https://en.wikipedia.org/w/api.php');
  parseUrl.search = new URLSearchParams({
    action: 'parse',
    page: pageTitle,
    prop: 'externallinks',
    format: 'json',
  });
  const pRes = await guardedJsonOrTextFetch('mediawiki_seed', parseUrl.href, { signal, request, timeoutMs });
  if (!pRes.ok) return { status: pRes.status, dois: [], pmids: [], rfcs: [] };

  const links = Array.isArray(pRes.payload?.parse?.externallinks) ? pRes.payload.parse.externallinks : [];
  const dois = new Set();
  const pmids = new Set();
  const rfcs = new Set();

  for (const rawLink of links) {
    if (typeof rawLink !== 'string' || isWikipediaOrBlockedSource(rawLink)) continue;
    let decoded = rawLink;
    try { decoded = decodeURIComponent(rawLink); } catch {}
    const doiMatch = decoded.match(/\b(10\.\d{4,9}\/[a-z0-9._;()/:+-]+)\b/i);
    if (doiMatch) {
      const d = normalizeDoi(doiMatch[1]);
      if (d) dois.add(d);
    }
    const pmidMatch = decoded.match(/pubmed\.ncbi\.nlm\.nih\.gov\/([1-9]\d{0,8})\b/i);
    if (pmidMatch) pmids.add(pmidMatch[1]);
    const rfcMatch = decoded.match(/rfc-editor\.org\/(?:rfc|info)\/rfc(\d{3,5})\b/i);
    if (rfcMatch) rfcs.add(rfcMatch[1]);
    if (dois.size >= 6 && pmids.size >= 4) break;
  }

  return {
    status: 'completed',
    dois: [...dois].slice(0, 5),
    pmids: [...pmids].slice(0, 4),
    rfcs: [...rfcs].slice(0, 2),
  };
}

async function adapterParallelMcp(query, { mode = 'auto', limit = 6, signal, request, timeoutMs }) {
  const isWebMode = mode === 'web_discovery';
  const res = await discoverParallelWeb(query, {
    mode,
    ...(isWebMode ? {
      objective: `Find authoritative primary government, regulatory, standards, technical monograph, statistical dataset, institutional whitepaper, and official release pages for: ${query}. Exclude encyclopedias, blogs, forums, Zhihu, CSDN, and social media.`,
      searchQueries: [query],
    } : {}),
    maxResults: Math.min(8, limit),
    allowPaid: false,
    signal,
    request,
    timeoutMs,
  });
  const hits = (res.results ?? [])
    .filter(item => item?.url && !isWikipediaOrBlockedSource(item.url))
    .map(item => normalizeCanonicalHit({
      kind: 'web_discovery',
      acquisition_level: 'discovery_only',
      citable: false,
      title: item.title,
      authors: [],
      year: item.year,
      venue: null,
      identifiers: item.identifiers,
      canonical_url: item.url,
      summary: item.excerpt ?? '',
      sources_matched: ['parallel_mcp'],
    }));
  return { provider: 'parallel_mcp', status: res.status, url: 'https://mcp.parallel.ai/mcp', hits };
}

async function adapterParallelPaid(query, { mode = 'auto', limit = 8, parallelApiKey = '', pairedWithExa = false, signal, request, timeoutMs = 9000 }) {
  const endpoint = 'https://api.parallel.ai/v1/search';
  if (!parallelApiKey) return { provider: 'parallel_paid', status: 'parallel_paid_missing_key', url: endpoint, hits: [] };

  const slot = acquireProviderSlot('parallel_paid', { maxWaitMs: 35 });
  if (!slot.allowed) {
    return {
      provider: 'parallel_paid',
      status: slot.status,
      url: endpoint,
      hits: [],
      ...(slot.retry_after_ms ? { retry_after_ms: slot.retry_after_ms } : {}),
    };
  }
  const isWebMode = mode === 'web_discovery';
  const parallelSearchMode = 'basic';
  const res = await discoverParallelWeb(query, {
    mode,
    searchMode: parallelSearchMode,
    ...(isWebMode ? {
      objective: `Find authoritative primary government, regulatory, standards, technical monograph, statistical dataset, institutional whitepaper, and official release pages for: ${query}. Exclude encyclopedias, blogs, forums, Zhihu, CSDN, and social media.`,
      searchQueries: [query],
    } : {}),
    maxResults: Math.min(10, Math.max(8, Number(limit) || 8)),
    apiKey: parallelApiKey,
    allowPaid: true,
    fallbackToMcp: false,
    signal,
    request,
    timeoutMs: Math.min(9000, Math.max(1000, timeoutMs)),
  });

  if (res.http_status) {
    recordProviderHttpOutcome('parallel_paid', { ok: false, status: res.http_status, headers: null }, '');
  } else if (res.status === 'parallel_paid_timeout') {
    recordProviderTimeout('parallel_paid');
  } else if (res.status === 'parallel_paid_network_error') {
    recordProviderNetworkError('parallel_paid');
  } else if (res.status === 'completed' || res.status === 'empty') {
    recordProviderHttpOutcome('parallel_paid', { ok: true, status: 200, headers: null }, '');
  }

  if (res.status !== 'completed' || !Array.isArray(res.results)) {
    return {
      provider: 'parallel_paid',
      status: res.status || 'empty',
      url: endpoint,
      hits: [],
      ...(res.retry_after_ms ? { retry_after_ms: res.retry_after_ms } : {}),
    };
  }

  const hits = [];
  for (const item of res.results) {
    if (!item?.url || !isSafePublicUrl(item.url) || isWikipediaOrBlockedSource(item.url)) continue;
    const cleanSummary = String(item.excerpt ?? '').replace(/\s+/g, ' ').trim().slice(0, 3200);
    const ids = item.identifiers ?? extractEmbeddedIdentifiers(item.url, `${item.title}\n${cleanSummary.slice(0, 1500)}`);
    const normalizedDoi = normalizeDoi(ids.doi);
    const hasScholarlyId = Boolean(normalizedDoi || ids.pmid || ids.pmcid || ids.arxiv);
    const isPatentUrl = /patent|espacenet|uspto|wipo|cnipa|lens\.org\/patent/i.test(`${item.url} ${item.title}`);
    const kind = mode === 'patents_standards'
      ? (isPatentUrl ? 'patent' : 'standard_or_policy')
      : (hasScholarlyId ? 'scholarly_work' : 'standard_or_policy');
    const substantive = cleanSummary.length >= 200;
    hits.push(normalizeCanonicalHit({
      kind,
      acquisition_level: substantive ? 'bibliographic_abstract' : 'discovery_only',
      citable: substantive,
      title: item.title,
      authors: [],
      year: item.year ?? null,
      venue: null,
      identifiers: { ...ids, doi: normalizedDoi },
      canonical_url: item.url,
      fulltext_urls: [{ format: /\.pdf(?:$|[?#])/i.test(item.url) ? 'pdf' : 'landing', url: item.url, source: 'parallel_paid' }],
      summary: cleanSummary,
      sources_matched: ['parallel_paid'],
    }));
    if (hits.length >= limit) break;
  }
  return { provider: 'parallel_paid', status: hits.length ? 'completed' : 'empty', url: endpoint, hits };
}

async function adapterExaMcp(query, { mode = 'auto', limit = 5, signal, request, timeoutMs }) {
  const endpoint = 'https://mcp.exa.ai/mcp';
  const isWebMode = mode === 'web_discovery';
  const targetDomains = academicDomainsForMode(mode);
  const domainListText = targetDomains.slice(0, 10).join(', ');
  const scopedQuery = isWebMode
    ? query
    : `${query} (peer-reviewed paper DOI or official primary source: ${targetDomains.slice(0, 4).join(' OR ')})`;
  const objective = isWebMode
    ? `Find authoritative primary government, regulatory, standards, official technical monograph, statistical dataset, institutional report, and primary news/release sources for: ${query}. Exclude Wikipedia, Zhihu, CSDN, Baidu, Medium, Reddit, Quora, and non-authoritative UGC blogs.`
    : `Rank peer-reviewed academic journal articles (with DOIs/PMIDs/arXiv IDs), preprints, and authoritative primary standards/registries from (${domainListText}) first for: ${query}. Exclude Wikipedia, Zhihu, CSDN, Baidu, Medium, Reddit, Quora, ResearchGate login walls, and non-authoritative blogs.`;
  const res = await guardedJsonOrTextFetch('exa_mcp', endpoint, {
    method: 'POST',
    signal,
    request,
    timeoutMs,
    maxBytes: 450 * 1024,
    parseJson: false,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'web_search_exa',
        arguments: {
          query: scopedQuery.slice(0, 1000),
          objective,
          numResults: Math.min(6, Math.max(3, limit)),
        },
      },
    }),
  });
  if (!res.ok) return { provider: 'exa_mcp', status: res.status, url: endpoint, hits: [] };

  const frames = parseParallelMcpMessages(res.text);
  const envelope = frames.find(f => f?.id === 1) ?? frames[0];
  if (envelope?.error || envelope?.result?.isError) {
    return { provider: 'exa_mcp', status: 'exa_mcp_rpc_error', url: endpoint, hits: [] };
  }

  const blocks = (envelope?.result?.content ?? [])
    .filter(b => b && (!b.type || b.type === 'text') && typeof b.text === 'string')
    .map(b => b.text);

  const hits = [];
  for (const block of blocks) {
    for (const part of block.split(/(?:^|\n)Title:\s+/).filter(Boolean)) {
      const title = part.split('\n', 1)[0]?.trim();
      const rawUrl = part.match(/^URL:\s+(https?:\/\/[^\s]+)/m)?.[1] ?? '';
      if (!title || !isSafePublicUrl(rawUrl) || isWikipediaOrBlockedSource(rawUrl)) continue;
      const pubDate = part.match(/^Published:\s+([^\n]+)/m)?.[1]?.trim() ?? '';
      const excerpt = part.split(/\n(?:Highlights|Text):/i).slice(1).join(' ').trim().slice(0, 1800);
      const ids = extractEmbeddedIdentifiers(rawUrl, `${title}\n${excerpt}`);
      hits.push(normalizeCanonicalHit({
        kind: 'web_discovery',
        acquisition_level: 'discovery_only',
        citable: false,
        title,
        authors: [],
        year: parseYear(pubDate),
        venue: null,
        identifiers: ids,
        canonical_url: rawUrl,
        summary: excerpt,
        sources_matched: ['exa_mcp'],
      }));
      if (hits.length >= limit) break;
    }
  }
  return { provider: 'exa_mcp', status: hits.length ? 'completed' : 'empty', url: endpoint, hits };
}

function adapterExaMcpUrl() {
  return 'https://mcp.exa.ai/mcp';
}

async function adapterExaPaid(query, { mode = 'auto', limit = 6, from, to, exaApiKey = '', exaKeyCooldownMs = 25000, signal, request, timeoutMs = 12000 }) {
  const endpoint = 'https://api.exa.ai/search';
  const exaPool = parseOrderedKeyPool(exaApiKey);
  if (!exaPool.length) return { provider: 'exa_paid', status: 'exa_missing_api_key', url: endpoint, hits: [] };

  const slot = acquireProviderSlot('exa_paid', { maxWaitMs: 35 });
  if (!slot.allowed) {
    return {
      provider: 'exa_paid',
      status: slot.status,
      url: endpoint,
      hits: [],
      ...(slot.retry_after_ms ? { retry_after_ms: slot.retry_after_ms } : {}),
    };
  }

  let exaRes = null;
  const maxKeyAttempts = Math.min(exaPool.length, 3);
  for (let attempt = 0; attempt < maxKeyAttempts; attempt++) {
    const picked = pickPriorityExaKey(exaPool);
    if (!picked.key) {
      if (picked.allDisabled) {
        recordProviderHttpOutcome('exa_paid', { ok: false, status: 402, headers: null }, '');
        return { provider: 'exa_paid', status: 'circuit_quota_open', url: endpoint, hits: [] };
      }
      return {
        provider: 'exa_paid',
        status: 'circuit_transient_cooldown',
        url: endpoint,
        hits: [],
        ...(picked.minWaitMs ? { retry_after_ms: picked.minWaitMs } : {}),
      };
    }

    const hasBackupExaKey = exaPool.some(k => k !== picked.key && !exaPriorityKeyStates.disabled.has(k));
    exaRes = await searchExaRich(query, {
      apiKey: picked.key,
      mode,
      type: 'auto',
      limit: Math.min(10, Math.max(8, Number(limit) || 8)),
      from,
      to,
      maxTextChars: 4500,
      allowTransient402Retry: !hasBackupExaKey,
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(Math.min(14000, Math.max(6000, timeoutMs)))]),
      request,
    });

    if (exaRes.transient_402) {
      const cdMs = exaRes.retry_after_ms || (process.env.BEAR_EXA_402_COOLDOWN_MS !== undefined ? Math.max(10, Number(process.env.BEAR_EXA_402_COOLDOWN_MS) || 12000) : 12000);
      exaPriorityKeyStates.cooldownUntil.set(picked.key, Date.now() + cdMs);
      cooldownExaKey(picked.key, cdMs);
      const nextAvailable = pickPriorityExaKey(exaPool);
      if (nextAvailable.key && nextAvailable.key !== picked.key && attempt + 1 < maxKeyAttempts && !signal?.aborted) {
        clearExaCircuitOnly();
        continue;
      }
      recordProviderHttpOutcome('exa_paid', { ok: false, status: 402, headers: null }, '');
      break;
    }

    // Only disable picked.key when THIS slot actually received HTTP 401/402/403 (never on global exa_circuit_open!)
    const isSlotAuthOrQuota = [401, 402, 403].includes(exaRes.http_status) && exaRes.status !== 'exa_circuit_open';
    if (isSlotAuthOrQuota) {
      exaPriorityKeyStates.disabled.add(picked.key);
      disableExaKey(picked.key);
      const nextAvailable = pickPriorityExaKey(exaPool);
      if (nextAvailable.key && attempt + 1 < maxKeyAttempts && !signal?.aborted) {
        clearExaCircuitOnly();
        continue;
      }
      recordProviderHttpOutcome('exa_paid', { ok: false, status: exaRes.http_status || 402, headers: null }, '');
      break;
    }
    if (exaRes.status === 'exa_circuit_open') {
      const nextAvailable = pickPriorityExaKey(exaPool);
      if (nextAvailable.key && attempt + 1 < maxKeyAttempts && !signal?.aborted) {
        clearExaCircuitOnly();
        continue;
      }
      recordProviderHttpOutcome('exa_paid', { ok: false, status: exaRes.http_status || 402, headers: null }, '');
      break;
    }

    if (exaRes.http_status === 429) {
      const cdMs = Math.max(50, Number(exaKeyCooldownMs) || 25000);
      exaPriorityKeyStates.cooldownUntil.set(picked.key, Date.now() + cdMs);
      cooldownExaKey(picked.key, cdMs);
      const nextAvailable = pickPriorityExaKey(exaPool);
      if (nextAvailable.key && attempt + 1 < maxKeyAttempts && !signal?.aborted) {
        continue;
      }
      recordProviderHttpOutcome('exa_paid', { ok: false, status: 429, headers: null }, '');
      break;
    }

    if (exaRes.http_status) {
      recordProviderHttpOutcome('exa_paid', { ok: false, status: exaRes.http_status, headers: null }, '');
    } else if (exaRes.status === 'exa_timeout') {
      recordProviderTimeout('exa_paid');
    } else if (exaRes.status === 'exa_request_failed') {
      recordProviderNetworkError('exa_paid');
    } else if (exaRes.status === 'completed' || exaRes.status === 'empty') {
      recordProviderHttpOutcome('exa_paid', { ok: true, status: 200, headers: null }, '');
    }
    break;
  }

  if (!exaRes || exaRes.status !== 'completed' || !Array.isArray(exaRes.results)) {
    return { provider: 'exa_paid', status: exaRes?.status || 'empty', url: endpoint, hits: [] };
  }

  const hits = [];
  for (const item of exaRes.results) {
    if (!item?.url || !isSafePublicUrl(item.url) || isWikipediaOrBlockedSource(item.url)) continue;
    const rawBody = (item.text && item.text.length >= 200 ? item.text : (item.highlights?.join(' ') || item.text || '')).trim();
    const cleanSummary = rawBody.replace(/\s+/g, ' ').trim().slice(0, 4200);
    const ids = extractEmbeddedIdentifiers(item.url, `${item.title}\n${cleanSummary.slice(0, 1500)}`);
    const normalizedExaDoi = normalizeDoi(ids.doi);
    const hasScholarlyId = Boolean(normalizedExaDoi || ids.pmid || ids.pmcid || ids.arxiv);
    const isPatentUrl = /patent|espacenet|uspto|wipo|cnipa|lens\.org\/patent/i.test(`${item.url} ${item.title}`);
    const kind = mode === 'patents_standards'
      ? (isPatentUrl ? 'patent' : 'standard_or_policy')
      : (hasScholarlyId ? 'scholarly_work' : 'standard_or_policy');
    const substantive = cleanSummary.length >= 200;
    hits.push(normalizeCanonicalHit({
      kind,
      acquisition_level: substantive ? 'bibliographic_abstract' : 'discovery_only',
      citable: substantive,
      title: item.title,
      authors: item.author ? [item.author] : [],
      year: parseYear(item.publishedDate),
      venue: null,
      identifiers: { ...ids, doi: normalizedExaDoi },
      canonical_url: item.url,
      fulltext_urls: [{ format: /\.pdf(?:$|[?#])/i.test(item.url) ? 'pdf' : 'landing', url: item.url, source: 'exa_paid' }],
      summary: cleanSummary,
      sources_matched: ['exa_paid'],
    }));
    if (hits.length >= limit) break;
  }
  return { provider: 'exa_paid', status: hits.length ? 'completed' : 'empty', url: endpoint, hits };
}

async function adapterBohrPaid(query, ctx) {
  const bohr = ctx.bohr ?? {};
  const apiKey = String(ctx.bohrApiKey ?? '').trim();
  const slot = acquireProviderSlot('bohr_paid', { maxWaitMs: 35 });
  if (!slot.allowed) {
    return {
      provider: 'bohr_paid',
      status: slot.status,
      url: bohr.baseUrl || 'https://open.bohrium.com/openapi/v4/paper_search',
      hits: [],
      ...(slot.retry_after_ms ? { retry_after_ms: slot.retry_after_ms } : {}),
    };
  }
  const res = await searchBohr(query, {
    apiKey,
    depth: ctx.depth,
    evidenceGap: Boolean(ctx.evidenceGap),
    mode: bohr.mode,
    preference: bohr.preference,
    paymentSource: bohr.paymentSource,
    maxSearchesPerRun: bohr.maxSearchesPerRun,
    pollTimeoutMs: bohr.timeoutMs ?? Math.max(15000, ctx.timeoutMs || 180000),
    pollIntervalMs: bohr.pollIntervalMs,
    baseUrl: bohr.baseUrl,
    transport: bohr.transport,
    bohrBinary: bohr.bohrBinary,
    trustedHostOnly: Boolean(bohr.trustedHostOnly),
    stateRoot: ctx.stateRoot,
    runScope: ctx.runScope,
    limit: Math.min(25, Math.max(8, Number(ctx.limit) || 12)),
    signal: ctx.signal,
    request: ctx.request,
  });
  if (res.status === 'auth_failed' || res.status === 'quota_exhausted') {
    recordProviderHttpOutcome('bohr_paid', { ok: false, status: res.http_status || (res.status === 'auth_failed' ? 401 : 402), headers: null }, '');
  } else if (res.status === 'bohr_timeout') {
    if (res.reason_code !== 'bohr_poll_timeout') {
      recordProviderTimeout('bohr_paid');
    }
  } else if (res.status === 'bohr_network_error') {
    recordProviderNetworkError('bohr_paid');
  } else if (res.status === 'completed' || res.status === 'empty') {
    recordProviderHttpOutcome('bohr_paid', { ok: true, status: 200, headers: null }, '');
  }
  const hits = (res.hits ?? []).map(item => normalizeCanonicalHit(item));
  return {
    provider: 'bohr_paid',
    status: res.status,
    ...(res.reason_code ? { reason_code: res.reason_code } : {}),
    ...(res.error_detail ? { error_detail: String(res.error_detail).slice(0, 300) } : {}),
    ...(res.http_status ? { http_status: res.http_status } : {}),
    ...(res.task_id ? { task_id: String(res.task_id).slice(0, 80) } : {}),
    url: res.url,
    hits,
  };
}

async function adapterGooglePatents(query, { limit = 6, signal, request, timeoutMs = 4500 } = {}) {
  const cleaned = String(query ?? '')
    .replace(/["“”'‘’`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, 8)
    .join('+');
  if (!cleaned) {
    return { provider: 'google_patents', status: 'empty', url: 'https://patents.google.com/xhr/query', hits: [] };
  }
  const url = `https://patents.google.com/xhr/query?url=${encodeURIComponent(`q=${cleaned}`)}`;
  const res = await guardedJsonOrTextFetch('google_patents', url, {
    signal,
    request,
    timeoutMs: Math.min(4500, timeoutMs),
  });
  if (!res.ok) return { provider: 'google_patents', status: res.status, url: res.url, hits: [] };

  const clusters = Array.isArray(res.payload?.results?.cluster) ? res.payload.results.cluster : [];
  const hits = [];
  for (const cl of clusters) {
    for (const item of (Array.isArray(cl?.result) ? cl.result : [])) {
      const pat = item?.patent;
      if (!pat || typeof pat !== 'object') continue;
      const pubNum = String(pat.publication_number ?? '').trim()
        || (/patent\/([A-Z]{2}[A-Z0-9]+)/i.exec(String(item.id ?? ''))?.[1] ?? '');
      const title = stripXmlTags(String(pat.title ?? ''));
      if (!pubNum || !title) continue;
      const snippet = stripXmlTags(String(pat.snippet ?? ''));
      const assignee = stripXmlTags(String(pat.assignee ?? ''));
      const pubDate = pat.publication_date ?? '';
      hits.push(normalizeCanonicalHit({
        kind: 'patent',
        acquisition_level: snippet.length >= 60 ? 'bibliographic_abstract' : 'bibliographic_metadata',
        citable: true,
        title: `${pubNum}: ${title}`,
        authors: assignee ? [assignee] : [],
        year: parseYear(pubDate),
        venue: 'Google Patents',
        identifiers: {},
        canonical_url: `https://patents.google.com/patent/${encodeURIComponent(pubNum)}/en`,
        summary: snippet,
        structured_fields: { patent_id: pubNum, assignee: assignee || null },
        sources_matched: ['google_patents'],
      }));
      if (hits.length >= limit) break;
    }
    if (hits.length >= limit) break;
  }
  return { provider: 'google_patents', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

// ============================================================================
// Open-Access Link Enrichment (Unpaywall + Deterministic PMC/ar5iv)
// ============================================================================

export async function enrichOpenAccessLinks(doisOrHits, {
  signal,
  request = fetch,
  timeoutMs = 7000,
  openalexApiKey = process.env.OPENALEX_API_KEYS?.trim() || process.env.OPENALEX_API_KEY?.trim() || '',
  s2ApiKey = process.env.S2_API_KEYS?.trim() || process.env.S2_API_KEY?.trim() || '',
  contactEmail = '',
  allowedProviders = null,
} = {}) {
  const allowSet = Array.isArray(allowedProviders) ? new Set(allowedProviders) : null;
  const canUse = p => !allowSet || allowSet.has(p);
  if (!Array.isArray(doisOrHits) || !doisOrHits.length) {
    return { ok: true, status: 'empty', enriched_count: 0, links_by_doi: {}, results: [], diagnostics: [] };
  }
  const inputIsHits = typeof doisOrHits[0] === 'object' && doisOrHits[0] !== null;
  const rawDois = inputIsHits
    ? doisOrHits.map(h => h?.identifiers?.doi ?? h?.doi)
    : doisOrHits;
  const uniqueDois = [...new Set(rawDois.map(normalizeDoi).filter(Boolean))].slice(0, 16);

  const linksByDoi = {};
  const diagnostics = [];
  const pushLinksForDoi = (doi, extraUrls) => {
    if (!doi || !Array.isArray(extraUrls) || !extraUrls.length) return;
    const cur = linksByDoi[doi] ?? [];
    const seen = new Set(cur.map(u => u.url));
    for (const entry of extraUrls) {
      if (!entry?.url || seen.has(entry.url)) continue;
      seen.add(entry.url);
      cur.push(entry);
    }
    linksByDoi[doi] = cur;
  };

  // Tier 1: Paid OpenAlex batch DOI lookup (harvests locations + ids.pmcid/arxiv first when authorized)
  if (openalexApiKey && canUse('openalex') && uniqueDois.length && !signal?.aborted) {
    try {
      const oaHits = await lookupOpenAlexDois(uniqueDois, { openalexApiKey, contactEmail, signal, request, timeoutMs });
      for (const h of oaHits) {
        const d = h?.identifiers?.doi;
        if (d && Array.isArray(h.fulltext_urls) && h.fulltext_urls.length) {
          pushLinksForDoi(d, h.fulltext_urls);
        }
      }
      diagnostics.push({ provider: 'openalex_lookup', doi_count: uniqueDois.length, matched: oaHits.length });
    } catch {}
  }

  // Tier 2: Polite-email Unpaywall for DOIs still lacking a direct PDF link
  const unpaywallEmail = politeContactEmail(contactEmail);
  const doisNeedingUnpaywall = (!allowSet || allowSet.has('unpaywall'))
    ? uniqueDois.filter(d => !(linksByDoi[d] ?? []).some(u => u.format === 'pdf'))
    : [];
  for (let i = 0; unpaywallEmail && i < doisNeedingUnpaywall.length && !signal?.aborted; i += 4) {
    const batch = doisNeedingUnpaywall.slice(i, i + 4);
    const settled = await Promise.allSettled(batch.map(async doi => {
      const encoded = doi.split('/').map(encodeURIComponent).join('/');
      const url = `https://api.unpaywall.org/v2/${encoded}?email=${encodeURIComponent(unpaywallEmail)}`;
      const res = await guardedJsonOrTextFetch('unpaywall', url, { signal, request, timeoutMs });
      diagnostics.push({ provider: 'unpaywall', doi, status: res.status, url: sanitizeDiagnosticUrl(res.url) });
      if (!res.ok || !res.payload) return { doi, urls: [] };
      const locs = [
        res.payload.best_oa_location,
        ...(Array.isArray(res.payload.oa_locations) ? res.payload.oa_locations.slice(0, 2) : []),
      ].filter(Boolean);
      const urls = [];
      for (const loc of locs) {
        if (loc.url_for_pdf && isSafePublicUrl(loc.url_for_pdf)) {
          urls.push({ format: 'pdf', url: sanitizeDiagnosticUrl(loc.url_for_pdf), source: 'unpaywall' });
        }
        if (loc.url && isSafePublicUrl(loc.url)) {
          urls.push({ format: loc.url.toLowerCase().endsWith('.pdf') ? 'pdf' : 'landing', url: sanitizeDiagnosticUrl(loc.url), source: 'unpaywall' });
        }
      }
      return { doi, urls };
    }));

    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) {
        pushLinksForDoi(item.value.doi, item.value.urls);
      }
    }
  }

  // Tier 3: Free keyless NCBI PMC ID Converter batch fallback for DOIs still lacking OA links
  const doisWithoutOa = uniqueDois.filter(d => !(linksByDoi[d] ?? []).length);
  if ((canUse('ncbi_eutils') || canUse('pubmed')) && doisWithoutOa.length > 0 && !signal?.aborted) {
    try {
      const idConvUrl = new URL('https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/');
      idConvUrl.search = new URLSearchParams({
        ids: doisWithoutOa.join(','),
        format: 'json',
        tool: 'bear_harness',
        ...(unpaywallEmail ? { email: unpaywallEmail } : {}),
      });
      const convRes = await guardedJsonOrTextFetch('ncbi_eutils', idConvUrl.href, {
        signal,
        request,
        timeoutMs: Math.min(5000, timeoutMs),
      });
      if (convRes.ok && Array.isArray(convRes.payload?.records)) {
        for (const rec of convRes.payload.records) {
          const d = normalizeDoi(rec?.doi);
          const pmc = normalizePmcid(rec?.pmcid);
          if (d && pmc) {
            pushLinksForDoi(d, [
              { format: 'xml', url: `https://www.ebi.ac.uk/europepmc/webservices/rest/${pmc}/fullTextXML`, source: 'ncbi_idconv' },
              { format: 'landing', url: `https://europepmc.org/articles/${pmc}`, source: 'ncbi_idconv' },
            ]);
          }
        }
      }
    } catch {}
  }

  // Tier 3b: S2 batch DOI lookup for DOIs still lacking OA links
  const doisNeedingS2Oa = uniqueDois.filter(d => !(linksByDoi[d] ?? []).length);
  if (s2ApiKey && canUse('s2_lookup') && doisNeedingS2Oa.length > 0 && !signal?.aborted) {
    try {
      const s2Hits = await lookupSemanticScholarDois(doisNeedingS2Oa, {
        s2ApiKey,
        signal,
        request,
        timeoutMs: Math.min(6000, timeoutMs),
      });
      for (const h of s2Hits) {
        const d = h?.identifiers?.doi;
        if (d && Array.isArray(h.fulltext_urls) && h.fulltext_urls.length) {
          pushLinksForDoi(d, h.fulltext_urls);
        }
      }
      diagnostics.push({ provider: 's2_lookup', doi_count: doisNeedingS2Oa.length, matched: s2Hits.length });
    } catch {}
  }

  let enrichedCount = 0;
  if (inputIsHits) {
    const updatedHits = doisOrHits.map((hit, idx) => {
      const norm = normalizeCanonicalHit(hit, idx + 1);
      const extra = norm.identifiers.doi ? (linksByDoi[norm.identifiers.doi] ?? []) : [];
      if (!extra.length) return norm;
      enrichedCount += 1;
      const matchedOaSources = extra.map(u => {
        const s = String(u?.source || '');
        if (s === 'ncbi_idconv') return 'ncbi_eutils';
        if (s === 's2') return 's2_lookup';
        return s;
      }).filter(Boolean);
      return normalizeCanonicalHit({
        ...norm,
        fulltext_urls: [...norm.fulltext_urls, ...extra],
        sources_matched: [...new Set([...norm.sources_matched, ...matchedOaSources])],
      }, idx + 1);
    });
    return sanitizeOutputPayload({
      ok: true,
      status: 'completed',
      enriched_count: enrichedCount,
      links_by_doi: linksByDoi,
      results: updatedHits,
      diagnostics,
    });
  }

  const results = uniqueDois.map(doi => {
    const urls = linksByDoi[doi] ?? [];
    if (urls.length) enrichedCount += 1;
    return { doi, fulltext_urls: urls };
  });
  return sanitizeOutputPayload({
    ok: true,
    status: 'completed',
    enriched_count: enrichedCount,
    links_by_doi: linksByDoi,
    results,
    diagnostics,
  });
}

// ============================================================================
// Domain / Intent Router & Unified Federated Search Entry Point
// ============================================================================

export const RETRIEVAL_DEPTHS = Object.freeze(['quick', 'standard', 'deep']);
export const CLAIM_SCOPES = Object.freeze(['fulltext', 'abstract', 'structured_registry', 'metadata_only', 'discovery_only']);

const DEPTH_POLICY = Object.freeze({
  quick: { variants: 2, initial_providers: 2, max_rounds: 1, batch_size: 1 },
  standard: { variants: 3, initial_providers: 3, max_rounds: 2, batch_size: 2 },
  deep: { variants: 4, initial_providers: 4, max_rounds: 3, batch_size: 3 },
});

// Bounded, deterministic CJK -> English concept expansion. This is deliberately
// not a model call: it preserves the original query and never invents a source.
const CJK_CONCEPT_EXPANSIONS = Object.freeze([
  ['固态电解质', 'solid state electrolyte'], ['固体氧化物燃料电池', 'solid oxide fuel cell'],
  ['锂离子电池', 'lithium ion battery'], ['钠离子电池', 'sodium ion battery'],
  ['正极材料', 'cathode material'], ['负极材料', 'anode material'],
  ['离子导电', 'ionic conductivity'], ['电导率', 'conductivity'], ['电解质', 'electrolyte'],
  ['界面', 'interface'], ['机制', 'mechanism'], ['机理', 'mechanism'], ['稳定性', 'stability'],
  ['电催化', 'electrocatalysis'], ['钙钛矿', 'perovskite'], ['光伏', 'photovoltaic'],
  ['太阳能电池', 'solar cell'], ['蛋白质', 'protein'], ['基因编辑', 'gene editing'],
  ['基因', 'gene'], ['肿瘤', 'tumor'], ['癌症', 'cancer'], ['免疫治疗', 'immunotherapy'],
  ['临床试验', 'clinical trial'], ['随机对照', 'randomized controlled'], ['系统综述', 'systematic review'],
  ['荟萃分析', 'meta analysis'], ['元分析', 'meta analysis'], ['队列', 'cohort'],
  ['生物标志物', 'biomarker'], ['微生物组', 'microbiome'], ['催化', 'catalysis'],
  ['电池', 'battery'], ['储能', 'energy storage'], ['电化学', 'electrochemical'],
  ['机器学习', 'machine learning'], ['深度学习', 'deep learning'], ['大语言模型', 'large language model'],
  ['人工智能', 'artificial intelligence'], ['神经网络', 'neural network'], ['碳排放', 'carbon emissions'],
  ['政策评估', 'policy evaluation'], ['双重差分', 'difference in differences'],
  ['工具变量', 'instrumental variable'], ['断点回归', 'regression discontinuity'],
  ['密度泛函', 'density functional theory'], ['第一性原理', 'first principles'],
  ['生命周期', 'life cycle'], ['光催化', 'photocatalysis'], ['水分解', 'water splitting'],
  ['二氧化碳', 'carbon dioxide'], ['联邦学习', 'federated learning'], ['检索增强', 'retrieval augmented'],
  ['强化学习', 'reinforcement learning'], ['迁移学习', 'transfer learning'],
  ['自监督', 'self supervised'], ['多模态', 'multimodal'], ['自动驾驶', 'autonomous driving'],
  ['计算机视觉', 'computer vision'], ['自然语言', 'natural language'], ['量子计算', 'quantum computing'],
  ['量子比特', 'qubit'], ['暗物质', 'dark matter'], ['暗能量', 'dark energy'],
  ['超导', 'superconductivity'], ['集成电路', 'integrated circuit'], ['区块链', 'blockchain'],
  ['边缘计算', 'edge computing'], ['云计算', 'cloud computing'], ['公共关系', 'public relations'],
  ['公共卫生', 'public health'], ['心血管', 'cardiovascular'], ['流行病', 'epidemiology'],
  ['新陈代谢', 'metabolism'], ['代谢', 'metabolism'], ['细胞', 'cell'], ['小鼠', 'mouse'],
  ['患者', 'patients'], ['儿童', 'children'], ['疫苗', 'vaccine'], ['病毒', 'virus'],
  ['细菌', 'bacteria'], ['真菌', 'fungus'], ['寄生虫', 'parasite'], ['传感器', 'sensor'],
  ['质谱', 'mass spectrometry'], ['核磁', 'NMR'], ['衍射', 'diffraction'],
  ['半导体', 'semiconductor'], ['复合材料', 'composite'], ['聚合物', 'polymer'],
  ['分离', 'separation'], ['吸附', 'adsorption'], ['提取', 'extraction'], ['纯化', 'purification'],
  ['选择性', 'selectivity'], ['效率', 'efficiency'], ['反应', 'reaction'], ['通路', 'pathway'],
  ['表达', 'expression'], ['诊断', 'diagnosis'], ['治疗', 'treatment'], ['风险', 'risk'],
  ['影响', 'effect'], ['比较', 'comparison'], ['对比', 'comparison'], ['综述', 'review'],
  ['研究', 'research'], ['进展', 'advances'], ['挑战', 'challenges'], ['应用', 'applications'],
  ['性能', 'performance'], ['设计', 'design'], ['制备', 'synthesis'], ['表征', 'characterization'],
  ['材料', 'material'], ['能源', 'energy'], ['化学', 'chemical'], ['分子', 'molecule'],
  ['化合物', 'compound'], ['金属', 'metal'], ['合金', 'alloy'], ['陶瓷', 'ceramic'],
  ['表面', 'surface'], ['缺陷', 'defect'], ['纳米', 'nano'], ['薄膜', 'thin film'],
  ['气候', 'climate'], ['环境', 'environment'], ['污染', 'pollution'], ['海洋', 'ocean'],
  ['生态', 'ecology'], ['进化', 'evolution'], ['基因组', 'genome'], ['转录', 'transcription'],
  ['统计', 'statistical'], ['概率', 'probability'], ['数学', 'mathematical'], ['物理', 'physics'],
  ['天文', 'astronomy'], ['宇宙', 'universe'], ['星系', 'galaxy'], ['引力', 'gravity'],
  ['相对论', 'relativity'], ['拓扑', 'topology'], ['光子', 'photon'], ['光学', 'optics'],
  ['激光', 'laser'], ['通信', 'communication'], ['数据库', 'database'], ['密码', 'cryptography'],
  ['加密', 'encryption'], ['问答', 'question answering'], ['推荐', 'recommendation'],
  ['语音', 'speech'], ['芯片', 'chip'], ['纠错', 'error correction'], ['机器人', 'robot'],
  ['制造', 'manufacturing'], ['农业', 'agriculture'], ['作物', 'crop'], ['土壤', 'soil'],
  ['食品', 'food'], ['营养', 'nutrition'], ['肥胖', 'obesity'], ['神经', 'neural'],
  ['大脑', 'brain'], ['认知', 'cognition'], ['心理', 'psychology'], ['社会', 'social'],
  ['城市', 'urban'], ['水', 'water'], ['空气', 'air'], ['生物', 'biological'],
  ['药物', 'drug'], ['临床', 'clinical'], ['数据', 'data'], ['模型', 'model'],
  ['算法', 'algorithm'], ['优化', 'optimization'], ['预测', 'prediction'], ['检测', 'detection'],
  ['成像', 'imaging'], ['网络', 'network'], ['图', 'graph'], ['安全', 'security'],
  ['隐私', 'privacy'], ['系统', 'system'], ['控制', 'control'], ['专利', 'patent'],
  ['标准', 'standard'], ['法规', 'regulation'], ['政策', 'policy'], ['经济', 'economic'],
  ['贫困', 'poverty'], ['教育', 'education'], ['健康', 'health'],
].map(([cjk, en]) => [cjk, en.toLowerCase()]).sort((a, b) => b[0].length - a[0].length));

const RELEVANCE_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into', 'is', 'it', 'of', 'on', 'or',
  'that', 'the', 'this', 'to', 'was', 'were', 'with', 'study', 'studies', 'analysis', 'method', 'methods',
  'review', 'paper', 'research', 'evidence', 'result', 'results', 'approach', 'application', 'applications',
  'performance', 'effect', 'effects', 'using', 'based', 'new', 'novel', 'report', 'reports',
]);

const CLAIM_SCOPE_RANK = Object.freeze({ discovery_only: 1, metadata_only: 2, abstract: 3, structured_registry: 4, fulltext: 5 });
const ACQUISITION_CLAIM_SCOPE = Object.freeze({
  bibliographic_abstract: 'abstract',
  structured_registry: 'structured_registry',
  bibliographic_metadata: 'metadata_only',
  discovery_only: 'discovery_only',
  fulltext: 'fulltext',
  open_access_fulltext: 'fulltext',
  open_access_pdf: 'fulltext',
  fetched_text: 'fulltext',
  parsed_fulltext: 'fulltext',
  firecrawl_fulltext: 'fulltext',
  pdf_text: 'fulltext',
  jats_fulltext: 'fulltext',
  article_body: 'fulltext',
});

function uniqueBounded(values, limit) {
  const out = [];
  const seen = new Set();
  for (const raw of values) {
    const value = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value.slice(0, 1200));
    if (out.length >= limit) break;
  }
  return out;
}

function queryTerms(text) {
  const source = String(text ?? '').normalize('NFKC').toLowerCase();
  const latin = source.match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g) ?? [];
  const cjkRuns = source.match(/[\u3400-\u9fff]+/g) ?? [];
  const cjk = cjkRuns.flatMap(run => {
    const grams = [];
    for (let i = 0; i + 1 < run.length; i++) grams.push(run.slice(i, i + 2));
    return grams;
  });
  return uniqueBounded([...latin, ...cjk], 24).filter(term => term.length > 1 && !RELEVANCE_STOPWORDS.has(term));
}

function identifierQueries(query) {
  const text = String(query ?? '');
  const directDoi = normalizeDoi(text);
  const rawDois = (text.match(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi(?:\s*:|\s+))?10\.\d{4,9}\/\S+/gi) ?? [])
    .map(v => normalizeDoi(v))
    .filter(Boolean);
  const values = [
    ...(directDoi ? [directDoi] : []),
    ...rawDois,
    ...(text.match(/\bNCT\d{8}\b/gi) ?? []),
    ...(text.match(/\bPMID\s*:?\s*\d{1,9}\b/gi) ?? []),
    ...(text.match(/\b(?:arxiv:)?\d{4}\.\d{4,5}(?:v\d+)?\b/gi) ?? []),
  ].map(value => value.replace(/[.,;:)\]>]+$/, '').trim());
  return uniqueBounded(values, 4);
}

/** Build a bounded bilingual query plan without replacing the caller's query. */
export function buildRetrievalQueryPlan({ query, mode = 'auto', depth = 'standard', inferMode = inferSearchMode } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 1200) {
    throw new Error('Provide a search query of 1 to 1200 characters');
  }
  if (!RETRIEVAL_DEPTHS.includes(depth)) throw new Error(`Invalid retrieval depth "${depth}"`);
  if (!SUPPORTED_SEARCH_MODES.includes(mode)) throw new Error(`Invalid search mode "${mode}"`);
  const original = query;
  const clean = query.trim();
  const effectiveMode = mode === 'auto' ? inferMode(clean) : mode;
  const cjkDetected = /[\u3400-\u9fff]/.test(clean);
  const translated = [];
  let remainder = clean;
  for (const [cjk, en] of CJK_CONCEPT_EXPANSIONS) {
    if (!remainder.includes(cjk)) continue;
    translated.push(...en.split(/\s+/));
    remainder = remainder.replaceAll(cjk, ' ');
  }
  const existingLatin = (clean.match(/[A-Za-z0-9][A-Za-z0-9._:+/#-]*/g) ?? [])
    .filter(token => token.length > 1 && !RELEVANCE_STOPWORDS.has(token.toLowerCase()));
  const coreTerms = uniqueBounded([...translated, ...existingLatin, ...queryTerms(remainder)], 12);
  const englishCore = uniqueBounded(translated, 12).join(' ');
  const ids = identifierQueries(clean);
  const isPureIdentifier = Boolean(
    normalizeDoi(clean)
    || /^(?:PMID\s*[:#]?\s*[1-9]\d{0,8}|NCT\d{8}|(?:arXiv:\s*)?\d{4}\.\d{4,5}(?:v\d+)?)$/i.test(clean),
  );
  const review = /\b(?:systematic\s+review|meta[- ]analysis|literature\s+review|scoping\s+review|umbrella\s+review|state\s+of\s+the\s+art)\b|综述|荟萃|元分析|系统评价/i.test(clean);
  const numeric = /\b(?:how\s+much|how\s+many|percentage|percent|rate|ratio|number|value)\b|多少|数值|比例|百分比|增长率|吞吐量|含量/i.test(clean);
  const intent = review ? 'review' : numeric ? 'fact' : 'exploratory';
  const facets = [{ id: 'core', label: '核心概念', terms: coreTerms, required: true }];
  if (/\b(?:mechanism|pathway|why|how)\b|机制|机理|原理|通路/i.test(clean)) {
    facets.push({ id: 'mechanism', label: '机制或通路', terms: uniqueBounded([...coreTerms, 'mechanism', 'pathway'], 12), required: false });
  }
  if (/\b(?:recent|latest|advances?|202[4-6])\b|最近|近期|最新|进展/i.test(clean)) {
    facets.push({ id: 'recent', label: '近期进展', terms: uniqueBounded([...coreTerms, 'recent', 'advances'], 12), required: false });
  }
  if (ids.length) facets.push({ id: 'identifiers', label: '标识符定位', terms: ids, required: true });

  const policy = DEPTH_POLICY[depth];
  const core = coreTerms.length ? coreTerms.join(' ') : clean;
  const intentTerm = review ? 'review' : numeric ? 'evidence' : 'research';
  const candidates = [];
  if (!isPureIdentifier) {
    if (englishCore && englishCore.toLowerCase() !== clean.toLowerCase()) candidates.push(englishCore);
    if (core.toLowerCase() !== clean.toLowerCase()) candidates.push(core);
    candidates.push(`${core} ${intentTerm}`);
    if (ids.length) candidates.push(ids.join(' '));
    candidates.push(`${core} evidence`);
    if (coreTerms.length > 3) {
      const middle = Math.ceil(coreTerms.length / 2);
      candidates.push(coreTerms.slice(0, middle).join(' '));
      candidates.push(coreTerms.slice(middle).join(' '));
    }
  }
  const variants = isPureIdentifier
    ? []
    : uniqueBounded(candidates, policy.variants)
        .filter(value => value.toLowerCase() !== clean.toLowerCase())
        .slice(0, policy.variants);
  if (!isPureIdentifier) {
    while (variants.length < 2) {
      const suffix = variants.length === 0 ? intentTerm : 'evidence';
      const candidate = `${clean} ${suffix}`;
      if (variants.some(value => value.toLowerCase() === candidate.toLowerCase())) break;
      variants.push(candidate.slice(0, 1200));
    }
  }
  return {
    original_query: original,
    effective_query: clean,
    mode: effectiveMode,
    depth,
    intent,
    variants,
    queries: [clean, ...variants].slice(0, 5),
    facets,
    identifiers: ids,
    expansion: {
      cjk_detected: cjkDetected,
      english_core: englishCore,
      limited: cjkDetected && !englishCore,
    },
    bounds: { max_variants: 4, max_queries: 5, max_query_chars: 1200 },
  };
}

/** Normalize claim scope and make citable/claim_ready mechanically consistent. */
export function normalizeHitClaimScope(hit = {}, { allowMetadataCitable = false } = {}) {
  const inferred = hit?.citable === false
    ? 'discovery_only'
    : String(hit?.summary ?? '').trim().length >= 120 ? 'abstract' : 'metadata_only';
  const explicitCandidates = [
    ACQUISITION_CLAIM_SCOPE[hit?.acquisition_level],
    hit?.claim_scope,
    hit?.evidence_scope === 'abstract_only' ? 'abstract' : undefined,
  ].filter(scope => CLAIM_SCOPES.includes(scope));
  const candidates = explicitCandidates.length ? explicitCandidates : [inferred];
  const claimScope = candidates.sort((a, b) => CLAIM_SCOPE_RANK[a] - CLAIM_SCOPE_RANK[b])[0] ?? 'discovery_only';
  const identifiers = hit?.identifiers ?? {};
  const hasIdentity = Boolean(hit?.title && (hit?.canonical_url || identifiers.doi || identifiers.pmid || identifiers.arxiv || identifiers.nct));
  const citableByScope = ['fulltext', 'abstract', 'structured_registry'].includes(claimScope)
    || (allowMetadataCitable && claimScope === 'metadata_only');
  const allowScopePromotion = allowMetadataCitable
    && claimScope === 'metadata_only'
    && hit?.acquisition_level === 'bibliographic_metadata'
    && hit?.evidence_scope === 'metadata_only_do_not_cite_claims';
  const citable = citableByScope
    && (hit?.citable !== false || allowScopePromotion)
    && hit?.kind !== 'web_discovery'
    && hasIdentity;
  return {
    ...hit,
    claim_scope: claimScope,
    claim_ready: citable && (claimScope === 'fulltext' || claimScope === 'structured_registry'),
    citable,
  };
}

const WEAK_METHOD_TERMS = new Set([
  'total', 'protein', 'proteins', 'control', 'controls', 'linear', 'range', 'model', 'models',
  'level', 'levels', 'change', 'changes', 'altered', 'human', 'humans', 'mouse', 'mice',
  'rat', 'rats', 'cell', 'cells', 'tissue', 'tissues', 'sample', 'samples', 'assay',
  'detection', 'quantification', 'quantitative', 'quantify', 'analysis', 'method', 'methods',
  'western', 'blot', 'blots', 'blotting', 'immunoblot', 'immunoblotting',
  'stain', 'stains', 'staining', 'normalization', 'normalized', 'normalize',
]);

function hitRelevance(hit, queryPlan) {
  const title = String(hit?.title ?? '').toLowerCase();
  const summary = String(hit?.summary ?? '').toLowerCase();
  const identifiers = Object.values(hit?.identifiers ?? {}).filter(Boolean).map(value => String(value).toLowerCase());
  const text = `${title} ${summary} ${identifiers.join(' ')}`;
  for (const identifier of queryPlan.identifiers ?? []) {
    if (text.includes(identifier.toLowerCase())) return { relevant: true, score: 1, reason: 'identifier_match' };
  }
  const terms = queryPlan.facets?.find(facet => facet.id === 'core')?.terms ?? queryTerms(queryPlan.effective_query);
  if (!terms.length) return { relevant: true, score: null, reason: 'no_assessable_core_terms' };
  const matched = terms.filter(term => text.includes(term.toLowerCase()));
  const titleMatched = terms.filter(term => title.includes(term.toLowerCase()));
  const coverage = matched.length / terms.length;
  const titleCoverage = titleMatched.length / terms.length;
  const weightedScore = Number((0.65 * coverage + 0.35 * titleCoverage).toFixed(3));
  const genericOnly = matched.length > 0 && matched.every(term => RELEVANCE_STOPWORDS.has(term.toLowerCase()));
  const strongMatched = matched.filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()) && !WEAK_METHOD_TERMS.has(t.toLowerCase()));
  const strongTitleMatched = titleMatched.filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()) && !WEAK_METHOD_TERMS.has(t.toLowerCase()));
  const relevant = terms.length >= 4
    ? (!genericOnly && strongMatched.length >= 1 && (strongTitleMatched.length > 0 || coverage >= 0.36))
    : (!genericOnly && (titleMatched.length > 0 || coverage >= 0.5 || (coverage >= 0.25 && summary.length >= 120)));
  if (!relevant && (hit?.sources_matched ?? []).includes('bohr_paid') && hit?.citable !== false) {
    const upstream = hit?.upstream_relevance_score;
    if ((Number.isFinite(upstream) && upstream >= 60) || (queryPlan?.expansion?.cjk_detected && summary.length >= 80)) {
      return {
        relevant: true,
        score: Number.isFinite(upstream) ? Number(Math.min(1, upstream / 100).toFixed(3)) : 0.75,
        reason: 'bohr_semantic_match',
      };
    }
  }
  return {
    relevant,
    score: weightedScore,
    reason: genericOnly ? 'generic_terms_only' : relevant ? 'core_concept_match' : 'core_concept_missing',
  };
}

export function retrievalThresholds(queryPlan) {
  const depth = queryPlan?.depth ?? 'standard';
  const review = queryPlan?.intent === 'review';
  const table = review
    ? {
        quick: { relevant: 3, substantive: 2, independent: 3, source_families: 2 },
        standard: { relevant: 5, substantive: 3, independent: 5, source_families: 2 },
        deep: { relevant: 8, substantive: 5, independent: 8, source_families: 3 },
      }
    : {
        quick: { relevant: 1, substantive: 1, independent: 1, source_families: 1 },
        standard: { relevant: 2, substantive: 1, independent: 2, source_families: 1 },
        deep: { relevant: 3, substantive: 2, independent: 3, source_families: 2 },
      };
  return {
    ...table[depth],
    facets: (queryPlan?.facets ?? []).filter(facet => facet.required).length || 1,
  };
}

function independentEvidenceCount(hits) {
  const families = new Set();
  for (const hit of hits) {
    const ids = hit.identifiers ?? {};
    const titleKey = String(hit.title ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const key = ids.doi || ids.pmid || ids.arxiv || ids.nct || titleKey || hit.canonical_url || hit.hit_id;
    if (key) families.add(String(key).toLowerCase());
  }
  return families.size;
}

function safeReasonCode(value, fallback = 'provider_failed') {
  const text = String(value ?? '').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return text || fallback;
}

function diagnosticToDegradation(diagnostic) {
  const status = safeReasonCode(diagnostic.status, 'provider_failed');
  const retryable = /timeout|429|5\d\d|network|cooldown|busy|transient|rejected_promise/i.test(status);
  return {
    capability: `retrieval.${safeReasonCode(diagnostic.provider, 'provider')}`,
    reason_code: safeReasonCode(diagnostic.reason_code ?? status),
    impact: `${safeReasonCode(diagnostic.provider, 'Provider')} returned no usable evidence (${status})`,
    retryable,
  };
}

function uniqueDegradations(rows) {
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

/** Assess relevance, scope, provider health and the no-local-corpus evidence floor. */
export function assessRetrieval({ queryPlan, results = [], diagnostics = [], providersQueried = [], degradations = [], transportStatus = 'completed', filterRelevance = true, exactIdentity = false } = {}) {
  const plan = queryPlan ?? buildRetrievalQueryPlan({ query: 'retrieval', depth: 'standard' });
  const normalized = (Array.isArray(results) ? results : []).map(hit => normalizeHitClaimScope(hit, { allowMetadataCitable: exactIdentity }));
  const scored = normalized.map(hit => ({ hit, relevance: hitRelevance(hit, plan) }));
  const relevant = filterRelevance ? scored.filter(row => row.relevance.relevant) : scored;
  const excluded = filterRelevance ? scored.filter(row => !row.relevance.relevant) : [];
  const relevantHits = relevant.map(row => ({
    ...row.hit,
    relevance_score: row.relevance.score,
    relevance_reason: row.relevance.reason,
  }));
  const sourceResults = (Array.isArray(diagnostics) ? diagnostics : []).map(diagnostic => {
    const provider = safeReasonCode(diagnostic.provider, 'provider');
    const status = safeReasonCode(diagnostic.status, 'unknown');
    const successful = status === 'completed' || status === 'empty' || status === 'early_exit_cancelled';
    const matched = relevantHits.filter(hit => (hit.sources_matched ?? []).includes(provider));
    const relevantCount = matched.length || (providersQueried.length === 1 && provider === providersQueried[0] ? relevantHits.length : 0);
    return {
      provider,
      status,
      query: typeof diagnostic.query === 'string' ? diagnostic.query.slice(0, 400) : null,
      hit_count: Number.isSafeInteger(diagnostic.hit_count) ? diagnostic.hit_count : 0,
      relevant_count: relevantCount,
      successful,
      ...(typeof diagnostic.fallback === 'boolean' ? { fallback: diagnostic.fallback } : {}),
      ...(Number.isSafeInteger(diagnostic.http_status) ? { http_status: diagnostic.http_status } : {}),
      ...(Number.isSafeInteger(diagnostic.retry_after_ms) ? { retry_after_ms: diagnostic.retry_after_ms } : {}),
      ...(diagnostic.reason_code ? { reason_code: safeReasonCode(diagnostic.reason_code) } : {}),
      ...(diagnostic.error_code ? { error_code: safeReasonCode(diagnostic.error_code) } : {}),
      ...(typeof diagnostic.error_detail === 'string' && diagnostic.error_detail ? { error_detail: diagnostic.error_detail.slice(0, 300) } : {}),
      ...(typeof diagnostic.task_id === 'string' && diagnostic.task_id ? { task_id: diagnostic.task_id.slice(0, 80) } : {}),
    };
  });
  for (const provider of uniqueBounded(providersQueried, 40)) {
    if (sourceResults.some(row => row.provider === provider)) continue;
    sourceResults.push({ provider, status: 'completed', query: null, hit_count: relevantHits.length, relevant_count: relevantHits.length, successful: true });
  }
  const failedProviders = [...new Set(sourceResults.filter(row => !row.successful).map(row => row.provider))];
  const successfulProviders = [...new Set(sourceResults.filter(row => row.successful).map(row => row.provider))];
  const contributingProviders = [...new Set(sourceResults.filter(row => row.relevant_count > 0).map(row => row.provider))];
  const matchedSources = [...new Set(relevantHits.flatMap(hit => hit.sources_matched ?? []))];
  const sourceFamilies = contributingProviders.length || matchedSources.length || (relevantHits.length ? 1 : 0);
  const substantiveHits = relevantHits.filter(hit => hit.citable && ['fulltext', 'abstract', 'structured_registry'].includes(hit.claim_scope)).length;
  const counts = {
    total_hits: normalized.length,
    returned_hits: relevantHits.length,
    relevant_hits: relevantHits.length,
    citable_hits: relevantHits.filter(hit => hit.citable).length,
    substantive_hits: substantiveHits,
    claim_ready_hits: relevantHits.filter(hit => hit.claim_ready).length,
    abstract_hits: relevantHits.filter(hit => hit.claim_scope === 'abstract').length,
    fulltext_hits: relevantHits.filter(hit => hit.claim_scope === 'fulltext').length,
    registry_hits: relevantHits.filter(hit => hit.claim_scope === 'structured_registry').length,
    metadata_only_hits: relevantHits.filter(hit => hit.claim_scope === 'metadata_only').length,
    discovery_only_hits: relevantHits.filter(hit => hit.claim_scope === 'discovery_only').length,
    excluded_hits: excluded.length,
    independent_evidence: independentEvidenceCount(relevantHits),
    source_families: sourceFamilies,
    successful_sources: successfulProviders.length,
    failed_sources: failedProviders.length,
    facets_covered: 0,
    facets_required: 0,
  };
  const facetCoverage = (plan.facets ?? []).map(facet => {
    const terms = facet.terms ?? [];
    const matching = terms.length
      ? relevantHits.filter(hit => {
        const text = `${hit.title ?? ''} ${hit.summary ?? ''} ${Object.values(hit.identifiers ?? {}).join(' ')}`.toLowerCase();
        return terms.some(term => text.includes(String(term).toLowerCase()));
      }).length
      : relevantHits.length;
    return { facet_id: facet.id, required: facet.required !== false, covered: matching > 0, matching_hits: matching };
  });
  counts.facets_covered = facetCoverage.filter(facet => facet.required && facet.covered).length;
  counts.facets_required = facetCoverage.filter(facet => facet.required).length || 1;
  const baseThresholds = retrievalThresholds(plan);
  const thresholds = exactIdentity
    ? { relevant: 1, substantive: 1, independent: 1, source_families: 1, facets: 1 }
    : baseThresholds;
  const missing = [];
  if (counts.relevant_hits < thresholds.relevant) missing.push('relevant_hits');
  // Ordinary searches require substantive evidence (abstract/fulltext/registry), never metadata_only;
  // exact identity lookups (DOI/exact_title) accept authoritative metadata identity hits.
  const effectiveSubstantive = exactIdentity ? counts.citable_hits : substantiveHits;
  if (effectiveSubstantive < thresholds.substantive) missing.push('substantive_evidence');
  if (counts.independent_evidence < thresholds.independent) missing.push('independent_evidence');
  if (counts.source_families < thresholds.source_families) missing.push('source_families');
  if (counts.facets_covered < thresholds.facets) missing.push('facet_coverage');
  if (thresholds.claim_ready && counts.claim_ready_hits < thresholds.claim_ready) missing.push('claim_ready_evidence');
  const providerDegradations = sourceResults.filter(row => !row.successful).map(diagnosticToDegradation);
  let status = 'sufficient';
  if (transportStatus === 'rejected') status = 'rejected';
  else if (transportStatus === 'cancelled') status = 'cancelled';
  else if (transportStatus === 'failed' || (failedProviders.length > 0 && successfulProviders.length === 0 && relevantHits.length === 0)) status = 'failed';
  else if (counts.relevant_hits === 0 || counts.citable_hits === 0) status = 'insufficient';
  else if (missing.length > 0) status = 'partial';
  const reasons = [];
  if (counts.relevant_hits === 0) reasons.push('no_relevant_hits');
  if (counts.citable_hits === 0) reasons.push('no_citable_hits');
  if (missing.length) reasons.push(`below_threshold:${missing.join(',')}`);
  if (providerDegradations.length) reasons.push('provider_degradations');
  if (status === 'failed') reasons.push('transport_or_all_providers_failed');
  if (status === 'rejected') reasons.push('retrieval_rejected');
  if (status === 'cancelled') reasons.push('retrieval_cancelled');
  const sufficiencyDegradation = ['insufficient', 'partial'].includes(status)
    ? [{
        capability: 'retrieval.sufficiency',
        reason_code: status === 'insufficient' ? 'evidence_insufficient' : 'evidence_partial',
        impact: status === 'insufficient'
          ? 'No relevant citable evidence met the retrieval floor; do not present a cited answer as established'
          : 'Some relevant evidence was found, but the configured depth floor was not fully met',
        retryable: true,
      }]
    : [];
  const allDegradations = uniqueDegradations([...degradations, ...providerDegradations, ...sufficiencyDegradation]);
  const assessment = {
    status,
    query_plan: plan,
    source_results: sourceResults,
    counts,
    sufficiency: {
      sufficient: status === 'sufficient',
      thresholds,
      missing,
      reasons,
      facet_coverage: facetCoverage,
      excluded_hits: excluded.map(row => ({
        hit_id: row.hit.hit_id ?? null,
        title: String(row.hit.title ?? '').slice(0, 300),
        reason: row.relevance.reason,
        relevance_score: row.relevance.score,
      })),
    },
    degradations: allDegradations,
  };
  return { assessment, diagnostics: sourceResults, degradations: allDegradations, normalized_results: relevantHits, excluded_results: excluded.map(row => row.hit) };
}

export function inferSearchMode(query) {
  const q = String(query ?? '');
  if (/\bNCT\d{8}\b|\b(?:clinical\s+trial|phase\s+(?:i|ii|iii|iv|1|2|3|4)\b|randomized\s+controlled\s+trial|placebo-controlled)\b/i.test(q)) {
    return 'clinical_trial';
  }
  if (/\b(?:inchikey|smiles|chembl\d+|pubchem|iupac\s+name|molecular\s+formula|cas\s+\d{2,7}-\d{2}-\d)\b/i.test(q)) {
    return 'chemical';
  }
  if (/\b(?:rfc\s*[-#]?\s*\d{3,5}|ietf|internet-draft|us\d{7,}[ab]\d?|wo20\d{2}\d+|patent\s+application)\b/i.test(q)) {
    return 'patents_standards';
  }
  if (/\b(?:world\s+bank|gdp\s+growth|monetary\s+policy|fiscal\s+multiplier|sovereign\s+debt|carbon\s+tax|poverty\s+headcount|tariff\s+passthrough)\b/i.test(q)) {
    return 'econ_policy';
  }
  if (/\b(?:consort|prisma|strobe|grade\s+framework|cochrane\s+risk|arrives?\s+guideline|tafel\s+slope|faradaic\s+efficiency|isos\s+protocol|gum\s+uncertainty|krippendorff|spiec-easi|difference-in-differences|weak\s+instrument|sample\s+size\s+calculation|experimental\s+rigor)\b/i.test(q)) {
    return 'methodology';
  }
  const hasExplicitAcademicPaperCue = /\b(?:doi|pmid|pmcid|arxiv|pubmed|journal|peer-reviewed|meta-analysis|systematic\s+review|in\s+vitro|in\s+vivo|dft\s+calculation|crystal\s+structure)\b/i.test(q);
  const webDiscoveryCueRe = /(?:\b(?:site:|https?:\/\/|\.gov\b|\.int\b|fda|ema|epa|cdc|who|sec|ftc|nist|osha|noaa|nasa|dot|faa|nhtsa|echa|eia|iea|ipcc|iso\s*\/?\s*iec|iso\s+\d+|iec\s+\d+|astm\s*[a-z]?\d*|ansi|fips\s*\d+|gb\/t|yy\/t|jjf|regulation|regulatory|directive|compliance|statute|legislation|executive\s+order|federal\s+register|press\s+release|news\s+release|white\s*paper|technical\s+monograph|technical\s+report|official\s+report|annual\s+report|statistical\s+bulletin|census|bureau\s+of|department\s+of|ministry\s+of|clinical\s+report|approval\s+summary|pricing|market\s+share|release\s+notes|benchmark\s+results|official\s+documentation)\b|(?:白皮书|国家标准|行业标准|法规|监管|管理办法|条例|法案|征求意见稿|政府工作报告|统计公报|统计年鉴|新闻发布|官方公告|官网|政策解读|技术规范|指导原则|审批|行业报告|临床报告|发布公告))|(?:^|\s)202[4-6]\b.*?\b(?:release|launch|announcement|rule|policy|guidance|approval|standard|statistics|survey|report|pricing|benchmark|model|version|update|ban|recall)\b/i;
  if (!hasExplicitAcademicPaperCue && webDiscoveryCueRe.test(q)) {
    return 'web_discovery';
  }
  if (/\b(?:arxiv|transformer|self-attention|large\s+language\s+model|quantum\s+computing|hamiltonian|complexity\s+bound|neural\s+network|mosfet|subthreshold|compiler)\b/i.test(q)) {
    return 'cs_physics';
  }
  if (/\b(?:perovskite|electrocatal\w*|lithium[- ]ion|solid[- ]state\s+electrolyte|zeolite|metal[- ]organic\s+framework|xps\s+spectra|xrd\s+rietveld|calcination|catalytic\s+selectivity)\b/i.test(q)) {
    return 'materials_chem';
  }
  if (/\b(?:crispr|mrna|gene\s+editing|oncology|immunotherapy|cytokine|kinase|biomarker|pharmacokinetic|cohort|preclinical|apoptosis|microbiome)\b/i.test(q)) {
    return 'biomed';
  }
  if (/\b202[4-6]\b/.test(q) && /\b(?:news|agency|entity|company|organization|framework|guideline|report|policy|standard|data|statistics)\b/i.test(q)) {
    return 'web_discovery';
  }
  return 'auto';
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
  if (provider === 'parallel_mcp') {
    const pState = getParallelMcpCircuitState();
    if (pState?.quotaOpen || pState?.inCooldown) return true;
  }
  if (provider === 'parallel_paid') {
    const pState = getParallelPaidCircuitState();
    if (pState?.quotaOpen || pState?.inCooldown || pState?.taskBudgetOpen) return true;
  }
  const st = providerStates.get(provider);
  if (!st) return false;
  return Boolean(st.quotaOpen || Date.now() < st.cooldownUntil);
}

export function planProvidersForMode(effectiveMode, { hasOpenAlexKey = false, hasBohrKey = false, hasExaKey = false, hasParallelKey = false, hasCjkQuery = false, query = '' } = {}) {
  const hasPoliteEmail = Boolean(politeContactEmail());
  const hasAnyPaidSearch = Boolean(hasBohrKey || hasExaKey || hasParallelKey);
  const tierScore = p => {
    if (p === 'bohr_paid') return hasBohrKey ? 110 : 10;
    if (p === 'exa_paid') return hasExaKey ? 100 : 10;
    if (p === 'parallel_paid') return hasParallelKey ? 98 : 10;
    if (p === 'openalex') return (hasOpenAlexKey || hasAnyPaidSearch) ? 95 : 15;
    if (p === 'crossref' || p === 'ncbi_eutils') return hasPoliteEmail ? 70 : 60;
    return 40;
  };
  const orderWithKeylessOpenAlex = list => (
    hasOpenAlexKey
      ? list
      : [...list.filter(p => p !== 'openalex'), ...list.filter(p => p === 'openalex')]
  );
  const isStandardQuery = /\b(?:rfc|ietf|w3c|nist|iso|iec|ieee|gb\/t|http\/3|quic|webauthn|tls)\b/i.test(String(query ?? ''));
  let plan;
  if (hasBohrKey) {
    const secondaryPaid = hasExaKey ? ['exa_paid'] : hasParallelKey ? ['parallel_paid'] : [];
    const extraPaid = hasExaKey && hasParallelKey ? ['parallel_paid'] : [];
    switch (effectiveMode) {
      case 'clinical_trial':
        plan = { primary: ['bohr_paid', 'clinicaltrials_v2'], fallback: [...secondaryPaid, ...extraPaid, 'openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'], includeAnchors: false };
        break;
      case 'chemical':
        plan = { primary: ['bohr_paid', 'pubchem_chembl'], fallback: [...secondaryPaid, ...extraPaid, 'openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'], includeAnchors: false };
        break;
      case 'patents_standards':
        plan = isStandardQuery
          ? { primary: ['bohr_paid', 'ietf'], fallback: [...secondaryPaid, ...extraPaid, 'openalex', 'crossref', 'datacite'], includeAnchors: false }
          : { primary: ['bohr_paid', 'europe_pmc_patents'], fallback: [...secondaryPaid, ...extraPaid, 'openalex', 'crossref', 'google_patents', 'datacite'], includeAnchors: false };
        break;
      case 'cs_physics':
        plan = { primary: ['bohr_paid', hasOpenAlexKey ? 'openalex' : 'arxiv'], fallback: [...secondaryPaid, ...extraPaid, 'openalex', 'crossref', 'arxiv', 'hal', 'openaire'], includeAnchors: false };
        break;
      case 'econ_policy':
        plan = { primary: ['bohr_paid', hasOpenAlexKey ? 'openalex' : 'worldbank'], fallback: [...secondaryPaid, ...extraPaid, 'openalex', 'crossref', 'worldbank', 'openaire', 'hal'], includeAnchors: false };
        break;
      default:
        plan = {
          primary: ['bohr_paid', ...(secondaryPaid.length ? secondaryPaid : [hasOpenAlexKey ? 'openalex' : 'crossref'])],
          fallback: [...extraPaid, 'openalex', 'ncbi_eutils', 'crossref', 'europe_pmc', 'arxiv', 'hal', 'datacite'],
          includeAnchors: false,
        };
        break;
    }
  } else if (hasExaKey && hasParallelKey) {
    switch (effectiveMode) {
      case 'clinical_trial':
        plan = { primary: ['clinicaltrials_v2', 'exa_paid'], fallback: ['parallel_paid', 'openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'], includeAnchors: false };
        break;
      case 'chemical':
        plan = { primary: ['pubchem_chembl', 'exa_paid'], fallback: ['parallel_paid', 'openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'], includeAnchors: false };
        break;
      case 'patents_standards':
        plan = isStandardQuery
          ? { primary: ['parallel_paid', 'ietf'], fallback: ['exa_paid', 'openalex', 'crossref', 'datacite'], includeAnchors: false }
          : { primary: ['parallel_paid', 'europe_pmc_patents'], fallback: ['exa_paid', 'openalex', 'crossref', 'google_patents', 'datacite'], includeAnchors: false };
        break;
      case 'web_discovery':
        plan = { primary: ['parallel_paid', 'exa_paid'], fallback: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'datacite'], includeAnchors: false };
        break;
      case 'biomed':
        plan = { primary: ['exa_paid', 'parallel_paid'], fallback: ['openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'], includeAnchors: false };
        break;
      case 'cs_physics':
        plan = { primary: ['exa_paid', 'parallel_paid'], fallback: ['openalex', 'crossref', 'arxiv', 'hal', 'openaire'], includeAnchors: false };
        break;
      case 'econ_policy':
        plan = { primary: ['exa_paid', 'parallel_paid'], fallback: ['openalex', 'crossref', 'worldbank', 'openaire', 'hal'], includeAnchors: false };
        break;
      case 'materials_chem':
      case 'methodology':
        plan = { primary: ['exa_paid', 'parallel_paid'], fallback: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'openaire', 'hal', 'datacite'], includeAnchors: false };
        break;
      case 'auto':
      default:
        plan = {
          primary: ['exa_paid', 'parallel_paid'],
          fallback: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'hal', 'datacite'],
          includeAnchors: false,
        };
        break;
    }
  } else if (hasExaKey || hasParallelKey) {
    const paid = hasExaKey ? 'exa_paid' : 'parallel_paid';
    switch (effectiveMode) {
      case 'clinical_trial':
        plan = { primary: ['clinicaltrials_v2', paid], fallback: ['openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'], includeAnchors: false };
        break;
      case 'chemical':
        plan = { primary: ['pubchem_chembl', paid], fallback: ['openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'], includeAnchors: false };
        break;
      case 'patents_standards':
        plan = isStandardQuery
          ? { primary: [paid, 'ietf'], fallback: ['openalex', 'crossref', 'datacite'], includeAnchors: false }
          : { primary: [paid, 'europe_pmc_patents'], fallback: ['openalex', 'crossref', 'google_patents', 'datacite'], includeAnchors: false };
        break;
      case 'web_discovery':
        plan = { primary: [paid, 'crossref'], fallback: ['openalex', 'ncbi_eutils', 'europe_pmc', 'datacite'], includeAnchors: false };
        break;
      case 'biomed':
        plan = { primary: [paid, hasOpenAlexKey ? 'openalex' : 'ncbi_eutils'], fallback: ['openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'], includeAnchors: false };
        break;
      case 'cs_physics':
        plan = { primary: [paid, hasOpenAlexKey ? 'openalex' : 'arxiv'], fallback: ['openalex', 'crossref', 'arxiv', 'hal', 'openaire'], includeAnchors: false };
        break;
      case 'econ_policy':
        plan = { primary: [paid, hasOpenAlexKey ? 'openalex' : 'worldbank'], fallback: ['openalex', 'crossref', 'worldbank', 'openaire', 'hal'], includeAnchors: false };
        break;
      case 'materials_chem':
      case 'methodology':
        plan = { primary: [paid, hasOpenAlexKey ? 'openalex' : 'crossref'], fallback: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'openaire', 'hal', 'datacite'], includeAnchors: false };
        break;
      case 'auto':
      default:
        plan = {
          primary: [paid, hasOpenAlexKey ? 'openalex' : 'crossref'],
          fallback: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'hal', 'datacite'],
          includeAnchors: false,
        };
        break;
    }
  } else {
    switch (effectiveMode) {
      case 'biomed':
        plan = {
          primary: hasOpenAlexKey ? ['openalex', 'ncbi_eutils'] : ['ncbi_eutils', 'crossref', 'europe_pmc'],
          fallback: ['crossref', 'europe_pmc', 'openalex', 'parallel_mcp'],
          includeAnchors: false,
        };
        break;
      case 'materials_chem':
        plan = {
          primary: ['openalex', 'crossref'],
          fallback: ['europe_pmc', 'parallel_mcp', 'openaire', 'hal', 'datacite'],
          includeAnchors: false,
        };
        break;
      case 'cs_physics':
        plan = {
          primary: ['arxiv', 'openalex'],
          fallback: ['crossref', 'hal', 'openaire', 'parallel_mcp'],
          includeAnchors: false,
        };
        break;
      case 'econ_policy':
        plan = {
          primary: ['openalex', 'worldbank'],
          fallback: ['crossref', 'openaire', 'hal', 'parallel_mcp'],
          includeAnchors: false,
        };
        break;
      case 'clinical_trial':
        plan = {
          primary: ['clinicaltrials_v2', 'ncbi_eutils', 'europe_pmc', 'crossref'],
          fallback: ['openalex', 'europe_pmc', 'crossref'],
          includeAnchors: false,
        };
        break;
      case 'chemical':
        plan = {
          primary: ['pubchem_chembl', 'openalex'],
          fallback: ['ncbi_eutils', 'crossref', 'europe_pmc'],
          includeAnchors: false,
        };
        break;
      case 'patents_standards':
        plan = isStandardQuery
          ? {
              primary: ['ietf', 'crossref', 'parallel_mcp'],
              fallback: ['openalex', 'datacite', 'exa_mcp'],
              includeAnchors: false,
            }
          : {
              primary: ['europe_pmc_patents', 'google_patents', 'crossref', 'parallel_mcp'],
              fallback: ['europe_pmc', 'datacite', 'openalex', 'exa_mcp'],
              includeAnchors: false,
            };
        break;
      case 'web_discovery':
        plan = {
          primary: ['crossref', 'parallel_mcp', 'exa_mcp'],
          fallback: ['europe_pmc', 'openalex', 'datacite'],
          includeAnchors: false,
        };
        break;
      case 'methodology':
        plan = {
          primary: ['openalex', 'crossref'],
          fallback: ['ncbi_eutils', 'hal', 'openaire'],
          includeAnchors: false,
        };
        break;
      case 'auto':
      default:
        plan = {
          primary: hasCjkQuery
            ? ['crossref', 'parallel_mcp', 'openalex', 'exa_mcp']
            : ['openalex', 'crossref'],
          fallback: ['parallel_mcp', 'exa_mcp', 'ncbi_eutils', 'arxiv', 'europe_pmc', 'hal', 'datacite'],
          includeAnchors: false,
        };
        break;
    }
  }
  let primaryList = [...plan.primary];
  let extraFallback = [];
  if (!hasBohrKey && !(hasExaKey && hasParallelKey) && hasCjkQuery && ['auto', 'biomed', 'materials_chem', 'econ_policy', 'methodology'].includes(effectiveMode)) {
    if (hasParallelKey && hasOpenAlexKey) {
      const rest = primaryList.filter(p => p !== 'parallel_paid' && p !== 'openalex');
      primaryList = ['parallel_paid', 'openalex', ...rest];
    } else if (hasParallelKey) {
      const rest = primaryList.filter(p => p !== 'parallel_paid' && p !== 'crossref');
      primaryList = ['parallel_paid', 'crossref', ...rest];
    } else if (hasExaKey && hasOpenAlexKey) {
      const rest = primaryList.filter(p => p !== 'exa_paid' && p !== 'openalex');
      primaryList = ['exa_paid', 'openalex', ...rest];
    } else if (hasExaKey) {
      const rest = primaryList.filter(p => p !== 'exa_paid' && p !== 'crossref');
      primaryList = ['exa_paid', 'crossref', ...rest];
    } else if (hasOpenAlexKey) {
      const rest = primaryList.filter(p => p !== 'openalex' && p !== 'crossref');
      primaryList = ['openalex', 'crossref', ...rest];
    } else {
      const rest = primaryList.filter(p => p !== 'crossref' && p !== 'parallel_mcp');
      primaryList = ['crossref', 'parallel_mcp', ...rest];
    }
  } else if (hasBohrKey && hasCjkQuery) {
    const rest = primaryList.filter(p => p !== 'bohr_paid');
    primaryList = ['bohr_paid', ...rest];
  }
  if (!hasAnyPaidSearch) {
    primaryList = orderWithKeylessOpenAlex(primaryList);
  }
  const primarySet = new Set(primaryList);
  let fallbackList = [...new Set([...extraFallback, ...plan.fallback])].filter(p => !primarySet.has(p));
  if (hasBohrKey || hasExaKey || hasParallelKey || hasOpenAlexKey) {
    const keepRegistryOrder = effectiveMode === 'econ_policy' && !hasAnyPaidSearch;
    if (!keepRegistryOrder) {
      fallbackList = [...fallbackList].sort((a, b) => tierScore(b) - tierScore(a));
    }
  } else {
    fallbackList = orderWithKeylessOpenAlex(fallbackList);
  }
  return {
    primary: primaryList,
    fallback: fallbackList,
    includeAnchors: plan.includeAnchors,
  };
}

async function runNamedProvider(name, query, ctx) {
  switch (name) {
    case 's2_lookup': {
      if (!s2RequestQueues.has(ctx.request)) s2RequestQueues.set(ctx.request, createS2Fetch(ctx.request));
      const timeout = AbortSignal.timeout(ctx.timeoutMs);
      const result = await searchS2(query, { ...ctx, apiKey: ctx.s2ApiKey, request: s2RequestQueues.get(ctx.request),
        signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout });
      return { provider: name, status: result.status, hits: result.results.map(row => normalizeCanonicalHit({
        title: row.title, authors: row.authors, year: row.year, venue: row.venue, canonical_url: row.url,
        identifiers: { doi: row.doi, pmid: row.pmid, pmcid: row.pmcid, arxiv: row.arxiv },
        summary: row.abstract ?? '', acquisition_level: row.abstract ? 'bibliographic_abstract' : 'bibliographic_metadata',
        fulltext_urls: row.open_access_pdf ? [{ format: 'pdf', url: row.open_access_pdf, source: name }] : [],
        sources_matched: [name], citable: true,
      })) };
    }
    case 'bohr_paid':
      return adapterBohrPaid(query, ctx);
    case 'exa_paid':
      return adapterExaPaid(query, ctx);
    case 'parallel_paid':
      return adapterParallelPaid(query, ctx);
    case 'openalex':
      return adapterOpenAlex(query, ctx);
    case 'crossref':
      return adapterCrossref(query, ctx);
    case 'ncbi_eutils':
      return adapterNcbiEutils(query, ctx);
    case 'europe_pmc':
      return adapterEuropePmc(query, ctx);
    case 'europe_pmc_patents':
      return adapterEuropePmc(query, { ...ctx, sourceFilter: 'SRC:PAT' });
    case 'arxiv':
      return adapterArxiv(query, ctx);
    case 'openaire':
      return adapterOpenAire(query, ctx);
    case 'datacite':
      return adapterDataCite(query, ctx);
    case 'hal':
      return adapterHal(query, ctx);
    case 'clinicaltrials_v2':
      return adapterClinicalTrials(query, ctx);
    case 'pubchem_chembl':
      return adapterPubChemAndChembl(query, ctx);
    case 'ietf':
      return adapterIetfRfc(query, ctx);
    case 'worldbank':
      return adapterWorldBank(query, ctx);
    case 'parallel_mcp':
      return adapterParallelMcp(query, ctx);
    case 'exa_mcp':
      return adapterExaMcp(query, ctx);
    case 'google_patents':
      return adapterGooglePatents(query, ctx);
    default:
      return { provider: name, status: 'unsupported_provider', url: '', hits: [] };
  }
}

export async function federatedSearch(params = {}, options = {}) {
  const {
    query,
    mode = 'auto',
    discipline,
    limit = 10,
    exact_title: exactTitle = false,
    requested_doi: requestedDoi,
    published_from: from,
    published_to: to,
    enrich_oa: enrichOa = false,
    use_advanced: paramUseAdvanced = false,
    depth: paramDepth = 'standard',
    query_plan: paramQueryPlan,
  } = typeof params === 'string' ? { query: params } : (params ?? {});

  if (typeof query !== 'string' || !query.trim() || query.length > 1200) {
    throw new Error('Provide a search query of 1 to 1200 characters');
  }
  if (!SUPPORTED_SEARCH_MODES.includes(mode)) {
    throw new Error(`Invalid search mode "${mode}". Choose one of: ${SUPPORTED_SEARCH_MODES.join(', ')}`);
  }
  publicationWindow(from, to);

  const boundedLimit = Math.max(1, Math.min(25, Number(limit) || 10));

  const {
    signal,
    request = fetch,
    dbPath,
    enableMethodologyAnchors = false,
    enableJitter = false,
    jitterMaxMs = 500,
    providerTimeoutMs = null,
    totalTimeoutMs = null,
    providers: explicitProviders,
    depth: optionDepth,
    queryPlan: optionQueryPlan,
    cache: cacheEnabled = true,
    openalexApiKey = process.env.OPENALEX_API_KEYS?.trim() || process.env.OPENALEX_API_KEY?.trim() || '',
    bohrApiKey = process.env.BEAR_BOHRIUM_ACCESS_KEY?.trim() || process.env.BOHR_ACCESS_KEY?.trim() || '',
    exaApiKey = process.env.EXA_API_KEYS?.trim() || process.env.EXA_API_KEY?.trim() || '',
    parallelApiKey = process.env.PARALLEL_API_KEYS?.trim() || process.env.PARALLEL_API_KEY?.trim() || '',
    s2ApiKey = process.env.S2_API_KEYS?.trim() || process.env.S2_API_KEY?.trim() || '',
    exaKeyCooldownMs = 25000,
    useAdvanced: optionUseAdvanced = false,
    bohr: bohrOptions = {},
    contactEmail = '',
    stateRoot = null,
    runScope = 'default',
  } = options ?? {};
  const useAdvanced = Boolean(paramUseAdvanced || optionUseAdvanced);
  const bohrPolicy = bohrOptions?.policy === 'primary' ? 'primary' : 'gap_or_deep';

  const paperSession = options.paperSession;
  const preprintServer = options.preprintServer;
  if (preprintServer && !Object.hasOwn(PREPRINT_SOURCES, preprintServer)) throw new Error('Unknown preprint server');
  const useCache = Boolean(cacheEnabled);
  const depth = optionDepth ?? paramDepth ?? 'standard';
  if (!RETRIEVAL_DEPTHS.includes(depth)) throw new Error(`Invalid retrieval depth "${depth}"`);
  const queryPlan = optionQueryPlan ?? paramQueryPlan ?? buildRetrievalQueryPlan({ query, mode, depth });
  if (!RETRIEVAL_DEPTHS.includes(queryPlan.depth) || !Array.isArray(queryPlan.queries) || !queryPlan.queries.length) {
    throw new Error('Invalid retrieval query plan');
  }
  const cleanQuery = queryPlan.effective_query ?? query.trim();
  const effectiveRequestedDoi = normalizeDoi(requestedDoi) ?? normalizeDoi(cleanQuery);
  const exactIdentity = Boolean(effectiveRequestedDoi || exactTitle);

  if (Array.isArray(explicitProviders) && explicitProviders.length === 0) {
    const diagnostic = { provider: 'retrieval', status: 'rejected', reason_code: 'empty_provider_set', hit_count: 0 };
    const assessed = assessRetrieval({ queryPlan, diagnostics: [diagnostic], transportStatus: 'rejected' });
    return enforcePayloadCharBudget({
      ok: false,
      status: 'rejected',
      transport_status: 'rejected',
      mode,
      effective_mode: queryPlan.mode,
      query: cleanQuery,
      total_hits: 0,
      citable_hits: 0,
      results: [],
      providers_queried: [],
      provider_diagnostics: [diagnostic],
      diagnostics: assessed.diagnostics,
      query_plan: queryPlan,
      retrieval_assessment: assessed.assessment,
      degradations: assessed.degradations,
    });
  }

  const workCandidates = rawHits => {
    const hits = preprintServer ? rawHits.filter(hit => hit.structured_fields?.preprint_server === preprintServer) : rawHits;
    if (effectiveRequestedDoi) return hits.filter(hit => normalizeDoi(hit.identifiers?.doi ?? hit.doi) === effectiveRequestedDoi);
    if (exactTitle) return hits.filter(hit => matchesRequestedWork(hit, query, from, to));
    return hits;
  };

  const searchTiming = { slot_waits: [], permit_waits: [], jitter_ms: 0, start_ms: Date.now() };
  return await searchTimingStorage.run(searchTiming, async () => {
  if (enableJitter && !signal?.aborted) {
    const maxInitialJitter = Math.max(0, Math.min(500, Number(jitterMaxMs) || 500));
    const delayMs = !initialJitterDone && maxInitialJitter > 0
      ? Math.floor(Math.random() * maxInitialJitter)
      : 0;
    initialJitterDone = true;
    if (delayMs > 15) {
      const jitterStartMs = Date.now();
      await new Promise(resolveWait => {
        const t = setTimeout(resolveWait, delayMs);
        signal?.addEventListener('abort', () => { clearTimeout(t); resolveWait(); }, { once: true });
      });
      searchTiming.jitter_ms = Math.max(0, Date.now() - jitterStartMs);
    }
  }

  const effectiveMode = queryPlan.mode;
  const explicitAnchor = Array.isArray(explicitProviders) && explicitProviders.includes('methodology_anchors');
  const hasOpenAlexKey = Boolean(String(openalexApiKey ?? '').trim());
  const hasBohrKey = Boolean(String(bohrApiKey ?? '').trim());
  const hasExaKey = Boolean(String(exaApiKey ?? '').trim());
  const hasParallelKey = Boolean(String(parallelApiKey ?? '').trim());
  const plan = Array.isArray(explicitProviders)
    ? {
        primary: explicitProviders.filter(p => p !== 'methodology_anchors'),
        fallback: [],
        includeAnchors: explicitAnchor,
      }
    : planProvidersForMode(effectiveMode, { hasOpenAlexKey, hasBohrKey, hasExaKey, hasParallelKey, hasCjkQuery: /[\u4e00-\u9fff]/.test(cleanQuery), query: cleanQuery });

  const isWebDiscovery = effectiveMode === 'web_discovery';
  const resolvedTotalTimeoutMs = isWebDiscovery
    ? (Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0 ? Math.min(15000, totalTimeoutMs) : 15000)
    : (Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0 ? totalTimeoutMs : null);
  const effectiveSignal = resolvedTotalTimeoutMs
    ? (signal ? AbortSignal.any([signal, AbortSignal.timeout(resolvedTotalTimeoutMs)]) : AbortSignal.timeout(resolvedTotalTimeoutMs))
    : signal;
  const effectiveProviderTimeoutMs = Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
    ? providerTimeoutMs
    : (isWebDiscovery ? 12000 : 9000);

  const ctx = {
    exactTitle, preprintServer,
    mode: effectiveMode,
    depth,
    evidenceGap: Boolean(options.evidenceGap?.trim?.() || params?.evidence_gap?.trim?.()),
    from,
    to,
    limit: Math.min(8, boundedLimit),
    signal: effectiveSignal,
    request,
    timeoutMs: effectiveProviderTimeoutMs,
    contactEmail: politeContactEmail(contactEmail),
    openalexApiKey: String(openalexApiKey ?? '').trim(),
    bohrApiKey: String(bohrApiKey ?? '').trim(),
    bohr: bohrOptions,
    stateRoot,
    runScope,
    exaApiKey: String(exaApiKey ?? '').trim(),
    parallelApiKey: String(parallelApiKey ?? '').trim(),
    s2ApiKey: String(s2ApiKey ?? '').trim(),
    ncbiApiKey: options.ncbiApiKey || '',
    exaKeyCooldownMs,
  };

  const collectedHits = [];
  const discoveries = new Map();
  const providerDiagnostics = [];
  const providersQueried = [];
  let harvestedSeeds = { dois: [], pmids: [], rfcs: [] };

  // 1. Run a bounded initial batch, then fill observed evidence gaps. Provider
  // order comes from the domain route intersected with the caller's allow set;
  // an empty intersection is handled before this function and never falls back.
  let providerTasks = [];
  const depthPolicy = DEPTH_POLICY[depth];
  const routedProviders = [...new Set([...plan.primary, ...plan.fallback])].filter(provider => provider !== 'methodology_anchors');
  const healthyProviders = routedProviders.filter(provider => !isProviderCooledDown(provider));
  const cooledProviders = routedProviders.filter(provider => isProviderCooledDown(provider));
  const orderedProviders = [...healthyProviders, ...cooledProviders];
  const ADVANCED_PRIORITY = { bohr_paid: 0, exa_paid: 1, parallel_paid: 2 };
  const isAdvancedProvider = p => Object.hasOwn(ADVANCED_PRIORITY, p);
  const deferredPaid = options.paidFallback
    ? orderedProviders
        .filter(p => isAdvancedProvider(p) && !(p === 'bohr_paid' && bohrPolicy === 'primary'))
        .sort((a, b) => ADVANCED_PRIORITY[a] - ADVANCED_PRIORITY[b])
    : [];
  const providerQueue = orderedProviders.filter(p => !deferredPaid.includes(p));
  const firstBatchSize = Math.min(depthPolicy.initial_providers, options.initialProviderLimit || depthPolicy.initial_providers);
  const initialProviders = providerQueue.slice(0, firstBatchSize);
  if (bohrPolicy === 'primary' && providerQueue.includes('bohr_paid') && !initialProviders.includes('bohr_paid')) {
    initialProviders.unshift('bohr_paid');
  }
  const openalexPairedWithFastWeb = initialProviders.includes('openalex')
    && (initialProviders.includes('exa_paid') || initialProviders.includes('parallel_paid'));
  const parallelPaidWithExa = initialProviders.includes('exa_paid')
    && initialProviders.includes('parallel_paid')
    && !isProviderCooledDown('exa_paid');

  const canUseBaseCache = useCache && !initialProviders.some(isAdvancedProvider);
  const baseCacheKey = JSON.stringify({
    reqTag: requestCacheTag(request),
    exactTitle,
    requestedDoi: effectiveRequestedDoi,
    preprintServer: preprintServer ?? null,
    q: cleanQuery.toLowerCase(),
    mode,
    depth,
    queries: queryPlan.queries,
    discipline: discipline ?? null,
    from: from ?? null,
    to: to ?? null,
    limit: boundedLimit,
    freeQueue: providerQueue.filter(p => !isAdvancedProvider(p)),
    initialProviderLimit: options.initialProviderLimit ?? null,
    enableMethodologyAnchors: Boolean(enableMethodologyAnchors),
    dbPath: dbPath ?? null,
  });

  let usedBaseCache = false;
  let usedBaseCacheStep3Done = false;
  if (canUseBaseCache && searchQueryCache.has(baseCacheKey)) {
    const cachedEntry = searchQueryCache.get(baseCacheKey);
    if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
      collectedHits.push(...cachedEntry.hits.map(h => ({ ...h })));
      providerDiagnostics.push(...cachedEntry.diagnostics.map(d => ({ ...d })));
      providersQueried.push(...cachedEntry.providersQueried);
      for (const [k, vals] of cachedEntry.discoveries) discoveries.set(k, new Set(vals));
      harvestedSeeds = {
        dois: [...(cachedEntry.harvestedSeeds?.dois ?? [])],
        pmids: [...(cachedEntry.harvestedSeeds?.pmids ?? [])],
        rfcs: [...(cachedEntry.harvestedSeeds?.rfcs ?? [])],
      };
      usedBaseCache = true;
      usedBaseCacheStep3Done = Boolean(cachedEntry.step3Done);
    } else {
      searchQueryCache.delete(baseCacheKey);
    }
  }

  let taskIndex = 0;
  const keepExactQuery = Boolean(effectiveRequestedDoi || exactTitle || (queryPlan.identifiers?.length > 0));
  const queryForTask = () => (keepExactQuery ? cleanQuery : queryPlan.queries[taskIndex++ % queryPlan.queries.length]);
  const addProviderTask = (provider, fallback = false) => {
    const providerQuery = provider === 'bohr_paid'
      ? (queryPlan.original_query?.trim() || cleanQuery)
      : queryForTask();
    providersQueried.push(provider);
    let promise;
    if (provider === 'mediawiki_seed') {
      promise = harvestMediaWikiSeedIdentifiers(providerQuery, { ...ctx, timeoutMs: Math.min(2500, ctx.timeoutMs) }).then(seedRes => {
        harvestedSeeds = seedRes;
        return { provider, status: seedRes.status, url: 'https://en.wikipedia.org/w/api.php', hits: [] };
      });
    } else {
      const providerCtx = provider === 'openalex' && openalexPairedWithFastWeb
        ? { ...ctx, timeoutMs: Math.min(5000, ctx.timeoutMs) }
        : (provider === 'parallel_paid' ? { ...ctx, pairedWithExa: parallelPaidWithExa } : ctx);
      promise = runNamedProvider(provider, providerQuery, providerCtx);
    }
    providerTasks.push({ provider, query: providerQuery, promise, fallback });
  };

  const settleProviderTasks = async tasks => {
    const settled = await Promise.allSettled(tasks.map(task => task.promise));
    for (let index = 0; index < settled.length; index++) {
      const outcome = settled[index];
      const task = tasks[index];
      if (outcome.status === 'rejected') {
        providerDiagnostics.push({
          provider: task.provider,
          status: 'rejected_promise',
          reason_code: 'provider_promise_rejected',
          error_code: safeReasonCode(outcome.reason?.code, 'provider_promise_rejected'),
          query: task.query,
          hit_count: 0,
          ...(task.fallback ? { fallback: true } : {}),
        });
        continue;
      }
      const value = outcome.value;
      if (!value || typeof value !== 'object' || !Array.isArray(value.hits) || typeof value.status !== 'string') {
        providerDiagnostics.push({
          provider: task.provider,
          status: 'invalid_provider_response',
          reason_code: 'invalid_provider_response',
          query: task.query,
          hit_count: 0,
          ...(task.fallback ? { fallback: true } : {}),
        });
        continue;
      }
      providerDiagnostics.push({
        provider: task.provider,
        status: safeReasonCode(value.status, 'invalid_provider_response'),
        query: task.query,
        hit_count: value.hits.length,
        ...(value.url ? { url: sanitizeDiagnosticUrl(value.url) } : {}),
        ...(Number.isSafeInteger(value.http_status) ? { http_status: value.http_status } : {}),
        ...(Number.isSafeInteger(value.retry_after_ms) ? { retry_after_ms: value.retry_after_ms } : {}),
        ...(value.reason_code ? { reason_code: safeReasonCode(value.reason_code) } : {}),
        ...(value.error_code ? { error_code: safeReasonCode(value.error_code) } : {}),
        ...(typeof value.error_detail === 'string' && value.error_detail ? { error_detail: value.error_detail.slice(0, 300) } : {}),
        ...(typeof value.task_id === 'string' && value.task_id ? { task_id: value.task_id.slice(0, 80) } : {}),
        ...(task.fallback ? { fallback: true } : {}),
      });
      for (const hit of value.hits) {
        for (const key of identityKeysForHit(hit)) {
          if (!discoveries.has(key)) discoveries.set(key, new Set());
          discoveries.get(key).add(task.provider);
        }
      }
      collectedHits.push(...value.hits);
    }
  };

  if (!usedBaseCache) {
    const anchorsConfiguredAvailable = Boolean(enableMethodologyAnchors === true && typeof dbPath === 'string' && dbPath.trim() && existsSync(dbPath));
    if (mode === 'methodology' || explicitAnchor) {
      if (anchorsConfiguredAvailable) {
        const inferredDiscipline = discipline ?? DISCIPLINE_ALIASES[effectiveMode] ?? undefined;
        providersQueried.push('methodology_anchors');
        providerTasks.push({
          provider: 'methodology_anchors',
          query: cleanQuery,
          promise: searchMethodologyAnchors(cleanQuery, {
            dbPath,
            discipline: inferredDiscipline,
            limit: mode === 'methodology'
              ? (boundedLimit >= 4 ? Math.min(Math.max(4, Math.ceil(boundedLimit * 0.6)), boundedLimit - 2, 8) : boundedLimit)
              : Math.min(4, boundedLimit),
            signal: effectiveSignal,
          }).then(hits => ({
            provider: 'methodology_anchors',
            status: hits.length ? 'completed' : 'empty',
            url: 'sqlite://methodology-anchors',
            hits,
          })),
        });
      } else {
        providerDiagnostics.push({ provider: 'methodology_anchors', status: 'unavailable', reason_code: 'local_sqlite_unavailable', hit_count: 0 });
      }
    }

    // Exact DOI fast path: resolve via direct DOI filter / works/{doi} with non-tripping early exit.
    let ranExactDoiFastPath = false;
    if (effectiveRequestedDoi && !preprintServer) {
      const exactProviders = ['openalex', 'crossref'].filter(p => providerQueue.includes(p));
      if (exactProviders.length > 0) {
        ranExactDoiFastPath = true;
        const earlyExitCtrl = new AbortController();
        let graceTimer = null;
        const triggerEarlyExit = hitList => {
          if (!Array.isArray(hitList) || !hitList.length || earlyExitCtrl.signal.aborted) return;
          const hasAbstract = hitList.some(h => typeof h.summary === 'string' && h.summary.trim().length >= 80);
          if (hasAbstract) {
            if (graceTimer) clearTimeout(graceTimer);
            earlyExitCtrl.abort();
          } else if (!graceTimer) {
            graceTimer = setTimeout(() => { earlyExitCtrl.abort(); }, 350);
          }
        };
        const fastTasks = exactProviders.map(provider => {
          providersQueried.push(provider);
          const lookupPromise = (provider === 'openalex'
            ? lookupOpenAlexDois([effectiveRequestedDoi], { ...ctx, includeRetracted: true, earlyExitSignal: earlyExitCtrl.signal, maxDois: 1 })
            : lookupCrossrefDois([effectiveRequestedDoi], { ...ctx, earlyExitSignal: earlyExitCtrl.signal, maxDois: 1 }))
            .then(hits => {
              const matched = hits.filter(h => normalizeDoi(h?.identifiers?.doi ?? h?.doi) === effectiveRequestedDoi);
              if (matched.length) triggerEarlyExit(matched);
              return { provider, status: matched.length ? 'completed' : (earlyExitCtrl.signal.aborted ? 'early_exit_cancelled' : 'empty'), hits: matched };
            });
          return { provider, query: effectiveRequestedDoi, promise: lookupPromise, fallback: false };
        });
        try {
          await settleProviderTasks(fastTasks);
        } finally {
          if (graceTimer) clearTimeout(graceTimer);
        }
      }
    }

    if (!ranExactDoiFastPath) {
      for (const provider of initialProviders) addProviderTask(provider);
      await settleProviderTasks(providerTasks);
    }

    const queriedInitialSet = new Set(ranExactDoiFastPath ? ['openalex', 'crossref'].filter(p => providerQueue.includes(p)) : initialProviders);
    const remainingProviders = providerQueue.filter(provider => !queriedInitialSet.has(provider));
    const abstractRichProviders = ['openalex', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'crossref', 'openaire', 'hal', 'datacite'];
    let gapRounds = 0;
    let extraVariantRounds = 0;
    while (gapRounds < depthPolicy.max_rounds && !effectiveSignal?.aborted) {
      const interim = assessRetrieval({
        queryPlan,
        results: workCandidates(collectedHits),
        diagnostics: providerDiagnostics,
        providersQueried: [...new Set(providersQueried)],
        transportStatus: 'completed',
        exactIdentity,
      });
      if (interim.assessment.sufficiency.missing.length === 0) break;
      providerTasks = [];
      if (remainingProviders.length) {
        const missing = interim.assessment.sufficiency.missing;
        const preferAbstract = missing.includes('substantive_evidence') || missing.includes('claim_ready_evidence');
        remainingProviders.sort((a, b) => {
          if (preferAbstract) {
            const aRank = abstractRichProviders.indexOf(a);
            const bRank = abstractRichProviders.indexOf(b);
            if ((aRank >= 0) !== (bRank >= 0)) return aRank >= 0 ? -1 : 1;
            if (aRank >= 0 && bRank >= 0 && aRank !== bRank) return aRank - bRank;
          }
          return Number(isProviderCooledDown(a)) - Number(isProviderCooledDown(b));
        });
        const batch = remainingProviders.splice(0, depthPolicy.batch_size);
        for (const provider of batch) addProviderTask(provider, true);
      } else if (!keepExactQuery && extraVariantRounds < depthPolicy.max_rounds && queryPlan.variants.length) {
        const provider = initialProviders.find(candidate => candidate !== 'mediawiki_seed' && candidate !== 'methodology_anchors' && !isAdvancedProvider(candidate));
        if (!provider) break;
        addProviderTask(provider, true);
        extraVariantRounds++;
      } else {
        break;
      }
      if (!providerTasks.length) break;
      await settleProviderTasks(providerTasks);
      gapRounds++;
    }

    // Cache ONLY pure free-source base discovery hits (before paperSession/paid merge) with 10-min TTL.
    if (canUseBaseCache && !effectiveSignal?.aborted) {
      const liveDiagnostics = providerDiagnostics.filter(d => !(d.provider === 'methodology_anchors' && d.status === 'unavailable'));
      const hasTransientIssue = liveDiagnostics.some(d =>
        /cooldown|429|timeout|error|busy|aborted|rejected|invalid|401|402|403|quota|auth|5\d\d/i.test(String(d.status ?? ''))
      );
      const allCleanEmpty = collectedHits.length === 0
        && liveDiagnostics.length > 0
        && !hasTransientIssue
        && liveDiagnostics.every(d => d.status === 'completed' || d.status === 'empty' || d.status === 'early_exit_cancelled');
      const ttlMs = collectedHits.length > 0 ? 600_000 : (allCleanEmpty ? 300_000 : 20_000);
      if (searchQueryCache.size >= 96) {
        searchQueryCache.delete(searchQueryCache.keys().next().value);
      }
      searchQueryCache.set(baseCacheKey, {
        hits: collectedHits.map(h => ({ ...h })),
        diagnostics: providerDiagnostics.map(d => ({ ...d })),
        providersQueried: [...providersQueried],
        discoveries: [...discoveries.entries()].map(([k, s]) => [k, [...s]]),
        harvestedSeeds: {
          dois: [...(harvestedSeeds.dois ?? [])],
          pmids: [...(harvestedSeeds.pmids ?? [])],
          rfcs: [...(harvestedSeeds.rfcs ?? [])],
        },
        expiresAt: Date.now() + ttlMs,
      });
    }
  }

  // Public indexes get the first opportunity for every query, even when paid
  // credentials exist. Never buy another copy of an already identified paper.
  const matchParams = { query, exactTitle, requestedDoi: effectiveRequestedDoi, from, to, preprintServer, providers: orderedProviders };
  let reused = [];
  const paidAttempts = [];
  const skippedRepeat = [];
  const nearCandidates = () => {
    if (!exactTitle || effectiveRequestedDoi || !options.paidFallback || workCandidates(collectedHits).length) return [];
    return mergeCanonicalHits(collectedHits.filter(hit => reusablePaper(hit, matchParams))).slice(0, 3);
  };
  const finishDiscovery = async () => {
    reused = paperSession?.matching(matchParams) ?? [];
    if (options.evidenceGap && !exactTitle && !effectiveRequestedDoi) reused = [];
    for (const hit of reused) {
      collectedHits.push(hit);
      for (const key of identityKeysForHit(hit)) {
        if (!discoveries.has(key)) discoveries.set(key, new Set());
        for (const source of hit.discovered_by ?? []) discoveries.get(key).add(source);
      }
    }
    const hasEvidenceGap = Boolean(options.evidenceGap?.trim());
    for (const provider of deferredPaid) {
      if (effectiveSignal?.aborted) break;
      const candidates = workCandidates(collectedHits);
      if ((exactTitle || effectiveRequestedDoi) && candidates.length && !useAdvanced) break;
      if (!hasEvidenceGap && !useAdvanced && nearCandidates().length === 1) break;
      const mergedCandidates = mergeCanonicalHits(candidates);
      const { assessment } = assessRetrieval({ queryPlan, results: mergedCandidates, diagnostics: providerDiagnostics,
        providersQueried, transportStatus: 'completed', exactIdentity });
      const citableWithAbstractCount = mergedCandidates.filter(h =>
        h.citable && ['abstract', 'fulltext', 'structured_registry'].includes(h.claim_scope) && String(h.summary ?? '').trim().length >= 80
      ).length;
      const needsFallback = hasEvidenceGap
        || useAdvanced
        || citableWithAbstractCount === 0
        || assessment.sufficiency.missing.length > 0;
      if (!needsFallback) break;
      const attempt = { provider, query, exactTitle, from, to, depth, limit: boundedLimit, mode: effectiveMode, gap: options.evidenceGap || '', useAdvanced };
      if (paperSession?.alreadySearched(attempt)) {
        skippedRepeat.push(provider);
        continue;
      }
      providerTasks = [];
      addProviderTask(provider, true);
      await settleProviderTasks(providerTasks);
      const diagnostic = providerDiagnostics.at(-1);
      if (diagnostic?.provider === provider) {
        diagnostic.fallback_reason = options.evidenceGap || (useAdvanced ? 'use_advanced_requested' : 'open_evidence_insufficient');
        if (['completed', 'empty'].includes(diagnostic.status) && paperSession) {
          const completed = { ...attempt, at: Date.now() };
          paidAttempts.push(completed);
          paperSession.recordAttempt(completed);
        }
        // Once an advanced provider returns completed hits, stop rather than burning multiple paid providers in a row.
        if (diagnostic.status === 'completed' && diagnostic.hit_count > 0) break;
      }
    }
    // Make the discoveries visible before another concurrent lookup can spend.
    paperSession?.remember([...workCandidates(collectedHits), ...nearCandidates()].map(hit => ({
      ...hit, discovered_by: [...new Set(identityKeysForHit(hit).flatMap(key => [...(discoveries.get(key) ?? [])]))],
    })));
  };
  if (paperSession && deferredPaid.length) await paperSession.beforePaid(finishDiscovery);
  else await finishDiscovery();
  // 3. Bibliographic verification / upgrade pass for embedded DOIs/PMIDs from web_discovery or partial paid hits (missing year/authors) first, then MediaWiki seeds
  const hasCompleteBib = h => Boolean(
    (h?.citable || (exactIdentity && h?.evidence_scope === 'metadata_only_do_not_cite_claims'))
    && Number.isInteger(h?.year)
    && Array.isArray(h?.authors)
    && h.authors.length > 0,
  );
  const knownVerifiedDois = new Set(
    collectedHits.filter(h => hasCompleteBib(h) && h.identifiers.doi).map(h => h.identifiers.doi),
  );
  const candidateDoisToVerify = [...new Set([
    ...collectedHits
      .filter(h => !hasCompleteBib(h) && h.identifiers.doi)
      .map(h => h.identifiers.doi),
    ...harvestedSeeds.dois,
  ])].filter(d => d && !knownVerifiedDois.has(d));

  const knownVerifiedPmids = new Set(
    collectedHits.filter(h => hasCompleteBib(h) && h.identifiers.pmid).map(h => h.identifiers.pmid),
  );
  const candidatePmidsToVerify = [...new Set([
    ...collectedHits
      .filter(h => !hasCompleteBib(h) && h.identifiers.pmid)
      .map(h => h.identifiers.pmid),
    ...harvestedSeeds.pmids,
  ])].filter(p => p && !knownVerifiedPmids.has(p));

  if (!(usedBaseCacheStep3Done && reused.length === 0 && paidAttempts.length === 0) && (candidateDoisToVerify.length > 0 || candidatePmidsToVerify.length > 0) && !effectiveSignal?.aborted) {
    const allowedUpgradeProviders = Array.isArray(explicitProviders) ? new Set(explicitProviders) : null;
    const canUpgradeWith = p => !allowedUpgradeProviders || allowedUpgradeProviders.has(p);
    const upgradeTasks = [];
    const batchDois = candidateDoisToVerify.slice(0, 16);
    if (batchDois.length > 0) {
      if (canUpgradeWith('crossref')) upgradeTasks.push({ provider: 'crossref', promise: lookupCrossrefDois(batchDois, ctx) });
      if (canUpgradeWith('openalex')) upgradeTasks.push({ provider: 'openalex', promise: lookupOpenAlexDois(batchDois, ctx) });
    }
    if (candidatePmidsToVerify.length > 0 && (canUpgradeWith('pubmed') || canUpgradeWith('ncbi_eutils'))) {
      upgradeTasks.push({
        provider: 'ncbi_eutils',
        promise: adapterNcbiEutils(cleanQuery, { ...ctx, pmids: candidatePmidsToVerify.slice(0, 8) }).then(r => r.hits),
      });
    }
    const upgradedSettled = await Promise.allSettled(upgradeTasks.map(task => task.promise));
    const resolvedWithAbstractDois = new Set();
    const resolvedWithOaDois = new Set();
    const trackResolvedHit = h => {
      const d = h?.identifiers?.doi;
      if (!d) return;
      if (typeof h.summary === 'string' && h.summary.trim().length >= 120) {
        resolvedWithAbstractDois.add(d);
      }
      if (h.open_access === true || (Array.isArray(h.fulltext_urls) && h.fulltext_urls.some(f => f?.format === 'pdf' || f?.format === 'xml'))) {
        resolvedWithOaDois.add(d);
      }
    };
    for (let index = 0; index < upgradedSettled.length; index++) {
      const outcome = upgradedSettled[index];
      if (outcome.status === 'rejected') {
        providerDiagnostics.push({
          provider: upgradeTasks[index].provider,
          status: 'rejected_promise',
          reason_code: 'provider_lookup_rejected',
          error_code: safeReasonCode(outcome.reason?.code, 'provider_lookup_rejected'),
          query: cleanQuery,
          hit_count: 0,
        });
      } else if (Array.isArray(outcome.value)) {
        for (const h of outcome.value) trackResolvedHit(h);
        collectedHits.push(...outcome.value);
      }
    }
    const missingAbstractDois = batchDois.filter(d => !resolvedWithAbstractDois.has(d));
    if (missingAbstractDois.length > 0 && canUpgradeWith('europe_pmc') && !effectiveSignal?.aborted) {
      const epmcFallback = await lookupEuropePmcDois(missingAbstractDois, ctx).catch(error => {
        providerDiagnostics.push({ provider: 'europe_pmc', status: 'rejected_promise', reason_code: 'provider_lookup_rejected', error_code: safeReasonCode(error?.code, 'provider_lookup_rejected'), query: cleanQuery, hit_count: 0 });
        return [];
      });
      for (const h of epmcFallback) trackResolvedHit(h);
      collectedHits.push(...epmcFallback);
    }
    const remainingForS2 = batchDois.filter(d => !resolvedWithAbstractDois.has(d) || !resolvedWithOaDois.has(d));
    if (remainingForS2.length > 0 && ctx.s2ApiKey && canUpgradeWith('s2_lookup') && !effectiveSignal?.aborted) {
      const s2Fallback = await lookupSemanticScholarDois(remainingForS2, ctx).catch(error => {
        providerDiagnostics.push({ provider: 's2_lookup', status: 'rejected_promise', reason_code: 'provider_lookup_rejected', error_code: safeReasonCode(error?.code, 'provider_lookup_rejected'), query: cleanQuery, hit_count: 0 });
        return [];
      });
      collectedHits.push(...s2Fallback);
    }
  }

  // 3b. Title-based bibliographic upgrade for DOI-less publisher pages (e.g. ScienceDirect PII / MDPI / IEEE)
  const doiLessPublisherHits = collectedHits.filter(h =>
    !h.citable && !h.identifiers.doi && !h.identifiers.pmid && !h.identifiers.arxiv &&
    h.title && h.title.length >= 24 &&
    /(?:sciencedirect\.com\/science\/article\/pii\/|mdpi\.com\/\d{4}-\d{3}[\dX]\/|ieeexplore\.ieee\.org\/document\/|link\.springer\.com\/|onlinelibrary\.wiley\.com\/|pubs\.acs\.org\/|pubs\.rsc\.org\/|nature\.com\/articles\/)/i.test(h.canonical_url ?? '')
  ).slice(0, 4);

  const allowOpenAlexTitleUpgrade = !Array.isArray(explicitProviders) || explicitProviders.includes('openalex');
  if (hasOpenAlexKey && allowOpenAlexTitleUpgrade && doiLessPublisherHits.length > 0 && !effectiveSignal?.aborted) {
    const titleUpgrades = await Promise.allSettled(doiLessPublisherHits.map(async h => {
      const cleanTitle = h.title
        .replace(/\s*(?:[-|–—]\s*(?:ScienceDirect|SpringerLink|MDPI|IEEE Xplore|ACS Publications|Wiley Online Library|RSC Publishing|Nature)).*$/i, '')
        .replace(/[,;:()[\]{}"']/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const words = (cleanTitle.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter(w => !/^(?:study|analysis|based|using|with|from|into|effect|effects)$/.test(w));
      if (words.length < 3) return null;
      const mailto = politeContactEmail(ctx.contactEmail);
      const oaUrl = new URL('https://api.openalex.org/works');
      oaUrl.search = new URLSearchParams({
        search: cleanTitle.slice(0, 180),
        per_page: '3',
        select: 'id,doi,ids,title,publication_year,authorships,primary_location,best_oa_location,abstract_inverted_index,is_retracted',
        ...(mailto ? { mailto } : {}),
      });
      const res = await fetchOpenAlexWithKeylessFallback('openalex', oaUrl.href, {
        openalexApiKey: hasOpenAlexKey ? openalexApiKey : '',
        signal: effectiveSignal,
        request,
        timeoutMs: Math.min(5500, effectiveProviderTimeoutMs),
      });
      if (!res.ok || !Array.isArray(res.payload?.results)) return null;
      for (const row of res.payload.results) {
        if (!row?.title || row.is_retracted === true) continue;
        const doi = normalizeDoi(row.doi ?? row.ids?.doi);
        if (!doi) continue;
        const candLower = row.title.toLowerCase();
        const overlap = words.filter(w => candLower.includes(w)).length;
        if (overlap >= Math.max(3, Math.ceil(words.length * 0.75))) {
          const abstract = reconstructOpenAlexAbstract(row.abstract_inverted_index);
          return normalizeCanonicalHit({
            kind: 'scholarly_work',
            acquisition_level: abstract ? 'bibliographic_abstract' : 'bibliographic_metadata',
            citable: true,
            title: row.title,
            authors: (Array.isArray(row.authorships) ? row.authorships : []).map(a => a?.author?.display_name).filter(Boolean),
            year: row.publication_year,
            venue: row.primary_location?.source?.display_name ?? null,
            identifiers: { doi, pmid: normalizePmid(row.ids?.pmid), pmcid: normalizePmcid(row.ids?.pmcid) },
            canonical_url: `https://doi.org/${doi}`,
            fulltext_urls: [{ format: 'landing', url: h.canonical_url, source: 'publisher' }],
            summary: abstract || h.summary,
            sources_matched: [...h.sources_matched, 'openalex'],
          });
        }
      }
      return null;
    }));
    for (const tu of titleUpgrades) {
      if (tu.status === 'rejected') {
        providerDiagnostics.push({ provider: 'openalex', status: 'rejected_promise', reason_code: 'provider_lookup_rejected', error_code: safeReasonCode(tu.reason?.code, 'provider_lookup_rejected'), query: cleanQuery, hit_count: 0 });
      } else if (tu.value) {
        // Store candidate_doi on discovery hit without promoting it into identifiers.doi until fetched/verified.
        const orig = doiLessPublisherHits.find(h => tu.value.fulltext_urls.some(f => f.url === h.canonical_url));
        if (orig && !orig.candidate_doi) orig.candidate_doi = tu.value.identifiers.doi;
        collectedHits.push(tu.value);
      }
    }
  }

  if (!usedBaseCache && canUseBaseCache && reused.length === 0 && paidAttempts.length === 0 && !effectiveSignal?.aborted && searchQueryCache.has(baseCacheKey)) {
    const existing = searchQueryCache.get(baseCacheKey);
    if (existing) {
      searchQueryCache.set(baseCacheKey, {
        ...existing,
        hits: collectedHits.map(h => ({ ...h })),
        diagnostics: providerDiagnostics.map(d => ({ ...d })),
        step3Done: true,
      });
    }
  }

  // 4. Cross-source deduplication, claim-scope normalization and relevance filtering.
  const candidatePool = exactTitle
    ? collectedHits
    : collectedHits.filter(h => !isSupplementaryComponentHit({
      doi: h?.identifiers?.doi,
      title: h?.title,
      type: h?.structured_fields?.type,
    }));
  const mergedAll = mergeCanonicalHits(workCandidates(candidatePool));
  const transportStatus = signal?.aborted ? 'cancelled' : effectiveSignal?.aborted ? 'failed' : 'completed';
  const assessed = assessRetrieval({
    queryPlan,
    results: mergedAll,
    diagnostics: providerDiagnostics,
    providersQueried: [...new Set(providersQueried)],
    transportStatus,
    exactIdentity,
  });
  const isProtocolDoi = h => /^10\.17504\/protocols\.io\./i.test(String(h?.identifiers?.doi ?? ''));
  const rankedResults = [...assessed.normalized_results].sort((a, b) => {
    if (Boolean(a.citable) !== Boolean(b.citable)) return a.citable ? -1 : 1;
    const aSm = (a.sources_matched ?? []).includes('bohr_paid');
    const bSm = (b.sources_matched ?? []).includes('bohr_paid');
    if (aSm !== bSm && (useAdvanced || Boolean(options.evidenceGap?.trim()) || bohrPolicy === 'primary')) {
      return aSm ? -1 : 1;
    }
    const aScore = Number.isFinite(a.relevance_score) ? a.relevance_score : 0;
    const bScore = Number.isFinite(b.relevance_score) ? b.relevance_score : 0;
    if (Math.abs(bScore - aScore) >= 0.25) return bScore - aScore;
    const aProto = isProtocolDoi(a);
    const bProto = isProtocolDoi(b);
    if (Boolean(a.citable) && Boolean(b.citable) && aProto !== bProto) return aProto ? 1 : -1;
    if (Math.abs(bScore - aScore) >= 0.15) return bScore - aScore;
    const lp = (LEVEL_PRIORITY[b.acquisition_level] ?? 0) - (LEVEL_PRIORITY[a.acquisition_level] ?? 0);
    if (lp !== 0) return lp;
    if (aSm !== bSm) return aSm ? -1 : 1;
    return (b.sources_matched?.length ?? 0) - (a.sources_matched?.length ?? 0);
  });
  let mergedHits = rankedResults.slice(0, boundedLimit);

  // 5. Optional Tier1/Tier2/Tier3 OA full-text link enrichment on top DOI hits
  if (enrichOa && mergedHits.some(h => h.identifiers.doi) && !signal?.aborted) {
    const oaSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(6500)]) : AbortSignal.timeout(6500);
    const enriched = await enrichOpenAccessLinks(mergedHits, {
      signal: oaSignal,
      request,
      timeoutMs: 6500,
      openalexApiKey,
      s2ApiKey: ctx.s2ApiKey,
      contactEmail: ctx.contactEmail,
      allowedProviders: explicitProviders,
    });
    if (Array.isArray(enriched.results)) {
      mergedHits = enriched.results;
    }
  }

  // Re-assign sequential clean hit_ids (hit_1 .. hit_N)
  const finalHits = mergedHits.map((h, idx) => ({
    ...h,
    discovered_by: [...new Set(identityKeysForHit(h).flatMap(key => [...(discoveries.get(key) ?? [])]))],
    hit_id: `hit_${idx + 1}`,
  }));

  const titleCandidates = nearCandidates().map(h => ({ ...h,
    discovered_by: [...new Set(identityKeysForHit(h).flatMap(key => [...(discoveries.get(key) ?? [])]))],
  }));
  paperSession?.remember([...finalHits, ...titleCandidates]);
  const providerSlotWaitMs = mergeWaitIntervalsMs(searchTiming.slot_waits);
  const globalPermitWaitMs = mergeWaitIntervalsMs(searchTiming.permit_waits);
  const timing = {
    provider_slot_wait_ms: providerSlotWaitMs,
    global_permit_wait_ms: globalPermitWaitMs,
    queue_wait_ms: mergeWaitIntervalsMs([...searchTiming.slot_waits, ...searchTiming.permit_waits]),
    jitter_ms: searchTiming.jitter_ms,
    elapsed_ms: Math.max(0, Date.now() - searchTiming.start_ms),
  };

  const assessment = {
    ...assessed.assessment,
    counts: { ...assessed.assessment.counts, returned_hits: finalHits.length },
  };
  const responsePayload = enforcePayloadCharBudget({
    ok: !['failed', 'rejected', 'cancelled'].includes(assessment.status),
    status: transportStatus === 'cancelled' ? 'cancelled' : transportStatus === 'failed' ? 'failed' : finalHits.length > 0 ? 'completed' : 'empty',
    transport_status: transportStatus,
    mode,
    effective_mode: effectiveMode,
    query: cleanQuery,
    ...(usedBaseCache && paidAttempts.length === 0 ? { cached: true } : {}),
    ...(paidAttempts.length ? { paid_attempts: paidAttempts } : {}),
    ...(skippedRepeat.length ? { paid_repeat_skipped: skippedRepeat } : {}),
    ...(titleCandidates.length ? { title_candidates: titleCandidates.map(hit => ({ ...hit, summary: hit.summary.slice(0, 512), fulltext_urls: hit.fulltext_urls.slice(0, 2) })) } : {}),
    ...(reused.length ? { reused_dois: [...new Set(reused.map(hit => hit.identifiers.doi))] } : {}),
    total_hits: finalHits.length,
    citable_hits: finalHits.filter(h => h.citable).length,
    timing,
    results: finalHits,
    providers_queried: [...new Set(providersQueried)],
    provider_diagnostics: providerDiagnostics,
    diagnostics: assessed.diagnostics,
    query_plan: queryPlan,
    retrieval_assessment: assessment,
    degradations: assessed.degradations,
  });
  if (responsePayload.results.length !== finalHits.length) {
    const truncation = {
      capability: 'retrieval.payload_budget',
      reason_code: 'payload_budget_truncated',
      impact: `The embedded payload budget retained ${responsePayload.results.length} of ${finalHits.length} relevant hits`,
      retryable: false,
    };
    responsePayload.degradations = uniqueDegradations([...responsePayload.degradations, truncation]);
    responsePayload.retrieval_assessment = {
      ...responsePayload.retrieval_assessment,
      counts: { ...responsePayload.retrieval_assessment.counts, returned_hits: responsePayload.results.length },
      degradations: responsePayload.degradations,
    };
  }

  return responsePayload;
  });
}

/**
 * Batch citation verification lookup over OpenAlex, Crossref, arXiv (id_list), and NCBI efetch.
 * Respects allowedProviders, isolates special-char DOIs (e.g. Wiley SICI) onto single-DOI endpoints,
 * and explicitly preserves OpenAlex retracted records (structured_fields.is_retracted = true).
 */
export async function batchLookupCitationsFromProviders(entries = [], {
  allowedProviders = null,
  openalexApiKey = process.env.OPENALEX_API_KEYS?.trim() || process.env.OPENALEX_API_KEY?.trim() || '',
  ncbiApiKey = process.env.NCBI_API_KEY?.trim() || '',
  contactEmail = '',
  signal,
  request = fetch,
  timeoutMs = 8000,
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const byDoi = new Map();
  const byArxiv = new Map();
  const byPmid = new Map();
  const byIndex = new Array(list.length).fill(null);
  const providersUsed = [];
  const allowSet = Array.isArray(allowedProviders) ? new Set(allowedProviders) : null;
  const canUse = p => !allowSet || allowSet.has(p);
  if (!list.length || (allowSet && allowSet.size === 0) || signal?.aborted) {
    return { byIndex, byDoi, byArxiv, byPmid, providersUsed };
  }

  const stripArxiv = raw => String(raw ?? '').trim().replace(/^arXiv:\s*/i, '').replace(/v\d+$/i, '').toLowerCase();
  const dois = [];
  const arxivIds = [];
  const pmids = [];
  const seenDoi = new Set();
  const seenArxiv = new Set();
  const seenPmid = new Set();

  for (const entry of list) {
    if (!entry || entry.unresolvedCiteKey || entry.unresolvedNoId) continue;
    const d = normalizeDoi(entry.doi);
    if (d && !seenDoi.has(d)) { seenDoi.add(d); dois.push(d); }
    const ax = stripArxiv(entry.arxiv);
    if (ax && /^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]+\/\d{7})$/i.test(ax) && !seenArxiv.has(ax)) {
      seenArxiv.add(ax);
      arxivIds.push(ax);
    }
    const pm = normalizePmid(entry.pmid);
    if (pm && !seenPmid.has(pm)) { seenPmid.add(pm); pmids.push(pm); }
  }

  const resolvedEmail = politeContactEmail(contactEmail);
  const wave1Tasks = [];

  if (dois.length > 0 && canUse('openalex')) {
    providersUsed.push('openalex');
    wave1Tasks.push(
      lookupOpenAlexDois(dois, {
        openalexApiKey,
        signal,
        request,
        timeoutMs,
        contactEmail: resolvedEmail,
        includeRetracted: true,
        maxDois: 25,
        batchSize: 25,
      }).then(hits => ({ kind: 'doi', provider: 'openalex', hits })).catch(() => ({ kind: 'doi', provider: 'openalex', hits: [] })),
    );
  }
  if (arxivIds.length > 0 && canUse('arxiv')) {
    providersUsed.push('arxiv');
    const arxivUrl = new URL('https://export.arxiv.org/api/query');
    arxivUrl.search = new URLSearchParams({
      id_list: arxivIds.slice(0, 25).join(','),
      max_results: String(Math.min(25, arxivIds.length)),
    });
    wave1Tasks.push(
      guardedJsonOrTextFetch('arxiv', arxivUrl.href, { signal, request, timeoutMs, parseJson: false })
        .then(res => {
          if (!res.ok) return { kind: 'arxiv', provider: 'arxiv', hits: [] };
          const parsed = parseArxivAtomEntries(res.text).map(hit => {
            const pubDoi = hit.identifiers?.doi;
            const isPub = Boolean(pubDoi && !/^(?:10\.1101\/|10\.48550\/arxiv\.)/i.test(pubDoi));
            const existingRels = Array.isArray(hit.structured_fields?.related_versions) ? hit.structured_fields.related_versions : [];
            return {
              ...hit,
              doi: pubDoi ?? null,
              ...(isPub ? {
                published_doi: pubDoi,
                publication_status: 'peer_reviewed',
                structured_fields: {
                  ...hit.structured_fields,
                  is_preprint: true,
                  published_doi: pubDoi,
                  related_versions: [...existingRels, { kind: 'is-preprint-of', doi: pubDoi }],
                },
              } : {
                structured_fields: { ...hit.structured_fields, is_preprint: true },
              }),
            };
          });
          return { kind: 'arxiv', provider: 'arxiv', hits: parsed };
        })
        .catch(() => ({ kind: 'arxiv', provider: 'arxiv', hits: [] })),
    );
  }
  if (pmids.length > 0 && (canUse('ncbi_eutils') || canUse('pubmed'))) {
    providersUsed.push('ncbi_eutils');
    const fetchUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi');
    fetchUrl.search = new URLSearchParams({
      db: 'pubmed',
      id: pmids.slice(0, 25).join(','),
      retmode: 'xml',
      tool: 'bear_harness',
      ...(ncbiApiKey ? { api_key: ncbiApiKey } : {}),
      ...(resolvedEmail ? { email: resolvedEmail } : {}),
    });
    wave1Tasks.push(
      guardedJsonOrTextFetch('ncbi_eutils', fetchUrl.href, { signal, request, timeoutMs, maxBucketWaitMs: 2500, parseJson: false })
        .then(res => ({ kind: 'pmid', provider: 'ncbi_eutils', hits: res.ok ? parsePubmedXmlArticles(res.text) : [] }))
        .catch(() => ({ kind: 'pmid', provider: 'ncbi_eutils', hits: [] })),
    );
  }

  const outcomes = await Promise.all(wave1Tasks);
  const mergeCitationHit = (existing, incoming) => {
    if (!existing) {
      return {
        ...incoming,
        doi: incoming.identifiers?.doi ?? incoming.doi ?? null,
        url: incoming.canonical_url ?? incoming.url ?? null,
      };
    }
    const isCrossref = (incoming.sources_matched ?? []).includes('crossref');
    const retracted = Boolean(
      existing.retracted || existing.structured_fields?.is_retracted
      || incoming.retracted || incoming.structured_fields?.is_retracted,
    );
    const rels = [
      ...(Array.isArray(existing.structured_fields?.related_versions) ? existing.structured_fields.related_versions : []),
      ...(Array.isArray(incoming.structured_fields?.related_versions) ? incoming.structured_fields.related_versions : []),
    ];
    const seenRel = new Set();
    const mergedRels = rels.filter(r => {
      const k = `${r?.kind || ''}:${String(r?.doi || '').toLowerCase()}`;
      if (seenRel.has(k)) return false;
      seenRel.add(k);
      return true;
    });
    const merged = {
      ...existing,
      title: (isCrossref && incoming.title) ? incoming.title : (existing.title || incoming.title),
      authors: (isCrossref && incoming.authors?.length) ? incoming.authors : (existing.authors?.length >= (incoming.authors?.length ?? 0) ? existing.authors : incoming.authors),
      year: (isCrossref && incoming.year) ? incoming.year : (existing.year ?? incoming.year),
      venue: (isCrossref && incoming.venue) ? incoming.venue : (existing.venue || incoming.venue),
      summary: (existing.summary?.length ?? 0) >= (incoming.summary?.length ?? 0) ? existing.summary : incoming.summary,
      identifiers: {
        doi: existing.identifiers?.doi ?? incoming.identifiers?.doi ?? null,
        pmid: existing.identifiers?.pmid ?? incoming.identifiers?.pmid ?? null,
        pmcid: existing.identifiers?.pmcid ?? incoming.identifiers?.pmcid ?? null,
        arxiv: existing.identifiers?.arxiv ?? incoming.identifiers?.arxiv ?? null,
        nct: existing.identifiers?.nct ?? incoming.identifiers?.nct ?? null,
      },
      sources_matched: [...new Set([...(existing.sources_matched ?? []), ...(incoming.sources_matched ?? [])])],
      structured_fields: {
        ...(existing.structured_fields ?? {}),
        ...(incoming.structured_fields ?? {}),
        ...(mergedRels.length ? { related_versions: mergedRels } : {}),
        ...(retracted ? { is_retracted: true } : {}),
      },
      ...(retracted ? { retracted: true } : {}),
      ...((existing.published_doi || incoming.published_doi) ? { published_doi: existing.published_doi || incoming.published_doi } : {}),
    };
    merged.doi = merged.identifiers.doi ?? merged.doi ?? null;
    merged.url = merged.canonical_url ?? merged.url ?? (merged.doi ? `https://doi.org/${merged.doi}` : null);
    return merged;
  };

  for (const out of outcomes) {
    for (const hit of out.hits ?? []) {
      const d = normalizeDoi(hit?.identifiers?.doi ?? hit?.doi);
      const ax = stripArxiv(hit?.identifiers?.arxiv);
      const pm = normalizePmid(hit?.identifiers?.pmid);
      if (d) byDoi.set(d, mergeCitationHit(byDoi.get(d), hit));
      if (ax) byArxiv.set(ax, mergeCitationHit(byArxiv.get(ax), hit));
      if (pm) byPmid.set(pm, mergeCitationHit(byPmid.get(pm), hit));
    }
  }

  // Only query Crossref for DOIs missed by OpenAlex or preprint DOIs needing Crossref relation upgrade.
  if (dois.length > 0 && canUse('crossref') && !signal?.aborted) {
    const crossrefDois = canUse('openalex')
      ? dois.filter(d => !byDoi.has(d) || /^(?:10\.1101\/|10\.48550\/arxiv\.)/i.test(d))
      : dois;
    if (crossrefDois.length > 0) {
      providersUsed.push('crossref');
      const crHits = await lookupCrossrefDois(crossrefDois, {
        signal,
        request,
        timeoutMs,
        contactEmail: resolvedEmail,
        maxDois: 25,
        batchSize: 25,
      }).catch(() => []);
      for (const hit of crHits) {
        const d = normalizeDoi(hit?.identifiers?.doi ?? hit?.doi);
        if (d) byDoi.set(d, mergeCitationHit(byDoi.get(d), hit));
      }
    }
  }

  const confirmedMissingDois = new Set();
  if (canUse('crossref') && !signal?.aborted) {
    const unresolvedDois = dois.filter(d => !byDoi.has(d)).slice(0, 8);
    if (unresolvedDois.length > 0) {
      await Promise.allSettled(unresolvedDois.map(async d => {
        const handleSig = signal ? AbortSignal.any([signal, AbortSignal.timeout(3500)]) : AbortSignal.timeout(3500);
        const res = await request(`https://doi.org/api/handles/${encodeURIComponent(d)}`, {
          headers: { accept: 'application/json' },
          signal: handleSig,
        });
        if (!res.ok && res.status !== 404) return;
        const data = await res.json().catch(() => null);
        if (data?.responseCode === 100) confirmedMissingDois.add(d);
      }));
    }
  }

  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || entry.unresolvedCiteKey || entry.unresolvedNoId) continue;
    const d = normalizeDoi(entry.doi);
    const ax = stripArxiv(entry.arxiv);
    const pm = normalizePmid(entry.pmid);
    const hit = (d && byDoi.get(d)) || (ax && byArxiv.get(ax)) || (pm && byPmid.get(pm)) || null;
    if (hit) byIndex[i] = { hit, authoritativeMiss: false };
    else if (d && confirmedMissingDois.has(d)) byIndex[i] = { hit: null, authoritativeMiss: true };
  }

  return { byIndex, byDoi, byArxiv, byPmid, providersUsed };
}

/**
 * 批量按 PMID 从 NCBI PubMed `efetch` 拉取摘要与 PMCID（单次请求上限 25 篇），
 * 供张冠李戴联审补齐 OpenAlex/Crossref 缺失摘要的权威期刊记录。
 */
export async function fetchPubmedAbstractsByPmids(pmids = [], {
  ncbiApiKey = process.env.NCBI_API_KEY?.trim() || '',
  contactEmail = '',
  signal,
  request = fetch,
  timeoutMs = 4500,
} = {}) {
  const unique = [...new Set((Array.isArray(pmids) ? pmids : []).map(normalizePmid).filter(Boolean))].slice(0, 25);
  if (!unique.length || signal?.aborted) return [];
  const resolvedEmail = politeContactEmail(contactEmail);
  const fetchUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi');
  fetchUrl.search = new URLSearchParams({
    db: 'pubmed',
    id: unique.join(','),
    retmode: 'xml',
    tool: 'bear_harness',
    ...(ncbiApiKey ? { api_key: ncbiApiKey } : {}),
    ...(resolvedEmail ? { email: resolvedEmail } : {}),
  });
  const res = await guardedJsonOrTextFetch('ncbi_eutils', fetchUrl.href, {
    signal,
    request,
    timeoutMs,
    maxBucketWaitMs: 1200,
    parseJson: false,
  });
  return res.ok ? parsePubmedXmlArticles(res.text) : [];
}
