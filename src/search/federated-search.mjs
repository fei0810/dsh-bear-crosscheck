import { createS2Fetch, searchS2 } from './s2-search.mjs';
import { reusablePaper } from './session-papers.mjs';
import { matchesRequestedWork } from './corpus-query.mjs';
import { publicationWindow } from './public-literature.mjs';
import {
  ACADEMIC_DOMAIN_PROFILES,
  NOISE_UGC_DOMAINS,
  academicDomainsForMode,
  isNoiseOrBlockedDomain,
} from './parallel-mcp.mjs';
import {
  PREPRINT_SOURCES,
  SUPPORTED_SEARCH_MODES,
  VERIFIED_PROVIDERS,
  enforcePayloadCharBudget,
  getFederatedCircuitSnapshot,
  isProviderCooledDown,
  isSyntheticDoi,
  mergeWaitIntervalsMs,
  normalizeDoi,
  politeContactEmail,
  requestCacheTag,
  resetFederatedSearchState,
  safeReasonCode,
  sanitizeDiagnosticUrl,
  searchQueryCache,
  searchTimingStorage,
  shouldApplyInitialJitter,
  uniqueDegradations,
} from './federated-transport.mjs';
import {
  LEVEL_PRIORITY,
  identityKeysForHit,
  mergeCanonicalHits,
  normalizeCanonicalHit,
} from './canonical-hits.mjs';
import {
  adapterArxiv,
  adapterClinicalTrials,
  adapterCrossref,
  adapterOpenAlex,
  isSupplementaryComponentHit,
  lookupCrossrefDois,
  lookupOpenAlexDois,
  lookupSemanticScholarDois,
  parseArxivAtomEntries,
} from './open-adapters.mjs';
import {
  adapterEuropePmc,
  adapterNcbiEutils,
  compactPubmedQuery,
  fetchPubmedAbstractsByPmids,
  parsePubmedXmlArticles,
} from './biomed-adapters.mjs';
import {
  adapterBohrPaid,
  adapterExaPaid,
  adapterParallelPaid,
} from './paid-adapters.mjs';
import {
  batchLookupCitationsFromProviders,
  enrichOpenAccessLinks,
  upgradeDiscoveryIdentifiers,
} from './oa-enrichment.mjs';
import {
  CLAIM_SCOPES,
  DEPTH_POLICY,
  RETRIEVAL_DEPTHS,
  assessRetrieval,
  buildRetrievalQueryPlan,
  inferSearchMode,
  normalizeHitClaimScope,
  planProvidersForMode,
  retrievalThresholds,
} from './retrieval-plan.mjs';

export {
  ACADEMIC_DOMAIN_PROFILES,
  NOISE_UGC_DOMAINS,
  academicDomainsForMode,
  isNoiseOrBlockedDomain,
  SUPPORTED_SEARCH_MODES,
  VERIFIED_PROVIDERS,
  sanitizeDiagnosticUrl,
  isSyntheticDoi,
  resetFederatedSearchState,
  getFederatedCircuitSnapshot,
  normalizeCanonicalHit,
  mergeCanonicalHits,
  isSupplementaryComponentHit,
  lookupSemanticScholarDois,
  parsePubmedXmlArticles,
  compactPubmedQuery,
  parseArxivAtomEntries,
  enrichOpenAccessLinks,
  RETRIEVAL_DEPTHS,
  CLAIM_SCOPES,
  buildRetrievalQueryPlan,
  normalizeHitClaimScope,
  retrievalThresholds,
  assessRetrieval,
  inferSearchMode,
  planProvidersForMode,
  batchLookupCitationsFromProviders,
  fetchPubmedAbstractsByPmids,
};

