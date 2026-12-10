import {
  literatureDoi,
  markPooledKeyCooldown,
  parseApiKeyPool,
  publicationWindow,
  readPublicBytes,
  resetApiKeyPoolState,
  selectPooledApiKey,
} from './public-literature.mjs';
import { currentPaidRuntime, paidSearchDenial, reservePaidSearch, settlePaidSearch } from './paid-budget.mjs';

let exaQuotaCircuitOpen = false;
let exaCircuitStatus = null;
const exaDisabledKeys = new Set();
const exaCooldownUntil = new Map();
let exaLastKeyConsecutive402 = 0;
let exaPaidSearchCalls = 0;
export const EXA_MAX_PAID_SEARCHES_PER_TASK = 20;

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
  const runtimeCap = currentPaidRuntime()?.maxSearchesPerRun;
  const legacyDefault = Number.isSafeInteger(runtimeCap) && runtimeCap > EXA_MAX_PAID_SEARCHES_PER_TASK ? runtimeCap : EXA_MAX_PAID_SEARCHES_PER_TASK;
  return Number.isSafeInteger(n) && n > 0 ? n : legacyDefault;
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
  resetApiKeyPoolState('exa_contents');
}

// Exa's hosted public MCP offers rate-limited discovery with no organizer credentials.
export async function discoverPublicExa(query, {signal,request=fetch}={}) {
  if(typeof query!=='string'||!query.trim()||query.length>1200)throw Error('Invalid publication query');
  for (let retry = 0; retry < 2; retry++) {
    try {
      const response=await request('https://mcp.exa.ai/mcp',{method:'POST',redirect:'error',signal,
        headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'web_search_exa',
          arguments:{query:query.trim(),numResults:5}}})});
      if(!response.ok){
        await response.body?.cancel();
        if ((response.status === 429 || response.status >= 500) && retry === 0 && !signal?.aborted) {
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }
        return {status:'exa_http_'+response.status,results:[]};
      }
      const bytes=await readPublicBytes(response,450000);
      if(!bytes)return {status:'response_too_large',results:[]};
      const text=bytes.toString('utf8');
      const messages=text.trimStart().startsWith('{')?[text]:text.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5).trim());
      const envelope=messages.filter(s=>s&&s!=='[DONE]').map(s=>JSON.parse(s)).find(row=>row.id===1);
      if(envelope?.error||envelope?.result?.isError)return {status:'exa_service_error',results:[]};
      const results=(envelope?.result?.content??[]).filter(b=>b.type==='text'&&b.text).map(b=>b.text.slice(0,12000));
      const hits=results.flatMap(text=>text.split(/(?:^|\n)Title: /).filter(Boolean).map(part=>({
        title:part.split('\n',1)[0].slice(0,400),url:part.match(/^URL: (https?:\/\/[^\s]+)/m)?.[1]??null,
        excerpt:part.split(/\n(?:Highlights|Text):/).slice(1).join(' ').trim().slice(0,1300)}))).filter(h=>h.url).slice(0,8);
      return {status:results.length?'completed':'empty',acquisition_level:'discovery_only',results:hits.length?hits:results,
        instruction:'Use public source links to acquire the actual abstract or original page before making a factual claim.'};
    } catch {
      if (retry === 0 && !signal?.aborted) {
        await new Promise(r => setTimeout(r, 1200));
        continue;
      }
      return {status:signal?.aborted?'exa_timeout':'exa_unavailable',results:[]};
    }
  }
  return {status:'exa_unavailable',results:[]};
}

