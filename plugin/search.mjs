/**
 * @fileoverview 轻量内存哈希证据指纹与 bear_search 实现（零磁盘 .lock / set_*.json 文件开销）。
 */
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../src/core/corpus-schema.mjs';
import { normalizeDoi, normalizeTitle } from '../src/search/corpus-query.mjs';
import { presentHit } from './qa-presentation.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const PAID_PROVIDERS = new Set(['bohr_paid', 'exa_paid', 'parallel_paid']);
const RETRIEVAL_DEPTHS = ['quick', 'standard', 'deep'];
const CLAIM_SCOPES = new Set(['fulltext', 'abstract', 'structured_registry', 'metadata_only', 'discovery_only']);
const ACQUISITION_SCOPE = {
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
};

let searchKernelPromise;
function searchKernel() {
  return (searchKernelPromise ??= import('../src/search/federated-search.mjs'));
}

function claimScopeForHit(hit) {
  const explicit = [ACQUISITION_SCOPE[hit?.acquisition_level], hit?.claim_scope, hit?.evidence_scope === 'abstract_only' ? 'abstract' : undefined]
    .filter(scope => CLAIM_SCOPES.has(scope));
  if (explicit.length) return explicit.sort((a, b) => {
    const rank = { discovery_only: 1, metadata_only: 2, abstract: 3, structured_registry: 4, fulltext: 5 };
    return rank[a] - rank[b];
  })[0];
  return hit?.citable === false ? 'discovery_only' : String(hit?.summary ?? '').trim().length >= 120 ? 'abstract' : 'metadata_only';
}

export function evidenceLevels(results) {
  const levels = {};
  for (const hit of results ?? []) {
    const key = claimScopeForHit(hit);
    levels[key] = (levels[key] ?? 0) + 1;
  }
  return levels;
}

function computeEvidenceSet(results = []) {
  const rows = Array.isArray(results) ? results : [];
  const digest = sha256(canonicalJson(rows));
  return {
    id: `es-${digest.slice(0, 16)}`,
    sha256: digest,
    count: rows.length,
  };
}

/**
 * 保留原生学科路由，只按允许集过滤。交集为空是拒收，不是回退信号。
 * 返回完整有序交集；federatedSearch 再按 depth 与证据缺口补源。
 */