const s2RequestQueues = new WeakMap();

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
    case 'arxiv':
      return adapterArxiv(query, ctx);
    case 'clinicaltrials_v2':
      return adapterClinicalTrials(query, ctx);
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
    include_domains: paramIncludeDomains,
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
    enableJitter = false,
    jitterMaxMs = 500,
    providerTimeoutMs = null,
    totalTimeoutMs = null,
    providers: explicitProviders,
    depth: optionDepth,
    queryPlan: optionQueryPlan,
    cache: cacheEnabled = true,
    openalexApiKey = process.env.BEAR_OPENALEX_API_KEYS?.trim() || process.env.OPENALEX_API_KEYS?.trim() || process.env.OPENALEX_API_KEY?.trim() || '',
    bohrApiKey = process.env.BEAR_BOHRIUM_ACCESS_KEY?.trim() || process.env.BOHR_ACCESS_KEY?.trim() || '',
    exaApiKey = process.env.BEAR_EXA_API_KEYS?.trim() || process.env.EXA_API_KEYS?.trim() || process.env.EXA_API_KEY?.trim() || '',
    parallelApiKey = process.env.BEAR_PARALLEL_API_KEYS?.trim() || process.env.PARALLEL_API_KEYS?.trim() || process.env.PARALLEL_API_KEY?.trim() || '',
    s2ApiKey = process.env.BEAR_S2_API_KEYS?.trim() || process.env.S2_API_KEYS?.trim() || process.env.S2_API_KEY?.trim() || '',
    includeDomains: optionIncludeDomains,
    exaKeyCooldownMs = 25000,
    useAdvanced: optionUseAdvanced = false,
    bohr: bohrOptions = {},
    contactEmail = '',
    stateRoot = null,
    runScope = 'default',
  } = options ?? {};
  const rawIncludeDomains = Array.isArray(optionIncludeDomains) ? optionIncludeDomains : (Array.isArray(paramIncludeDomains) ? paramIncludeDomains : []);
  const cleanIncludeDomains = rawIncludeDomains.map(d => String(d ?? '').trim()).filter(Boolean).slice(0, 64);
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
    const delayMs = shouldApplyInitialJitter() && maxInitialJitter > 0
      ? Math.floor(Math.random() * maxInitialJitter)
      : 0;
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
  const hasOpenAlexKey = Boolean(String(openalexApiKey ?? '').trim());
  const hasBohrKey = Boolean(String(bohrApiKey ?? '').trim());
  const hasExaKey = Boolean(String(exaApiKey ?? '').trim());
  const hasParallelKey = Boolean(String(parallelApiKey ?? '').trim());
  const plan = Array.isArray(explicitProviders)
    ? {
        primary: [...explicitProviders],
        fallback: [],
        includeAnchors: false,
      }
    : planProvidersForMode(effectiveMode, { hasOpenAlexKey, hasBohrKey, hasExaKey, hasParallelKey, hasCjkQuery: /[\u4e00-\u9fff]/.test(cleanQuery) });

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
    includeDomains: cleanIncludeDomains,
    s2ApiKey: String(s2ApiKey ?? '').trim(),
    ncbiApiKey: options.ncbiApiKey || '',
    exaKeyCooldownMs,
  };

  const collectedHits = [];
  const discoveries = new Map();
  const providerDiagnostics = [];
  const providersQueried = [];

  // 1. Run a bounded initial batch, then fill observed evidence gaps. Provider
  // order comes from the domain route intersected with the caller's allow set;
  // an empty intersection is handled before this function and never falls back.
  let providerTasks = [];
  const depthPolicy = DEPTH_POLICY[depth];
  const routedProviders = [...new Set([...plan.primary, ...plan.fallback])];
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

  const canUseBaseCache = useCache && !initialProviders.some(isAdvancedProvider) && cleanIncludeDomains.length === 0;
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
    const providerQuery = (provider === 'bohr_paid' || provider === 'exa_paid' || provider === 'parallel_paid')
      ? (queryPlan.original_query?.trim() || cleanQuery)
      : queryForTask();
    providersQueried.push(provider);
    const providerCtx = provider === 'openalex' && openalexPairedWithFastWeb
      ? { ...ctx, timeoutMs: Math.min(5000, ctx.timeoutMs) }
      : (provider === 'parallel_paid' ? { ...ctx, pairedWithExa: parallelPaidWithExa } : ctx);
    const promise = runNamedProvider(provider, providerQuery, providerCtx);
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
    const abstractRichProviders = ['openalex', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'crossref'];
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
        const provider = initialProviders.find(candidate => !isAdvancedProvider(candidate));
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
      const hasTransientIssue = providerDiagnostics.some(d =>
        /cooldown|429|timeout|error|busy|aborted|rejected|invalid|401|402|403|quota|auth|5\d\d/i.test(String(d.status ?? ''))
      );
      const allCleanEmpty = collectedHits.length === 0
        && providerDiagnostics.length > 0
        && !hasTransientIssue
        && providerDiagnostics.every(d => d.status === 'completed' || d.status === 'empty' || d.status === 'early_exit_cancelled');
      const ttlMs = collectedHits.length > 0 ? 600_000 : (allCleanEmpty ? 300_000 : 20_000);
      if (searchQueryCache.size >= 96) {
        searchQueryCache.delete(searchQueryCache.keys().next().value);
      }
      searchQueryCache.set(baseCacheKey, {
        hits: collectedHits.map(h => ({ ...h })),
        diagnostics: providerDiagnostics.map(d => ({ ...d })),
        providersQueried: [...providersQueried],
        discoveries: [...discoveries.entries()].map(([k, s]) => [k, [...s]]),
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
  const candidateDoisToVerify = [...new Set(
    collectedHits
      .filter(h => !hasCompleteBib(h) && h.identifiers.doi)
      .map(h => h.identifiers.doi),
  )].filter(d => d && !knownVerifiedDois.has(d));

  const knownVerifiedPmids = new Set(
    collectedHits.filter(h => hasCompleteBib(h) && h.identifiers.pmid).map(h => h.identifiers.pmid),
  );
  const candidatePmidsToVerify = [...new Set(
    collectedHits
      .filter(h => !hasCompleteBib(h) && h.identifiers.pmid)
      .map(h => h.identifiers.pmid),
  )].filter(p => p && !knownVerifiedPmids.has(p));

  await upgradeDiscoveryIdentifiers({
    collectedHits,
    candidateDoisToVerify,
    candidatePmidsToVerify,
    explicitProviders,
    usedBaseCacheStep3Done,
    reused,
    paidAttempts,
    ctx,
    cleanQuery,
    effectiveSignal,
    effectiveProviderTimeoutMs,
    hasOpenAlexKey,
    openalexApiKey,
    request,
    providerDiagnostics,
  });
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