export async function searchExa(query, { apiKey, domains = [], from, to, scope = 'publication', signal, request = fetch }) {
  if (typeof query !== 'string' || !query.trim() || query.length > 1200) throw new Error('Provide a publication search query of 1 to 1200 characters');
  if (!Array.isArray(domains) || domains.length > 8 || domains.some(domain =>
    typeof domain !== 'string' || !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(domain))) throw new Error('Provide up to eight domain names');
  if (!['publication', 'web'].includes(scope)) throw new Error('Invalid Exa search scope');
  const pool = parseApiKeyPool(apiKey);
  if (pool.length > 0) {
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
    if (exaQuotaCircuitOpen) return { status: 'exa_circuit_open', http_status: exaCircuitStatus, results: [] };
    if (!initialSel.key) {
      return { status: 'exa_http_429', http_status: 429, results: [] };
    }
  } else if (exaQuotaCircuitOpen) {
    return { status: 'exa_circuit_open', http_status: exaCircuitStatus, results: [] };
  }
  if (exaPaidSearchCalls >= resolvedExaTaskCap()) return { status: 'exa_task_budget_reached', results: [] };
  const includeDomains = [...new Set(domains.map(domain => domain.toLowerCase()))];
  publicationWindow(from, to);
  const params = { query: query.trim(), type: 'auto', numResults: 8, contents: { highlights: true },
    ...(includeDomains.length ? { includeDomains } : {}),
    ...(from ? { startPublishedDate: new Date(Date.parse(from) - 1).toISOString() } : {}),
    ...(to ? { endPublishedDate: new Date(Date.parse(to) + 86400000).toISOString() } : {}) };
  const paid = await reservePaidSearch({ tool: 'exa_paid' });
  if (!paid.allowed) return paidSearchDenial(paid);
  let activeKey = pool.length ? selectPriorityExaKey(apiKey).key : apiKey;
  exaPaidSearchCalls += 1;
  try {
  const search = async (category, keyToUse) => {
    const response = await request('https://api.exa.ai/search', {
      method: 'POST', redirect: 'error', signal,
      headers: { 'x-api-key': keyToUse, 'content-type': 'application/json' },
      body: JSON.stringify(category ? { ...params, category } : params),
    });
    const bytes = await readPublicBytes(response, 1024 * 1024);
    let payload;
    if (bytes) try { payload = JSON.parse(bytes); } catch {}
    return { http: response.status, ok: response.ok, payload, tooLarge: !bytes };
  };
  let result, fallback;
  const maxAttempts = pool.length > 1 ? Math.min(pool.length, 3) : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      result = await search(scope === 'publication' ? 'publication' : undefined, activeKey);
      if (scope === 'publication' && includeDomains.length && result.http === 400 && result.payload?.tag === 'UNSUPPORTED_PUBLICATION_INCLUDE_FILTER') {
        fallback = { reason: result.payload.tag, request_id: result.payload.requestId ?? null };
        result = await search(undefined, activeKey);
      }
    } catch {
      return { status: signal?.aborted ? 'exa_timeout' : 'exa_request_failed', results: [], ...(fallback ? { fallback } : {}) };
    }
    if (!result.ok && (result.http === 401 || result.http === 402 || result.http === 403)) {
      if (activeKey) disableExaKey(activeKey);
      const nextSel = pool.length > 1 ? selectPriorityExaKey(apiKey) : { key: null, allDisabled: true };
      if (!nextSel.key || nextSel.allDisabled) {
        exaQuotaCircuitOpen = true;
        exaCircuitStatus = result.http;
        break;
      }
      activeKey = nextSel.key;
      continue;
    }
    if (!result.ok && result.http === 429 && pool.length > 1) {
      cooldownExaKey(activeKey, 15000);
      const nextSel = selectPriorityExaKey(apiKey);
      if (nextSel.key && attempt + 1 < maxAttempts && !signal?.aborted) {
        activeKey = nextSel.key;
        continue;
      }
    }
    break;
  }
  const { payload } = result;
  const diagnostics = { request_id: typeof payload?.requestId === 'string' ? payload.requestId.slice(0, 120) : null,
    ...(fallback ? { fallback } : {}) };
  if (!result.ok) {
    return { status: 'exa_http_' + result.http, http_status: result.http, results: [], ...diagnostics };
  }
  if (result.tooLarge || !Array.isArray(payload?.results))
    return { status: result.tooLarge ? 'exa_response_too_large' : 'exa_invalid_response', results: [], ...diagnostics };
  const results = [];
  const seen = new Set();
  for (const item of payload.results.slice(0, 8)) {
    const url = URL.parse(item?.url ?? '');
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        typeof item.title !== 'string' || !item.title.trim()) continue;
    if (includeDomains.length && !includeDomains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) continue;
    const publishedDate = typeof item.publishedDate === 'string' ? item.publishedDate.slice(0, 40) : null;
    const day = publishedDate && Number.isFinite(Date.parse(publishedDate)) ? new Date(publishedDate).toISOString().slice(0, 10) : null;
    if (day && ((from && day < from) || (to && day > to))) continue;
    url.hash = '';
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    const entities = Array.isArray(item.entities) ? item.entities.filter(entity => entity?.type === 'publication') : [];
    const publication = entities.length === 1 ? entities[0].properties : null;
    const abstract = typeof publication?.abstract === 'string' && publication.abstract.trim() ? publication.abstract : null;
    results.push({ title: item.title.slice(0, 800), url: url.href,
      author: typeof item.author === 'string' ? item.author.slice(0, 600) : null,
      publishedDate, date_status: day ? 'exa_page_date' : 'date_unknown',
      publication: publication ? { title: typeof publication.title === 'string' ? publication.title.slice(0, 800) : null,
        doi: literatureDoi(publication.doi), date: typeof publication.date === 'string' ? publication.date.slice(0, 40) : null,
        type: typeof publication.type === 'string' ? publication.type.slice(0, 80) : null,
        abstract: abstract?.slice(0, 4800) ?? null, abstract_truncated: (abstract?.length ?? 0) > 4800 } : null,
      highlights: (Array.isArray(item.highlights) ? item.highlights : []).filter(value => typeof value === 'string' && value.trim())
        .slice(0, 3).map(value => value.slice(0, 1200)) });
  }
  return { status: 'completed', results, ...diagnostics,
    warnings: (Array.isArray(payload.warnings) ? payload.warnings : []).map(row => row?.code).filter(code => typeof code === 'string').slice(0, 8),
    notices: (Array.isArray(payload.notices) ? payload.notices : []).map(row => row?.code).filter(code => typeof code === 'string').slice(0, 8),
    cost_usd: Number.isFinite(payload.costDollars?.total) ? payload.costDollars.total : null };
  } finally {
    await settlePaidSearch(paid.reservation, { amount: null, state: 'charge_unknown_no_service_receipt' });
  }
}