export function routeProviders({
  query,
  mode,
  allow,
  planProvidersForMode,
  inferSearchMode,
  keys = {},
  exactTitle = false,
  useAdvanced = false,
  hasIncludeDomains = false,
}) {
  const effective = !mode || mode === 'auto' ? inferSearchMode(query) : mode;
  const allowSet = new Set(Array.isArray(allow) ? allow : []);
  if (!allowSet.size) return { effective_mode: effective, providers: [], initial_providers: [], reason_code: 'empty_allow_set' };
  const bohrPrimary = Boolean(keys.bohrApiKey) && (keys.bohr?.policy === 'primary' || useAdvanced);
  const exaDirect = Boolean(keys.exaApiKey) && allowSet.has('exa_paid') && (hasIncludeDomains || (useAdvanced && !bohrPrimary));
  const parallelDirect = Boolean(keys.parallelApiKey) && allowSet.has('parallel_paid') && (hasIncludeDomains || (useAdvanced && !bohrPrimary && !exaDirect));
  if (hasIncludeDomains && (exaDirect || parallelDirect)) {
    const domainProviders = ['exa_paid', 'parallel_paid'].filter(p => (p === 'exa_paid' && exaDirect) || (p === 'parallel_paid' && parallelDirect));
    return { effective_mode: effective, providers: domainProviders, initial_providers: domainProviders };
  }
  const native = planProvidersForMode(effective, {
    hasOpenAlexKey: Boolean(keys.openalexApiKey),
    hasBohrKey: bohrPrimary,
    hasExaKey: exaDirect,
    hasParallelKey: parallelDirect,
    hasCjkQuery: /[\u4e00-\u9fff]/.test(query),
    query,
  });
  const free = providers => providers.filter(p => allowSet.has(p) && !PAID_PROVIDERS.has(p));
  const primary = exactTitle
    ? free(['crossref', 'openalex'])
    : ((bohrPrimary || exaDirect || parallelDirect) ? native.primary.filter(p => allowSet.has(p)) : free(native.primary));
  const fallback = free([...native.primary, ...(keys.s2ApiKey ? ['s2_lookup'] : []), ...native.fallback]);
  const paid = ['bohr_paid', 'exa_paid', 'parallel_paid'].filter(p => allowSet.has(p));
  const ordered = [...new Set([...primary, ...fallback, ...paid])];
  return {
    effective_mode: effective,
    providers: ordered,
    initial_providers: ordered.filter(p => !PAID_PROVIDERS.has(p)
      || (p === 'bohr_paid' && bohrPrimary)
      || (p === 'exa_paid' && exaDirect)
      || (p === 'parallel_paid' && parallelDirect)).slice(0, 3),
    ...(ordered.length ? {} : { reason_code: 'route_intersection_empty' }),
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

function localHit(candidate, index) {
  const document = candidate?.document ?? candidate ?? {};
  const metadata = document.metadata ?? document;
  const identifiers = {};
  const doi = normalizeDoi(metadata.doi);
  const pmid = String(metadata.pmid ?? '').replace(/^PMID\s*[:：]?\s*/i, '') || null;
  if (doi) identifiers.doi = doi;
  if (pmid) identifiers.pmid = pmid;
  if (metadata.arxiv_id) identifiers.arxiv = String(metadata.arxiv_id);
  const metaAbstract = typeof metadata.abstract === 'string' ? metadata.abstract.slice(0, 4_000) : '';
  const fullTextSnippet = typeof document.parse?.artifact?.full_text === 'string'
    ? document.parse.artifact.full_text.slice(0, 1_200)
    : '';
  const summary = metaAbstract || fullTextSnippet;
  const sourceId = document.source_id ?? null;
  const canonicalUrl = doi ? `https://doi.org/${doi}` : (sourceId ? `bear-local://${sourceId}` : null);
  const hasUsableText = summary.trim().length >= 80;
  const hit = {
    hit_id: `local_${sourceId ?? index + 1}`,
    provider: 'local_corpus',
    kind: 'local_project',
    title: String(metadata.title ?? document.path ?? 'Untitled local document').slice(0, 1_000),
    year: Number.isSafeInteger(metadata.year) ? metadata.year : null,
    venue: metadata.venue ?? null,
    identifiers,
    canonical_url: canonicalUrl,
    source_id: sourceId,
    doc_id: document.doc_id ?? null,
    source_sha256: document.file?.sha256 ?? null,
    origin: 'local_project',
    acquisition_level: document.parse?.artifact ? 'fulltext' : (hasUsableText ? 'bibliographic_abstract' : 'bibliographic_metadata'),
    summary,
    citable: false,
    candidate_only: candidate?.candidate_only === true || candidate?.matched_fields?.includes('title_fuzzy') === true,
    relevance_score: Number.isFinite(candidate?.score) ? candidate.score : null,
    matched_fields: Array.isArray(candidate?.matched_fields) ? candidate.matched_fields : [],
  };
  const hasParsedArtifact = Boolean(document.parse?.artifact);
  return {
    ...hit,
    claim_scope: hasParsedArtifact ? 'fulltext' : (hasUsableText ? 'abstract' : 'metadata_only'),
    claim_ready: hasParsedArtifact,
    citable: Boolean(hit.title && canonicalUrl && (hasUsableText || hasParsedArtifact)),
  };
}

function identityOf(hit) {
  const doi = normalizeDoi(hit?.identifiers?.doi ?? hit?.doi);
  const title = normalizeTitle(hit?.title);
  return { doi, title };
}

function mergeLocalFirst(localHits, externalHits) {
  const seenDoi = new Set();
  const seenTitles = new Set();
  const seenLocalNoDoiTitles = new Set();
  const local = [];
  const external = [];
  const duplicates = [];
  for (const hit of localHits) {
    const { doi, title } = identityOf(hit);
    if ((doi && seenDoi.has(doi)) || (!doi && title && seenTitles.has(title))) { duplicates.push(hit); continue; }
    if (doi) seenDoi.add(doi);
    if (title) {
      seenTitles.add(title);
      if (!doi) seenLocalNoDoiTitles.add(title);
    }
    local.push(hit);
  }
  for (const hit of externalHits) {
    const { doi, title } = identityOf(hit);
    if ((doi && seenDoi.has(doi)) || (doi && title && seenLocalNoDoiTitles.has(title)) || (!doi && title && seenTitles.has(title))) {
      duplicates.push(hit);
      continue;
    }
    if (doi) seenDoi.add(doi);
    if (title) seenTitles.add(title);
    external.push(hit);
  }
  return { results: [...local, ...external], duplicates };
}

function mergeAssessmentWithLocal(assessment, localHits, diagnostics = [], duplicateExternalHits = []) {
  const counts = { ...assessment.counts };
  for (const hit of duplicateExternalHits) {
    counts.total_hits = Math.max(0, counts.total_hits - 1);
    counts.returned_hits = Math.max(0, counts.returned_hits - 1);
    counts.relevant_hits = Math.max(0, counts.relevant_hits - 1);
    if (hit.citable) counts.citable_hits = Math.max(0, counts.citable_hits - 1);
    if (hit.claim_scope === 'abstract') counts.abstract_hits = Math.max(0, counts.abstract_hits - 1);
    else if (hit.claim_scope === 'metadata_only') counts.metadata_only_hits = Math.max(0, counts.metadata_only_hits - 1);
    else if (hit.claim_scope === 'fulltext') counts.fulltext_hits = Math.max(0, counts.fulltext_hits - 1);
  }
  for (const hit of localHits) {
    counts.total_hits += 1;
    counts.returned_hits += 1;
    counts.relevant_hits += 1;
    if (hit.citable) counts.citable_hits += 1;
    if (hit.claim_scope === 'abstract') counts.abstract_hits += 1;
    else if (hit.claim_scope === 'metadata_only') counts.metadata_only_hits += 1;
    else if (hit.claim_scope === 'fulltext') counts.fulltext_hits += 1;
  }
  const prevStatus = assessment.status;
  let status = prevStatus;
  const terminalStatuses = new Set(['rejected', 'cancelled', 'failed']);
  if (!terminalStatuses.has(prevStatus)) {
    if (counts.relevant_hits === 0 || counts.citable_hits === 0) status = 'insufficient';
    else if (prevStatus === 'insufficient') status = 'partial';
  }
  const sufficient = status === 'sufficient';
  return {
    ...assessment,
    status,
    source_results: [...diagnostics, ...assessment.source_results],
    counts,
    sufficiency: {
      ...assessment.sufficiency,
      sufficient,
      reasons: localHits.length ? [...new Set([...assessment.sufficiency.reasons, 'local_evidence_available'])] : assessment.sufficiency.reasons,
    },
  };
}

function zeroCounts() {
  return {
    total_hits: 0, returned_hits: 0, relevant_hits: 0, citable_hits: 0, claim_ready_hits: 0,
    abstract_hits: 0, fulltext_hits: 0, registry_hits: 0, metadata_only_hits: 0, discovery_only_hits: 0,
    excluded_hits: 0, independent_evidence: 0, source_families: 0, successful_sources: 0, failed_sources: 0,
    facets_covered: 0, facets_required: 0,
  };
}

function minimalQueryPlan(args, depth) {
  const query = typeof args?.query === 'string' ? args.query : '';
  return {
    original_query: query,
    effective_query: query.trim(),
    mode: args?.mode ?? 'auto',
    depth: RETRIEVAL_DEPTHS.includes(depth) ? depth : 'standard',
    intent: 'exploratory',
    variants: [],
    queries: query.trim() ? [query.trim()] : [],
    facets: [],
    identifiers: [],
    expansion: { cjk_detected: /[\u3400-\u9fff]/.test(query), english_core: '', limited: true },
    bounds: { max_variants: 4, max_queries: 5, max_query_chars: 1200 },
  };
}

function terminalOutput({ queryPlan, status, reasonCode, impact, degradations = [], diagnostics = [], retryable = false, scope = 'hybrid' }) {
  const allDegradations = uniqueDegradations([
    ...degradations,
    ...(degradations.some(row => row?.reason_code === reasonCode) ? [] : [{ capability: 'retrieval', reason_code: reasonCode, impact, retryable }]),
  ]);
  const assessment = {
    status,
    query_plan: queryPlan,
    source_results: diagnostics,
    counts: zeroCounts(),
    sufficiency: {
      sufficient: false,
      thresholds: {},
      missing: [reasonCode],
      reasons: [reasonCode],
      facet_coverage: [],
      excluded_hits: [],
    },
    degradations: allDegradations,
  };
  return {
    ok: false,
    status,
    transport_status: status,
    scope,
    local_hits: [],
    query: queryPlan.original_query,
    effective_mode: queryPlan.mode,
    total_hits: 0,
    citable_hits: 0,
    results: [],
    providers_queried: [],
    evidence_set: { id: 'none', sha256: sha256(''), count: 0 },
    diagnostics,
    retrieval_assessment: assessment,
    degradations: allDegradations,
  };
}

function withMergedDegradations(assessed, extraDegradations, extraDiagnostics = []) {
  const assessment = assessed.assessment;
  const merged = uniqueDegradations([...assessment.degradations, ...extraDegradations]);
  let status = assessment.status;
  const missing = Array.isArray(assessment.sufficiency?.missing) ? assessment.sufficiency.missing : [];
  if (status === 'sufficient' && merged.length && missing.length > 0) status = 'partial';
  if (['partial', 'insufficient'].includes(status) && !merged.some(row => row.capability === 'retrieval.sufficiency')) {
    merged.push({
      capability: 'retrieval.sufficiency',
      reason_code: status === 'insufficient' ? 'evidence_insufficient' : 'evidence_partial',
      impact: status === 'insufficient'
        ? 'No relevant citable evidence met the retrieval floor; do not present a cited answer as established'
        : 'Relevant evidence was found, but provider coverage or the configured depth floor was not fully met',
      retryable: true,
    });
  }
  const hasProviderDegradation = merged.some(row => String(row.capability ?? '').startsWith('retrieval.') && row.capability !== 'retrieval.sufficiency');
  return {
    ...assessed,
    assessment: {
      ...assessment,
      status,
      source_results: [...assessment.source_results, ...extraDiagnostics],
      sufficiency: {
        ...assessment.sufficiency,
        sufficient: status === 'sufficient',
        ...(status === 'partial' && hasProviderDegradation && !assessment.sufficiency.reasons.includes('provider_degradations') ? { reasons: [...assessment.sufficiency.reasons, 'provider_degradations'] } : {}),
      },
      degradations: merged,
    },
    diagnostics: [...assessed.diagnostics, ...extraDiagnostics],
    degradations: merged,
  };
}

/** 执行一次检索；completed 只表示传输完成，充分性只读 retrieval_assessment.status。 */
export async function runSearch({
  args = {},
  plan = {},
  federatedSearch,
  routing,
  stateRoot,
  signal,
  callId = `bs-${randomUUID().slice(0, 8)}`,
  ownerId,
  localSearch,
  paperSession,
}) {
  const requestedDoi = normalizeDoi(args.query);
  const scope = args.scope ?? 'external';
  const depth = args.depth ?? plan.depth ?? 'standard';
  if (!['local', 'external', 'hybrid'].includes(scope)) {
    const queryPlan = minimalQueryPlan(args, depth);
    return terminalOutput({ queryPlan, status: 'rejected', reasonCode: 'invalid_scope', impact: 'scope must be local, external, or hybrid' });
  }
  if (!RETRIEVAL_DEPTHS.includes(depth)) {
    const queryPlan = minimalQueryPlan(args, depth);
    return terminalOutput({ queryPlan, status: 'rejected', reasonCode: 'invalid_depth', impact: `Unknown retrieval depth: ${depth}` });
  }
  let kernel;
  try { kernel = await searchKernel(); }
  catch {
    const queryPlan = minimalQueryPlan(args, depth);
    return terminalOutput({ queryPlan, status: 'failed', reasonCode: 'search_kernel_unavailable', impact: 'The retrieval kernel could not be loaded', retryable: true });
  }
  let queryPlan;
  try {
    queryPlan = kernel.buildRetrievalQueryPlan({ query: args.query, mode: args.mode ?? 'auto', depth });
  } catch {
    const queryPlan = minimalQueryPlan(args, depth);
    return terminalOutput({ queryPlan, status: 'rejected', reasonCode: 'invalid_query', impact: 'Provide a search query of 1 to 1200 characters and a supported search mode' });
  }
  if (signal?.aborted) {
    return terminalOutput({ queryPlan, status: 'cancelled', reasonCode: 'retrieval_cancelled', impact: 'Retrieval was cancelled before dispatch' });
  }
  const degradations = [...(plan.degradations ?? [])];
  const localHits = [];
  const localDiagnostics = [];
  const decorateHits = raw => raw.map(hit => {
    const view = presentHit(hit);
    return {
      ...hit,
      doi: hit.doi ?? view.doi,
      url: hit.url ?? view.url,
      ...(view.first_author && !hit.first_author ? { first_author: view.first_author } : {}),
      ...(view.retracted ? { retracted: true, publication_status: 'retracted' } : {}),
      read_with: hit.read_with !== undefined ? hit.read_with : view.read_with,
      study_signals: hit.study_signals ?? view.study_signals,
    };
  });
  if ((scope === 'local' || scope === 'hybrid') && typeof localSearch === 'function') {
    const localRes = await localSearch({ query: args.query, limit: args.limit ?? 10, doi: requestedDoi, exactTitle: Boolean(args.exact_title), signal });
    for (const [idx, cand] of (localRes?.candidates ?? []).entries()) localHits.push(localHit(cand, idx));
    if (Array.isArray(localRes?.degradations) && localRes.degradations.length) degradations.push(...localRes.degradations);
    localDiagnostics.push({
      provider: 'local_corpus',
      status: localRes?.status ?? 'ok',
      query: args.query,
      hit_count: localHits.length,
      relevant_count: localHits.length,
      successful: localRes?.successful !== false,
      indexed_count: localRes?.indexed_count ?? 0,
    });
  }
  if (scope === 'local') {
    if (typeof localSearch !== 'function') {
      return terminalOutput({ queryPlan, status: 'rejected', scope: 'local', reasonCode: 'local_library_unconfigured', impact: 'No local PDF directory or Zotero BibTeX file is configured', degradations });
    }
    const results = decorateHits(localHits);
    const citableHits = results.filter(h => h.citable === true).length;
    const localAssess = mergeAssessmentWithLocal({ status: 'insufficient', query_plan: queryPlan, source_results: [], counts: zeroCounts(), sufficiency: { sufficient: false, thresholds: {}, missing: [], reasons: [], facet_coverage: [], excluded_hits: [] }, degradations }, results, localDiagnostics);
    const set = computeEvidenceSet(results);
    const st = results.length ? 'completed' : 'empty';
    return { ok: true, status: st, transport_status: st, query: args.query, effective_mode: queryPlan.mode, scope: 'local', local_hits: localHits, total_hits: results.length, citable_hits: citableHits, results, providers_queried: ['local_corpus'], evidence_set: set, diagnostics: localDiagnostics, retrieval_assessment: localAssess, degradations };
  }
  if (!Array.isArray(plan.providers) || plan.providers.length === 0) {
    const impact = 'Every retrieval source is disabled by configuration; nothing was searched';
    return terminalOutput({ queryPlan, status: 'rejected', scope, reasonCode: 'no_sources_enabled', impact, degradations });
  }
  const cleanIncludeDomains = Array.isArray(args.include_domains)
    ? args.include_domains.map(d => String(d ?? '').trim()).filter(Boolean).slice(0, 32)
    : [];
  const hasSiteOperator = /\bsite:[a-z0-9.-]+\.[a-z]{2,}\b/i.test(String(args.query ?? ''));
  const wantsDomainFilter = cleanIncludeDomains.length > 0 || hasSiteOperator;
  const route = routing
    ? routeProviders({
        query: args.query,
        mode: args.mode,
        allow: plan.providers,
        keys: plan.searchOptions,
        depth,
        exactTitle: Boolean(args.exact_title),
        useAdvanced: Boolean(args.use_advanced),
        hasIncludeDomains: wantsDomainFilter,
        ...routing,
      })
    : { effective_mode: queryPlan.mode, providers: [...plan.providers], initial_providers: plan.providers.slice(0, depth === 'quick' ? 2 : depth === 'standard' ? 3 : 4) };
  queryPlan = { ...queryPlan, mode: route.effective_mode };
  const providers = args.preprint_server
    ? ['europe_pmc', 'openalex'].filter(source => plan.providers.includes(source))
    : [...route.providers];
  if (!providers.length) {
    const reasonCode = route.reason_code ?? 'route_intersection_empty';
    const impact = reasonCode === 'empty_allow_set'
      ? 'The retrieval allow set is empty; no provider was queried'
      : 'The domain route and configured allow set have an empty intersection; no fallback source was queried';
    return terminalOutput({
      queryPlan,
      status: 'rejected',
      scope,
      reasonCode,
      impact,
      degradations,
    });
  }
  if (cleanIncludeDomains.length > 0 && !providers.some(p => p === 'exa_paid' || p === 'parallel_paid')) {
    degradations.push({
      capability: 'retrieval.include_domains',
      reason_code: 'include_domains_requires_exa_or_parallel',
      impact: 'include_domains requires BEAR_EXA_API_KEYS or BEAR_PARALLEL_API_KEYS; open scholarly APIs do not support domain filtering',
      retryable: false,
    });
  }

  let payload;
  try {
    payload = await federatedSearch(
      {
        query: args.query,
        mode: queryPlan.mode,
        depth,
        query_plan: queryPlan,
        limit: args.limit ?? 10,
        enrich_oa: Boolean(args.enrich_oa),
        use_advanced: Boolean(args.use_advanced),
        ...(cleanIncludeDomains.length ? { include_domains: cleanIncludeDomains } : {}),
        ...(args.exact_title ? { exact_title: true } : {}),
        ...(requestedDoi ? { requested_doi: requestedDoi } : {}),
        ...(args.published_from ? { published_from: args.published_from } : {}),
        ...(args.published_to ? { published_to: args.published_to } : {}),
      },
      {
        ...plan.searchOptions,
        providers,
        paperSession,
        preprintServer: args.preprint_server,
        initialProviderLimit: 3,
        paidFallback: !(wantsDomainFilter && providers.some(p => p === 'exa_paid' || p === 'parallel_paid')),
        useAdvanced: Boolean(args.use_advanced),
        evidenceGap: args.evidence_gap,
        ...(cleanIncludeDomains.length ? { includeDomains: cleanIncludeDomains } : {}),
        stateRoot,
        runScope: ownerId ?? callId,
        depth,
        queryPlan,
        signal,
      },
    );
  } catch (error) {
    const cancelled = signal?.aborted || error?.name === 'AbortError';
    if (cancelled) {
      const diagnostic = { provider: 'retrieval', status: 'cancelled', reason_code: 'retrieval_cancelled', query: args.query, hit_count: 0, relevant_count: 0, successful: false };
      const assessed = kernel.assessRetrieval({ queryPlan, diagnostics: [diagnostic], transportStatus: 'cancelled' });
      return terminalOutput({ queryPlan, status: 'cancelled', scope, reasonCode: 'retrieval_cancelled', impact: 'Retrieval was cancelled before completion', degradations: [...degradations, ...assessed.degradations], diagnostics: assessed.diagnostics });
    }
    const diagnostic = { provider: 'retrieval', status: 'rejected_promise', reason_code: 'retrieval_transport_failed', ...(error?.code ? { error_code: String(error.code).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) } : {}), query: args.query, hit_count: 0, relevant_count: 0, successful: false };
    const assessed = kernel.assessRetrieval({ queryPlan, diagnostics: [diagnostic], transportStatus: 'failed' });
    return terminalOutput({ queryPlan, status: 'failed', reasonCode: 'retrieval_transport_failed', impact: 'The retrieval transport failed before returning a valid payload', degradations: [...degradations, ...assessed.degradations], diagnostics: assessed.diagnostics, retryable: true });
  }
  if (signal?.aborted) {
    return terminalOutput({ queryPlan, status: 'cancelled', reasonCode: 'retrieval_cancelled', impact: 'Retrieval was cancelled before completion', degradations });
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.results)) {
    const diagnostic = { provider: 'retrieval', status: 'invalid_provider_response', reason_code: 'invalid_provider_response', query: args.query, hit_count: 0, relevant_count: 0, successful: false };
    const assessed = kernel.assessRetrieval({ queryPlan, diagnostics: [diagnostic], transportStatus: 'failed' });
    return terminalOutput({ queryPlan, status: 'failed', reasonCode: 'invalid_provider_response', impact: 'The retrieval backend returned an invalid payload', degradations: [...degradations, ...assessed.degradations], diagnostics: assessed.diagnostics });
  }

  const allowedTransport = new Set(['completed', 'empty', 'failed', 'rejected', 'cancelled']);
  let transportStatus = payload.transport_status
    ?? (payload.status === 'completed' || payload.status === 'empty' ? 'completed' : payload.status);
  const invalidPayloadDiagnostics = [];
  if (!allowedTransport.has(transportStatus)) {
    invalidPayloadDiagnostics.push({ provider: 'retrieval', status: 'invalid_transport_status', reason_code: 'invalid_transport_status', query: args.query, hit_count: payload.results.length, relevant_count: 0, successful: false });
    transportStatus = 'failed';
  }
  const validPayloadQueryPlan = payload.query_plan && typeof payload.query_plan === 'object' && Array.isArray(payload.query_plan.queries) && payload.query_plan.queries.length > 0;
  if (payload.query_plan && !validPayloadQueryPlan) {
    invalidPayloadDiagnostics.push({ provider: 'retrieval', status: 'invalid_query_plan', reason_code: 'invalid_query_plan', query: args.query, hit_count: payload.results.length, relevant_count: 0, successful: false });
  }
  const assessment = payload.retrieval_assessment;
  const validAssessment = assessment && typeof assessment === 'object'
    && ['sufficient', 'partial', 'insufficient', 'failed', 'rejected', 'cancelled'].includes(assessment.status)
    && assessment.query_plan && typeof assessment.query_plan === 'object'
    && Array.isArray(assessment.source_results)
    && assessment.counts && typeof assessment.counts === 'object'
    && assessment.sufficiency && typeof assessment.sufficiency === 'object'
    && Array.isArray(assessment.degradations);
  if (assessment && !validAssessment) {
    invalidPayloadDiagnostics.push({ provider: 'retrieval', status: 'invalid_retrieval_assessment', reason_code: 'invalid_retrieval_assessment', query: args.query, hit_count: payload.results.length, relevant_count: 0, successful: false });
  }
  const rawDiagnostics = Array.isArray(payload.provider_diagnostics)
    ? payload.provider_diagnostics
    : Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
  const renderedDiagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : rawDiagnostics;
  const assessed = validAssessment && validPayloadQueryPlan && invalidPayloadDiagnostics.length === 0
    ? {
        assessment,
        diagnostics: renderedDiagnostics,
        normalized_results: payload.results,
        degradations: Array.isArray(payload.degradations) ? payload.degradations : [],
      }
    : kernel.assessRetrieval({
        queryPlan: validPayloadQueryPlan ? payload.query_plan : queryPlan,
        results: payload.results,
        diagnostics: [...rawDiagnostics, ...invalidPayloadDiagnostics],
        providersQueried: payload.providers_queried ?? providers,
        transportStatus,
        filterRelevance: Boolean(validPayloadQueryPlan),
      });
  const merged = withMergedDegradations(assessed, degradations);
  const combined = mergeLocalFirst(localHits, merged.normalized_results);
  const results = decorateHits(combined.results);
  const uniqueLocalHits = results.filter(hit => hit.provider === 'local_corpus');
  const duplicateExternalHits = combined.duplicates.filter(hit => hit.provider !== 'local_corpus');
  const hybridAssessment = mergeAssessmentWithLocal(merged.assessment, uniqueLocalHits, localDiagnostics, duplicateExternalHits);
  const diagnostics = [...localDiagnostics, ...merged.diagnostics];
  const allDegradations = uniqueDegradations([...degradations, ...merged.degradations]);
  const set = computeEvidenceSet(results);
  const status = transportStatus === 'completed' ? (payload.status === 'empty' ? 'empty' : 'completed') : transportStatus;
  return {
    ok: (status === 'completed' || status === 'empty') && merged.assessment.status !== 'failed',
    status,
    transport_status: transportStatus,
    query: payload.query ?? args.query,
    ...(payload.paid_repeat_skipped?.length ? { paid_repeat_skipped: payload.paid_repeat_skipped } : {}),
    ...(payload.title_candidates?.length ? { title_candidates: payload.title_candidates } : {}),
    ...(payload.reused_dois?.length ? { reused_dois: payload.reused_dois } : {}),
    effective_mode: payload.effective_mode ?? merged.assessment.query_plan.mode,
    scope,
    local_hits: localHits,
    total_hits: results.length,
    citable_hits: results.filter(hit => hit.citable === true).length,
    results,
    providers_queried: [...new Set([...(localDiagnostics.length ? ['local_corpus'] : []), ...(payload.providers_queried ?? providers)])],
    evidence_set: set,
    diagnostics,
    retrieval_assessment: hybridAssessment,
    degradations: allDegradations,
  };
}
