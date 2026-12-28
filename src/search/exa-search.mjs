import {
  parseApiKeyPool,
  publicationWindow,
  readPublicBytes,
  resetApiKeyPoolState,
} from './public-literature.mjs';

let exaQuotaCircuitOpen = false;
let exaCircuitStatus = null;
const exaDisabledKeys = new Set();
const exaCooldownUntil = new Map();
let exaLastKeyConsecutive402 = 0;
let exaPaidSearchCalls = 0;
export const EXA_MAX_PAID_SEARCHES_PER_TASK = 20;

const DEFAULT_EXA_EXCLUDE_DOMAINS = [
  'wikipedia.org',
  'zhihu.com',
  'csdn.net',
  'baidu.com',
  'reddit.com',
  'quora.com',
  'medium.com',
  'researchgate.net',
];

const NON_PUBLICATION_REGISTRY_HOST_RE = /(?:^|\.)(?:clinicaltrials\.gov|fda\.gov|ema\.europa\.eu|who\.int|cdc\.gov|nih\.gov)$/i;
const VALID_DOMAIN_ENTRY_RE = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]*)?$/i;

function normalizeDomainEntry(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!s || s.length > 200) return '';
  return VALID_DOMAIN_ENTRY_RE.test(s) ? s.toLowerCase() : '';
}

export function extractQueryDomainDirectives(rawQuery, explicitIncludeDomains = []) {
  const domains = [];
  const pushDomain = cand => {
    const clean = normalizeDomainEntry(cand);
    if (clean && !domains.includes(clean)) domains.push(clean);
  };
  for (const item of (Array.isArray(explicitIncludeDomains) ? explicitIncludeDomains : [])) {
    pushDomain(item);
  }
  let stripped = String(rawQuery ?? '');
  stripped = stripped.replace(/(?:^|\s)site:([^\s"'()<>]+)/gi, (_full, captured) => {
    pushDomain(captured);
    return ' ';
  });
  const cleanQuery = stripped.replace(/\s+/g, ' ').trim() || String(rawQuery ?? '').trim();
  return {
    cleanQuery,
    includeDomains: domains.slice(0, 64),
  };
}

function sleepExaAbortable(ms, signal) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolveWait => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveWait();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveWait();
    }, waitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function resolvedExaTaskCap() {
  const n = Number(process.env.BEAR_EXA_MAX_SEARCHES);
  return Number.isSafeInteger(n) && n > 0 ? n : EXA_MAX_PAID_SEARCHES_PER_TASK;
}

export function getExaSearchStats() {
  const maxPaidSearches = resolvedExaTaskCap();
  return {
    paidSearchCalls: exaPaidSearchCalls,
    maxPaidSearches,
    taskBudgetOpen: exaPaidSearchCalls >= maxPaidSearches,
  };
}

export function disableExaKey(key) {
  const k = typeof key === 'string' ? key.trim() : '';
  if (k) exaDisabledKeys.add(k);
}

export function cooldownExaKey(key, ms = 15000) {
  const k = typeof key === 'string' ? key.trim() : '';
  if (k) exaCooldownUntil.set(k, Date.now() + Math.max(50, Number(ms) || 15000));
}

export function clearExaCircuitOnly() {
  exaQuotaCircuitOpen = false;
  exaCircuitStatus = null;
}

export function selectPriorityExaKey(raw, now = Date.now()) {
  const keys = parseApiKeyPool(raw);
  if (!keys.length) return { key: null, index: -1, poolSize: 0, allDisabled: false, minWaitMs: 0 };
  let hasEnabled = false;
  let minWaitMs = Infinity;
  for (let i = 0; i < keys.length; i += 1) {
    const candidate = keys[i];
    if (exaDisabledKeys.has(candidate)) continue;
    hasEnabled = true;
    const until = exaCooldownUntil.get(candidate) ?? 0;
    if (until <= now) {
      return { key: candidate, index: i, poolSize: keys.length, allDisabled: false, minWaitMs: 0 };
    }
    minWaitMs = Math.min(minWaitMs, Math.max(0, until - now));
  }
  if (!hasEnabled) return { key: null, index: -1, poolSize: keys.length, allDisabled: true, minWaitMs: 0 };
  return { key: null, index: -1, poolSize: keys.length, allDisabled: false, minWaitMs: Number.isFinite(minWaitMs) ? minWaitMs : 0 };
}

export function resetExaCircuit() {
  exaQuotaCircuitOpen = false;
  exaCircuitStatus = null;
  exaDisabledKeys.clear();
  exaCooldownUntil.clear();
  exaLastKeyConsecutive402 = 0;
  exaPaidSearchCalls = 0;
  resetApiKeyPoolState('exa');
}