/**
 * Rich paid Exa /search client returning full/truncated text and highlights for federated search.
 */
export async function searchExaRich(query, {
  apiKey,
  mode = 'auto',
  type = 'auto',
  limit = 8,
  from,
  to,
  excludeDomains = ['wikipedia.org', 'zhihu.com', 'csdn.net', 'baidu.com', 'reddit.com', 'quora.com', 'medium.com'],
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
  // If a healthy non-cooling key remains in pool, clear stale non-429 circuit flag so failover proceeds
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
  const numResults = Math.min(10, Math.max(6, Number(limit) || 8));
  const searchType = ['auto', 'lite', 'instant', 'fast'].includes(type) ? type : 'auto';
  const body = {
    query: query.trim().slice(0, 1000),
    type: searchType,
    numResults,
    contents: {
      text: { maxCharacters: Math.min(12000, Math.max(1000, maxTextChars)) },
      highlights: { numSentences: 4, highlightsPerUrl: 2 },
    },
    ...(from ? { startPublishedDate: new Date(Date.parse(from) - 1).toISOString() } : {}),
    ...(to ? { endPublishedDate: new Date(Date.parse(to) + 86400000).toISOString() } : {}),
    ...(mode === 'web_discovery' && Array.isArray(excludeDomains) && excludeDomains.length ? { excludeDomains } : {}),
  };

  const paid = await reservePaidSearch({ tool: 'exa_paid' });
  if (!paid.allowed) return paidSearchDenial(paid);
  let activeKey = initialSel.key;
  let retriedLastKey402 = false;
  exaPaidSearchCalls += 1;
  try {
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
  } finally {
    await settlePaidSearch(paid.reservation, { amount: null, state: 'charge_unknown_no_service_receipt' });
  }
}

/**
 * Paid Exa /contents extractor used as Tier 1 fallback when direct HTTP hits WAF/403/JS-stub.
 */
export async function fetchExaContents(urls, {
  apiKey,
  maxCharacters = 28000,
  livecrawl = 'fallback',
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
  if (!initialSel.key) {
    return { status: 'exa_contents_http_429', http_status: 429, results: [] };
  }
  const cleanUrls = [...new Set(
    (Array.isArray(urls) ? urls : [urls])
      .map(u => {
        const parsed = URL.parse(String(u ?? '').trim());
        return parsed && ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : null;
      })
      .filter(Boolean),
  )].slice(0, 8);
  if (!cleanUrls.length) return { status: 'empty_urls', results: [] };

  const paid = await reservePaidSearch({ tool: 'exa_contents', countsAsSearch: false });
  if (!paid.allowed) return paidSearchDenial(paid);
  let activeKey = initialSel.key;
  let retriedLastKey402 = false;
  try {
  const maxAttempts = pool.length > 1 ? Math.min(pool.length + 1, 4) : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await request('https://api.exa.ai/contents', {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'x-api-key': activeKey,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          urls: cleanUrls,
          text: { maxCharacters: Math.min(40000, Math.max(2000, maxCharacters)) },
          livecrawl,
        }),
      });
      if (!response.ok) {
        const httpStatus = response.status;
        await response.body?.cancel?.().catch(() => {});
        if (httpStatus === 401 || httpStatus === 403) {
          disableExaKey(activeKey);
          const nextSel = pool.length > 1 ? selectPriorityExaKey(apiKey) : { key: null, allDisabled: true };
          if (!nextSel.key || nextSel.allDisabled) {
            exaQuotaCircuitOpen = true;
            exaCircuitStatus = httpStatus;
            return { status: `exa_contents_http_${httpStatus}`, http_status: httpStatus, results: [] };
          }
          if (attempt + 1 < maxAttempts && !signal?.aborted) {
            activeKey = nextSel.key;
            continue;
          }
        }
        if (httpStatus === 402) {
          const otherEnabled = pool.filter(k => k !== activeKey && !exaDisabledKeys.has(k));
          if (otherEnabled.length > 0) {
            disableExaKey(activeKey);
            const nextSel = selectPriorityExaKey(apiKey);
            if (nextSel.key && attempt + 1 < maxAttempts && !signal?.aborted) {
              activeKey = nextSel.key;
              continue;
            }
          }
          if (!retriedLastKey402 && attempt + 1 < maxAttempts && !signal?.aborted) {
            retriedLastKey402 = true;
            const retryMs = process.env.BEAR_EXA_402_RETRY_MS !== undefined
              ? Math.max(0, Number(process.env.BEAR_EXA_402_RETRY_MS) || 0)
              : (800 + Math.floor(Math.random() * 600));
            await sleepExaAbortable(retryMs, signal);
            if (!signal?.aborted) continue;
          }
          exaLastKeyConsecutive402 += 1;
          if (exaLastKeyConsecutive402 < 3) {
            const cdMs = process.env.BEAR_EXA_402_COOLDOWN_MS !== undefined
              ? Math.max(10, Number(process.env.BEAR_EXA_402_COOLDOWN_MS) || 12000)
              : 12000;
            cooldownExaKey(activeKey, cdMs);
            return { status: 'exa_contents_transient_402_cooldown', http_status: 402, transient_402: true, retry_after_ms: cdMs, results: [] };
          }
          disableExaKey(activeKey);
          exaQuotaCircuitOpen = true;
          exaCircuitStatus = 402;
          return { status: 'exa_contents_http_402', http_status: 402, results: [] };
        }
        if (httpStatus === 429 && pool.length > 1) {
          cooldownExaKey(activeKey, 15000);
          const nextSel = selectPriorityExaKey(apiKey);
          if (nextSel.key && attempt + 1 < maxAttempts && !signal?.aborted) {
            activeKey = nextSel.key;
            continue;
          }
        }
        return { status: `exa_contents_http_${httpStatus}`, http_status: httpStatus, results: [] };
      }
      exaLastKeyConsecutive402 = 0;
      const bytes = await readPublicBytes(response, 4 * 1024 * 1024);
      if (!bytes) return { status: 'exa_contents_response_too_large', results: [] };
      let payload;
      try { payload = JSON.parse(bytes.toString('utf8')); } catch { return { status: 'exa_contents_invalid_response', results: [] }; }
      const rows = Array.isArray(payload?.results) ? payload.results : [];
      const results = [];
      for (const row of rows) {
        const parsed = URL.parse(row?.url ?? row?.id ?? '');
        if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) continue;
        const bodyText = typeof row.text === 'string' ? row.text.trim() : '';
        if (!bodyText) continue;
        results.push({
          url: parsed.href,
          title: typeof row.title === 'string' && row.title.trim() ? row.title.trim().slice(0, 800) : null,
          author: typeof row.author === 'string' && row.author.trim() ? row.author.trim().slice(0, 400) : null,
          publishedDate: typeof row.publishedDate === 'string' ? row.publishedDate.slice(0, 40) : null,
          text: bodyText,
        });
      }
      return { status: results.length ? 'completed' : 'empty', results };
    } catch {
      return { status: signal?.aborted ? 'exa_contents_timeout' : 'exa_contents_request_failed', results: [] };
    }
  }
  return { status: 'exa_contents_request_failed', results: [] };
  } finally {
    await settlePaidSearch(paid.reservation, { amount: null, state: 'charge_unknown_no_service_receipt' });
  }
}
