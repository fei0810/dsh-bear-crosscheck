/**
 * @fileoverview 证据集合存储与 bear_search 实现。
 *
 * 证据集合是检索结果的不可变快照，按内容哈希寻址，用于跨会话复用与出处追溯。
 */
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../src/core/corpus-schema.mjs';
import { withPaidRuntime } from '../src/search/paid-budget.mjs';
import { matchesRequestedWork, normalizeDoi, normalizeTitle } from '../src/search/corpus-query.mjs';
import { presentHit } from './qa-presentation.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const SET_ID_RE = /^es-[a-f0-9]{16}$/;
const PAID_PROVIDERS = new Set(['bohr_paid', 'exa_paid', 'parallel_paid']);
const BUDGETED_PAID_PROVIDERS = new Set(['exa_paid', 'parallel_paid']);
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

function resolveOwnerId({ ownerId, owner_id } = {}) {
  if (ownerId !== undefined && ownerId !== null && owner_id !== undefined && owner_id !== null && ownerId !== owner_id) {
    throw Object.assign(new Error('Conflicting evidence owner identifiers'), { code: 'BEAR_EVIDENCE_OWNER_CONFLICT' });
  }
  const value = ownerId ?? owner_id ?? null;
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw Object.assign(new Error('Evidence owner identifier must be a non-empty single-line string'), { code: 'BEAR_EVIDENCE_OWNER_INVALID' });
  }
  return value;
}

function evidenceMetadata(doc) {
  return {
    id: doc.id,
    owner_id: doc.owner_id ?? null,
    created_at: doc.created_at,
    query: doc.query ?? null,
    count: doc.count,
    levels: doc.levels ?? {},
  };
}

