import { searchBohr } from './bohr-search.mjs';
import { clearExaCircuitOnly, cooldownExaKey, disableExaKey, searchExaRich } from './exa-search.mjs';
import {
  acquireProviderSlot,
  exaPriorityKeyStates,
  guardedJsonOrTextFetch,
  isWikipediaOrBlockedSource,
  normalizeArxiv,
  normalizeDoi,
  normalizeNct,
  normalizePmcid,
  normalizePmid,
  parseOrderedKeyPool,
  parseYear,
  pickPriorityExaKey,
  recordProviderHttpOutcome,
  recordProviderNetworkError,
  recordProviderTimeout,
  safeReasonCode,
} from './federated-transport.mjs';
import { normalizeCanonicalHit } from './canonical-hits.mjs';
import { discoverParallelWeb, extractEmbeddedIdentifiers, isNoiseOrBlockedDomain, isSafePublicUrl } from './parallel-mcp.mjs';

async function adapterParallelPaid(query, { mode = 'auto', limit = 8, from, includeDomains = [], parallelApiKey = '', signal, request, timeoutMs = 9000 }) {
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
  const res = await discoverParallelWeb(query, {
    mode,
    searchMode: 'basic',
    includeDomains,
    from,
    ...(isWebMode ? {
      objective: `Find authoritative primary government, regulatory, standards, technical monograph, statistical dataset, institutional whitepaper, and official release pages for: ${query}. Exclude encyclopedias, blogs, forums, Zhihu, CSDN, and social media.`,
      searchQueries: [query],
    } : {}),
    maxResults: Math.min(10, Math.max(8, Number(limit) || 8)),
    apiKey: parallelApiKey,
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

async function adapterExaPaid(query, { mode = 'auto', limit = 6, from, to, includeDomains = [], exaApiKey = '', exaKeyCooldownMs = 25000, signal, request, timeoutMs = 12000 }) {
  const endpoint = 'https://api.exa.ai/search';
  const exaPool = parseOrderedKeyPool(exaApiKey);
  if (!exaPool.length) return { provider: 'exa_paid', status: 'exa_missing_api_key', url: endpoint, hits: [] };

  const parsedLimit = Math.floor(Number(limit));
  const exaLimit = Math.min(10, Math.max(1, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 8));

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
      includeDomains,
      limit: exaLimit,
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
    if (hits.length >= exaLimit) break;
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


export { adapterParallelPaid, adapterExaPaid, adapterBohrPaid };