function shouldUsePublicationCategory({ mode, category, includeDomains }) {
  if (category !== undefined) return category;
  if (mode === 'web_discovery') return null;
  // PubMed / PMC / Europe PMC / arXiv / journal domains are scholarly publications;
  // non-paper trial/regulatory portals (e.g. clinicaltrials.gov, fda.gov) omit category so registry pages are retained.
  const hasNonPubRegistry = includeDomains.some(d => {
    const host = d.split('/')[0];
    if (host === 'pubmed.ncbi.nlm.nih.gov' || host === 'pmc.ncbi.nlm.nih.gov') return false;
    return NON_PUBLICATION_REGISTRY_HOST_RE.test(host);
  });
  if (hasNonPubRegistry || mode === 'clinical_trial') return null;
  return 'publication';
}

/**
 * Rich Exa /search client tailored for scholarly paper & targeted academic site discovery.
 */
export async function searchExaRich(query, {
  apiKey,
  mode = 'auto',
  type = 'auto',
  category = undefined,
  includeDomains = [],
  excludeDomains = DEFAULT_EXA_EXCLUDE_DOMAINS,
  limit = 8,
  from,
  to,
  maxTextChars = 4500,
  allowTransient402Retry = true,
  signal,
  request = fetch,
} = {}) {
  const pool = parseApiKeyPool(apiKey);
  if (!pool.length) {
    return { status: 'exa_missing_api_key', results: [] };
  }
  const initialSel = selectPriorityExaKey(apiKey);
  if (initialSel.allDisabled) {
    exaQuotaCircuitOpen = true;
    exaCircuitStatus = exaCircuitStatus ?? 401;
    return { status: 'exa_circuit_open', http_status: exaCircuitStatus, results: [] };
  }
  if (exaQuotaCircuitOpen && initialSel.key && exaCircuitStatus !== 429) {
    exaQuotaCircuitOpen = false;
    exaCircuitStatus = null;
  }
  if (exaQuotaCircuitOpen) {
    return { status: 'exa_circuit_open', http_status: exaCircuitStatus, results: [] };
  }
  if (exaPaidSearchCalls >= resolvedExaTaskCap()) {
    return { status: 'exa_task_budget_reached', results: [] };
  }
  if (!initialSel.key) {
    return { status: 'exa_http_429', http_status: 429, results: [] };
  }
  if (typeof query !== 'string' || !query.trim() || query.length > 1200) {
    throw new Error('Provide an Exa search query of 1 to 1200 characters');
  }
  publicationWindow(from, to);

  const { cleanQuery, includeDomains: effectiveIncludeDomains } = extractQueryDomainDirectives(query, includeDomains);
  const resolvedCategory = shouldUsePublicationCategory({
    mode,
    category,
    includeDomains: effectiveIncludeDomains,
  });
  const cleanExcludeDomains = effectiveIncludeDomains.length === 0 && Array.isArray(excludeDomains)
    ? excludeDomains.map(normalizeDomainEntry).filter(Boolean)
    : [];

  const parsedLimit = Math.floor(Number(limit));
  const numResults = Math.min(10, Math.max(1, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 8));
  const searchType = ['auto', 'lite', 'deep-lite', 'deep', 'instant', 'fast'].includes(type) ? type : 'auto';
  const body = {
    query: cleanQuery.slice(0, 1000),
    type: searchType,
    numResults,
    ...(resolvedCategory ? { category: resolvedCategory } : {}),
    ...(effectiveIncludeDomains.length ? { includeDomains: effectiveIncludeDomains } : {}),
    ...(cleanExcludeDomains.length ? { excludeDomains: cleanExcludeDomains } : {}),
    contents: {
      text: { maxCharacters: Math.min(12000, Math.max(1000, maxTextChars)) },
    },
    ...(from ? { startPublishedDate: new Date(Date.parse(from) - 1).toISOString() } : {}),
    ...(to ? { endPublishedDate: new Date(Date.parse(to) + 86400000).toISOString() } : {}),
  };

  let activeKey = initialSel.key;
  let retriedLastKey402 = false;
  exaPaidSearchCalls += 1;
  const maxAttempts = pool.length > 1 ? Math.min(pool.length + 2, 5) : 2;
  for (let retry = 0; retry < maxAttempts; retry++) {
    try {
      const response = await request('https://api.exa.ai/search', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'x-api-key': activeKey,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const httpStatus = response.status;
        await response.body?.cancel?.().catch(() => {});
        if (httpStatus === 401 || httpStatus === 403) {
          disableExaKey(activeKey);
          const nextSel = pool.length > 1 ? selectPriorityExaKey(apiKey) : { key: null, allDisabled: true };
          if (!nextSel.key || nextSel.allDisabled) {
            exaPaidSearchCalls = Math.max(0, exaPaidSearchCalls - 1);
            exaQuotaCircuitOpen = true;
            exaCircuitStatus = httpStatus;
            return { status: `exa_http_${httpStatus}`, http_status: httpStatus, results: [] };
          }
          if (retry + 1 < maxAttempts && !signal?.aborted) {
            activeKey = nextSel.key;
            continue;
          }
          return { status: `exa_http_${httpStatus}`, http_status: httpStatus, results: [] };
        }
        if (httpStatus === 402) {
          const otherEnabled = pool.filter(k => k !== activeKey && !exaDisabledKeys.has(k));
          if (otherEnabled.length > 0) {
            disableExaKey(activeKey);
            const nextSel = selectPriorityExaKey(apiKey);
            if (nextSel.key && retry + 1 < maxAttempts && !signal?.aborted) {
              activeKey = nextSel.key;
              continue;
            }
          }
          if (allowTransient402Retry && !retriedLastKey402 && retry + 1 < maxAttempts && !signal?.aborted) {
            retriedLastKey402 = true;
            const retryMs = process.env.BEAR_EXA_402_RETRY_MS !== undefined
              ? Math.max(0, Number(process.env.BEAR_EXA_402_RETRY_MS) || 0)
              : (800 + Math.floor(Math.random() * 600));
            await sleepExaAbortable(retryMs, signal);
            if (!signal?.aborted) continue;
          }
          exaPaidSearchCalls = Math.max(0, exaPaidSearchCalls - 1);
          if (allowTransient402Retry) {
            exaLastKeyConsecutive402 += 1;
            if (exaLastKeyConsecutive402 < 3) {
              const cdMs = process.env.BEAR_EXA_402_COOLDOWN_MS !== undefined
                ? Math.max(10, Number(process.env.BEAR_EXA_402_COOLDOWN_MS) || 12000)
                : 12000;
              cooldownExaKey(activeKey, cdMs);
              return { status: 'exa_transient_402_cooldown', http_status: 402, transient_402: true, retry_after_ms: cdMs, results: [] };
            }
          }
          disableExaKey(activeKey);
          exaQuotaCircuitOpen = true;
          exaCircuitStatus = 402;
          return { status: 'exa_http_402', http_status: 402, results: [] };
        }
        if (httpStatus === 429 && pool.length > 1) {
          cooldownExaKey(activeKey, 15000);
          const nextSel = selectPriorityExaKey(apiKey);
          if (nextSel.key && retry + 1 < maxAttempts && !signal?.aborted) {
            activeKey = nextSel.key;
            continue;
          }
        }
        if ((httpStatus === 429 || httpStatus >= 500) && retry + 1 < maxAttempts && !signal?.aborted) {
          await new Promise(r => setTimeout(r, 1200));
          continue;
        }
        return { status: `exa_http_${httpStatus}`, http_status: httpStatus, results: [] };
      }
      exaLastKeyConsecutive402 = 0;
      const bytes = await readPublicBytes(response, 3 * 1024 * 1024);
      if (!bytes) return { status: 'exa_response_too_large', results: [] };
      let payload;
      try { payload = JSON.parse(bytes.toString('utf8')); } catch { return { status: 'exa_invalid_response', results: [] }; }
      const rawResults = Array.isArray(payload?.results) ? payload.results : [];
      const seen = new Set();
      const results = [];
      for (const item of rawResults.slice(0, numResults)) {
        const parsed = URL.parse(item?.url ?? '');
        if (!parsed || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) continue;
        parsed.hash = '';
        if (seen.has(parsed.href)) continue;
        seen.add(parsed.href);
        const publishedDate = typeof item.publishedDate === 'string' ? item.publishedDate.slice(0, 40) : null;
        const day = publishedDate && Number.isFinite(Date.parse(publishedDate)) ? new Date(publishedDate).toISOString().slice(0, 10) : null;
        if (day && ((from && day < from) || (to && day > to))) continue;
        results.push({
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 800) : parsed.href,
          url: parsed.href,
          author: typeof item.author === 'string' && item.author.trim() ? item.author.trim().slice(0, 400) : null,
          publishedDate,
          text: typeof item.text === 'string' ? item.text.trim() : '',
          highlights: (Array.isArray(item.highlights) ? item.highlights : [])
            .filter(v => typeof v === 'string' && v.trim())
            .slice(0, 4)
            .map(v => v.trim().slice(0, 1400)),
        });
      }
      return {
        status: results.length ? 'completed' : 'empty',
        results,
        request_id: typeof payload?.requestId === 'string' ? payload.requestId.slice(0, 120) : null,
      };
    } catch {
      if (retry === 0 && !signal?.aborted) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      return { status: signal?.aborted ? 'exa_timeout' : 'exa_request_failed', results: [] };
    }
  }
  return { status: 'exa_request_failed', results: [] };
}