async function withEvidenceWriteLock(path, fn) {
  const lock = `${path}.lock`;
  let handle;
  for (let attempt = 0; attempt < 200; attempt++) {
    try { handle = await open(lock, 'wx', 0o600); break; }
    catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  if (!handle) throw Object.assign(new Error('Evidence set is locked by another writer'), { code: 'BEAR_EVIDENCE_LOCKED' });
  try { return await fn(); }
  finally { await handle.close(); await rm(lock, { force: true }); }
}

function setPath(stateRoot, id) {
  if (!SET_ID_RE.test(String(id ?? ''))) throw new Error(`Invalid evidence set id: ${id}`);
  const root = resolve(stateRoot, 'evidence');
  const path = resolve(root, `${id}.json`);
  if (!path.startsWith(root + sep)) throw new Error('Evidence set escapes state root');
  return path;
}

/** 把检索返回值规整成审计层能直接消费的工具记录形状。 */
export function toToolRecord(searchPayload, callId) {
  return {
    call_id: callId,
    name: 'federated_search',
    is_error: false,
    content: [{ type: 'text', text: JSON.stringify(searchPayload) }],
  };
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

/** 统计各 claim_scope，供回执 evidence.levels 使用。 */
export function evidenceLevels(results) {
  const levels = {};
  for (const hit of results ?? []) {
    const key = claimScopeForHit(hit);
    levels[key] = (levels[key] ?? 0) + 1;
  }
  return levels;
}

export async function saveEvidenceSet(stateRoot, { records, query, ownerId, owner_id }) {
  const body = { records };
  const digest = sha256(canonicalJson(body));
  const id = `es-${digest.slice(0, 16)}`;
  const path = setPath(stateRoot, id);
  await mkdir(resolve(stateRoot, 'evidence'), { recursive: true, mode: 0o700 });
  const results = records.flatMap(r => {
    try { return JSON.parse(r.content[0].text).results ?? []; } catch { return []; }
  });
  const metadata = {
    id,
    owner_id: resolveOwnerId({ ownerId, owner_id }),
    created_at: new Date().toISOString(),
    query: query ?? null,
    count: results.length,
    levels: evidenceLevels(results),
  };
  const metadata_sha256 = sha256(canonicalJson(metadata));
  const doc = { ...metadata, sha256: digest, metadata_sha256, ...body };
  await withEvidenceWriteLock(path, async () => {
    // The public id remains the legacy records hash. Refuse to let a different
    // owner overwrite that content-addressed path and steal its metadata.
    try {
      const existing = JSON.parse(await readFile(path, 'utf8'));
      if ((existing.owner_id ?? null) !== metadata.owner_id) {
        throw Object.assign(new Error(`Evidence set ${id} belongs to another owner`), { code: 'BEAR_EVIDENCE_OWNER_CONFLICT' });
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const tmp = `${path}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, JSON.stringify(doc) + '\n', { mode: 0o600 });
    await rename(tmp, path);
  });
  return { id, sha256: digest, metadata_sha256, owner_id: metadata.owner_id, count: results.length, levels: metadata.levels };
}

export async function loadEvidenceSet(stateRoot, id) {
  const doc = JSON.parse(await readFile(setPath(stateRoot, id), 'utf8'));
  if (sha256(canonicalJson({ records: doc.records })) !== doc.sha256) {
    throw Object.assign(new Error(`Evidence set ${id} failed its integrity check`), { code: 'BEAR_EVIDENCE_TAMPERED' });
  }
  // New files protect owner/query/count metadata as well. Historical files do
  // not have this field and remain readable under the original records hash.
  if (doc.metadata_sha256 !== undefined) {
    const expected = sha256(canonicalJson(evidenceMetadata(doc)));
    if (typeof doc.metadata_sha256 !== 'string' || doc.metadata_sha256 !== expected) {
      throw Object.assign(new Error(`Evidence set ${id} failed its metadata integrity check`), { code: 'BEAR_EVIDENCE_TAMPERED' });
    }
  }
  return { ...doc, owner_id: doc.owner_id ?? null };
}

/**
 * 保留原生学科路由，只按允许集过滤。交集为空是拒收，不是回退信号。
 * 返回完整有序交集；federatedSearch 再按 depth 与证据缺口补源。
 */
export function routeProviders({ query, mode, allow, planProvidersForMode, inferSearchMode, keys = {}, depth = 'standard', exactTitle = false, useAdvanced = false }) {
  const effective = !mode || mode === 'auto' ? inferSearchMode(query) : mode;
  const allowSet = new Set(Array.isArray(allow) ? allow : []);
  if (!allowSet.size) return { effective_mode: effective, providers: [], initial_providers: [], reason_code: 'empty_allow_set' };
  const bohrPrimary = Boolean(keys.bohrApiKey) && (keys.bohr?.policy === 'primary' || useAdvanced);
  const native = planProvidersForMode(effective, {
    hasOpenAlexKey: Boolean(keys.openalexApiKey),
    hasBohrKey: bohrPrimary,
    hasExaKey: false,
    hasParallelKey: false,
    hasCjkQuery: /[\u4e00-\u9fff]/.test(query),
    query,
  });
  const free = providers => providers.filter(p => allowSet.has(p) && !PAID_PROVIDERS.has(p));
  const primary = exactTitle ? free(['crossref', 'openalex']) : (bohrPrimary ? native.primary.filter(p => allowSet.has(p)) : free(native.primary));
  const fallback = free([...native.primary, ...(keys.s2ApiKey ? ['s2_lookup'] : []), ...native.fallback]);
  const paid = ['bohr_paid', 'exa_paid', 'parallel_paid'].filter(p => allowSet.has(p));
  const ordered = [...new Set([...primary, ...fallback, ...paid])];
  return {
    effective_mode: effective,
    providers: ordered,
    initial_providers: ordered.filter(p => !PAID_PROVIDERS.has(p) || (p === 'bohr_paid' && bohrPrimary)).slice(0, 3),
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
  // 摘要优先级：1) metadata.abstract（由外部元数据回填）2) 已解析全文前 1200 字
  const metaAbstract = typeof metadata.abstract === 'string' ? metadata.abstract.slice(0, 4_000) : '';
  const fullTextSnippet = typeof document.parse?.artifact?.full_text === 'string'
    ? document.parse.artifact.full_text.slice(0, 1_200)
    : '';
  const summary = metaAbstract || fullTextSnippet;
  // 本地文件即使无 DOI 也可引用：用稳定的 bear-local:// URI 作为 canonical_url。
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
    // fulltext if parsed artifact present, otherwise abstract or metadata_only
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
    // 本地文件只要 title 存在且有 canonical_url 就可引用；正文可读时更优。
    citable: Boolean(hit.title && canonicalUrl && (hasUsableText || hasParsedArtifact)),
  };
}

function identityOf(hit) {
  const doi = normalizeDoi(hit?.identifiers?.doi ?? hit?.doi);
  const title = normalizeTitle(hit?.title);
  return { doi, title };
}

/** Local records lead; external duplicates are removed by DOI, or by normalized title when either side lacks a DOI. */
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
  // Local discovery improves coverage, but metadata-only records cannot satisfy a
  // claim-ready floor and a local read still has to provide locatable passages.
  // Re-derive sufficient from the merged counts: a prior external-only "sufficient"
  // must not survive de-duplication that drops all citable evidence, and a prior
  // "insufficient" must be promoted when local hits bring citable evidence.
  const prevStatus = assessment.status;
  let status = prevStatus;
  const terminalStatuses = new Set(['rejected', 'cancelled', 'failed']);
  if (!terminalStatuses.has(prevStatus)) {
    if (counts.relevant_hits === 0 || counts.citable_hits === 0) status = 'insufficient';
    else if (prevStatus === 'insufficient') status = 'partial'; // local hits improved it but full floor still unknown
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

/**
 * 外部检索无法执行时，把已完成的本地命中持久化后返回，而不是整体 terminalOutput。
 * 保留本地结果意味着调用方拿得到 source_id 继续用 bear_read 阅读。
 * 外部失败的原因通过 degradation 单独上报；充分性只按实际保留的结果计算。
 */
async function saveLocalFallback({ queryPlan, localHits, localDiagnostics, degradations, kernel,
  externalReasonCode, externalImpact, stateRoot, callId, args, ownerId, owner_id, scope }) {
  const assessed = kernel.assessRetrieval({
    queryPlan,
    diagnostics: localDiagnostics,
    providersQueried: ['local_corpus'],
    transportStatus: localHits.length ? 'completed' : 'empty',
  });
  const assessment = mergeAssessmentWithLocal(assessed.assessment, localHits, localDiagnostics);
  const externalDeg = { capability: 'retrieval.external', reason_code: externalReasonCode, impact: externalImpact, retryable: false };
  const allDegradations = uniqueDegradations([...degradations, externalDeg, ...assessment.degradations]);
  const storedPayload = {
    query: args.query, status: 'completed', transport_status: 'completed', scope,
    local_hits: localHits, results: localHits, providers_queried: ['local_corpus'],
    diagnostics: localDiagnostics, query_plan: queryPlan,
    retrieval_assessment: { ...assessment, degradations: allDegradations },
    degradations: allDegradations,
  };
  let set;
  try {
    set = await saveEvidenceSet(stateRoot, { records: [toToolRecord(storedPayload, callId)], query: args.query, ownerId, owner_id });
  } catch {
    return terminalOutput({ queryPlan, status: 'failed', scope, reasonCode: 'evidence_persist_failed', impact: 'Local retrieval completed but its evidence set could not be saved', retryable: true, degradations });
  }
  return {
    ok: assessment.sufficiency.sufficient,
    status: localHits.length ? 'completed' : 'empty',
    transport_status: 'completed',
    scope,
    local_hits: localHits,
    query: args.query,
    effective_mode: queryPlan.mode,
    total_hits: localHits.length,
    citable_hits: localHits.filter(hit => hit.citable).length,
    results: localHits,
    providers_queried: ['local_corpus'],
    evidence_set: { id: set.id, sha256: set.sha256, count: set.count },
    diagnostics: localDiagnostics,
    retrieval_assessment: { ...assessment, degradations: allDegradations },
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
export async function runSearch({ args = {}, plan = {}, federatedSearch, routing, stateRoot, signal, callId = `bs-${randomUUID().slice(0, 8)}`, paidRuntime = null, ownerId, owner_id, localSearch, paperSession, skipPersist = false }) {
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
  catch (error) {
    const queryPlan = minimalQueryPlan(args, depth);
    return terminalOutput({ queryPlan, status: 'failed', reasonCode: 'search_kernel_unavailable', impact: 'The retrieval kernel could not be loaded', retryable: true });
  }
  let queryPlan;
  try {
    queryPlan = kernel.buildRetrievalQueryPlan({ query: args.query, mode: args.mode ?? 'auto', depth });
  } catch (error) {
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
    localDiagnostics.push({ provider: 'local_corpus', status: localRes?.status ?? 'ok', query: args.query, hit_count: localHits.length, relevant_count: localHits.length, successful: true, indexed_count: localRes?.indexed_count ?? 0 });
  }
  if (scope === 'local') {
    if (typeof localSearch !== 'function') {
      return terminalOutput({ queryPlan, status: 'rejected', scope: 'local', reasonCode: 'local_library_unconfigured', impact: 'No local PDF directory or Zotero BibTeX file is configured', degradations });
    }
    const results = decorateHits(localHits);
    const citableHits = results.filter(h => h.citable === true).length;
    const localAssess = mergeAssessmentWithLocal({ status: results.length ? 'insufficient' : 'insufficient', query_plan: queryPlan, source_results: [], counts: zeroCounts(), sufficiency: { sufficient: false, reasons: [] }, degradations }, results, localDiagnostics);
    const localPayload = { scope: 'local', local_hits: localHits, results, query_plan: queryPlan, diagnostics: localDiagnostics, retrieval_assessment: localAssess, degradations };
    const set = skipPersist ? { id: 'ephemeral', sha256: sha256(canonicalJson(results)), count: results.length } : await saveEvidenceSet(stateRoot, { records: [toToolRecord(localPayload, callId)], query: args.query, ownerId, owner_id });
    const st = results.length ? 'completed' : 'empty';
    return { ok: true, status: st, transport_status: st, query: args.query, effective_mode: queryPlan.mode, scope: 'local', local_hits: localHits, total_hits: results.length, citable_hits: citableHits, results, providers_queried: ['local_corpus'], evidence_set: { id: set.id, sha256: set.sha256, count: set.count }, diagnostics: localDiagnostics, retrieval_assessment: localAssess, degradations };
  }
  const skippedDiagnostics = [];
  if (!Array.isArray(plan.providers) || plan.providers.length === 0) {
    const impact = 'Every retrieval source is disabled by configuration; nothing was searched';
    return terminalOutput({ queryPlan, status: 'rejected', scope, reasonCode: 'no_sources_enabled', impact, degradations });
  }
  const route = routing
    ? routeProviders({ query: args.query, mode: args.mode, allow: plan.providers, keys: plan.searchOptions, depth, exactTitle: Boolean(args.exact_title), useAdvanced: Boolean(args.use_advanced), ...routing })
    : { effective_mode: queryPlan.mode, providers: [...plan.providers], initial_providers: plan.providers.slice(0, depth === 'quick' ? 2 : depth === 'standard' ? 3 : 4) };
  queryPlan = { ...queryPlan, mode: route.effective_mode };
  let providers = args.preprint_server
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
  if (paidRuntime && typeof paidRuntime.preflight === 'function' && providers.some(provider => BUDGETED_PAID_PROVIDERS.has(provider))) {
    let decision;
    try { decision = await paidRuntime.preflight(providers.filter(p => BUDGETED_PAID_PROVIDERS.has(p))); }
    catch (error) {
      const diagnostic = { provider: 'retrieval.paid', status: 'rejected_promise', reason_code: 'paid_runtime_error', ...(error?.code ? { error_code: String(error.code).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) } : {}), query: args.query, hit_count: 0, relevant_count: 0, successful: false };
      return terminalOutput({ queryPlan, status: 'failed', scope, reasonCode: 'paid_runtime_error', impact: 'Paid retrieval preflight failed before dispatch', degradations, diagnostics: [diagnostic], retryable: true });
    }
    if (!decision.allowed) {
      const reason = decision.reason_code ?? 'budget_exhausted';
      const degradation = {
        capability: 'retrieval.paid',
        reason_code: reason,
        impact: reason === 'paid_search_limit_reached'
          ? 'The per-run paid search limit was reached before dispatch; budgeted paid providers were skipped'
          : reason === 'paid_budget_unconfigured'
            ? 'Budgeted paid retrieval was requested without a CNY budget ledger; Exa/Parallel were skipped'
            : 'The authorized CNY paid budget was exhausted before dispatch; Exa/Parallel were skipped',
        retryable: false,
      };
      degradations.push(degradation);
      for (const provider of providers.filter(provider => BUDGETED_PAID_PROVIDERS.has(provider))) {
        skippedDiagnostics.push({ provider, status: 'skipped_paid_budget', reason_code: reason, query: args.query, hit_count: 0, relevant_count: 0, successful: false });
      }
      providers = providers.filter(provider => !BUDGETED_PAID_PROVIDERS.has(provider));
      if (!providers.length) {
        return terminalOutput({ queryPlan, status: 'rejected', scope, reasonCode: reason, impact: degradation.impact, degradations, diagnostics: skippedDiagnostics });
      }
    }
  }

  let payload;
  try {
    payload = await withPaidRuntime(paidRuntime, () => federatedSearch(
      {
        query: args.query,
        mode: queryPlan.mode,
        depth,
        query_plan: queryPlan,
        limit: args.limit ?? 10,
        enrich_oa: Boolean(args.enrich_oa),
        use_advanced: Boolean(args.use_advanced),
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
        paidFallback: true,
        useAdvanced: Boolean(args.use_advanced),
        evidenceGap: args.evidence_gap,
        stateRoot,
        runScope: ownerId ?? callId,
        depth,
        queryPlan,
        signal,
      },
    ));
  } catch (error) {
    const cancelled = signal?.aborted || error?.name === 'AbortError';
    if (cancelled) {
      const diagnostic = { provider: 'retrieval', status: 'cancelled', reason_code: 'retrieval_cancelled', query: args.query, hit_count: 0, relevant_count: 0, successful: false };
      const assessed = kernel.assessRetrieval({ queryPlan, diagnostics: [diagnostic], transportStatus: 'cancelled' });
      return terminalOutput({ queryPlan, status: 'cancelled', scope, reasonCode: 'retrieval_cancelled', impact: 'Retrieval was cancelled before evidence could be saved', degradations: [...degradations, ...assessed.degradations], diagnostics: assessed.diagnostics });
    }
    const diagnostic = { provider: 'retrieval', status: 'rejected_promise', reason_code: 'retrieval_transport_failed', ...(error?.code ? { error_code: String(error.code).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) } : {}), query: args.query, hit_count: 0, relevant_count: 0, successful: false };
    const assessed = kernel.assessRetrieval({ queryPlan, diagnostics: [diagnostic], transportStatus: 'failed' });
    return terminalOutput({ queryPlan, status: 'failed', reasonCode: 'retrieval_transport_failed', impact: 'The retrieval transport failed before returning a valid payload', degradations: [...degradations, ...assessed.degradations], diagnostics: assessed.diagnostics, retryable: true });
  }
  if (signal?.aborted) {
    return terminalOutput({ queryPlan, status: 'cancelled', reasonCode: 'retrieval_cancelled', impact: 'Retrieval was cancelled before evidence could be saved', degradations });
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
        // Legacy/injected backends do not carry a query plan. Keep their results
        // rather than silently dropping them, but still assess scope and floors.
        filterRelevance: Boolean(validPayloadQueryPlan),
      });
  const merged = withMergedDegradations(assessed, [...degradations, ...skippedDiagnostics.map(diagnostic => ({
    capability: `retrieval.${diagnostic.provider}`,
    reason_code: diagnostic.reason_code,
    impact: `${diagnostic.provider} was skipped before dispatch (${diagnostic.reason_code})`,
    retryable: false,
  }))], skippedDiagnostics);
  const combined = mergeLocalFirst(localHits, merged.normalized_results);
  const results = decorateHits(combined.results);
  const uniqueLocalHits = results.filter(hit => hit.provider === 'local_corpus');
  const duplicateExternalHits = combined.duplicates.filter(hit => hit.provider !== 'local_corpus');
  const hybridAssessment = mergeAssessmentWithLocal(merged.assessment, uniqueLocalHits, localDiagnostics, duplicateExternalHits);
  const diagnostics = [...localDiagnostics, ...merged.diagnostics];
  const allDegradations = uniqueDegradations([...degradations, ...merged.degradations]);
  const storedPayload = {
    ...payload,
    scope,
    local_hits: localHits,
    results,
    query_plan: hybridAssessment.query_plan,
    diagnostics,
    retrieval_assessment: hybridAssessment,
    degradations: allDegradations,
  };
  let set;
  if (skipPersist) {
    set = { id: 'ephemeral', sha256: sha256(canonicalJson(results)), count: results.length };
  } else {
    try {
      const record = toToolRecord(storedPayload, callId);
      set = await saveEvidenceSet(stateRoot, { records: [record], query: args.query, ownerId, owner_id });
    } catch (error) {
      const diagnostic = { provider: 'retrieval', status: 'evidence_persist_failed', reason_code: 'evidence_persist_failed', query: args.query, hit_count: results.length, relevant_count: results.length, successful: false };
      return terminalOutput({
        queryPlan: merged.assessment.query_plan,
        status: 'failed',
        reasonCode: 'evidence_persist_failed',
        impact: 'Retrieval completed but its immutable evidence set could not be saved',
        degradations: merged.degradations,
        diagnostics: [...merged.diagnostics, diagnostic],
        retryable: true,
      });
    }
  }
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
    evidence_set: { id: set.id, sha256: set.sha256, count: set.count },
    diagnostics,
    retrieval_assessment: hybridAssessment,
    degradations: allDegradations,
  };
}
