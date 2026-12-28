/**
 * @fileoverview 宿主无关的三工具核心运行时（DSH 插件与标准 MCP Server 共用）。
 *
 * 严格零 @deepseek-ai/* 依赖，可在纯 Node 20.12+ 环境下直接运行。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaperSession } from '../src/search/session-papers.mjs';
import {
  PAID_PROVIDERS,
  credentialRef,
  resolveRetrievalPlan,
  retrievalAllowSet,
  withDefaults,
} from './config.mjs';
import { createReviewLedger, userSuppliedDraft } from './draft-review.mjs';
import { renderReviewMarkdownReport } from './markdown-report.mjs';
import {
  stripArxivVersion,
  surnameTokens,
  titleOverlap,
} from './manuscript-audit.mjs';
import { createOpenAccessReader } from './open-access-reader.mjs';
import { createLocalLibrary } from './local-library.mjs';
import { createLocalStatsRecorder } from './local-stats.mjs';
import { coversPrimaryAnalysisSamples, hasSampleCounts, primaryQueryTerms } from './passage-link.mjs';
import { runRead } from './read.mjs';
import { extractStudySignals } from './qa-presentation.mjs';
import { executeReviewRequest } from './review-runner.mjs';
import { runSearch } from './search.mjs';
import { resolveWorkspaceRoots } from './workspace-input.mjs';
import { buildWorkflowGates, identifiersFromRecords } from './workflow-gates.mjs';

const lazy = loader => {
  let promise;
  return () => (promise ??= loader());
};

const loadFederatedSearch = lazy(() => import('../src/search/federated-search.mjs'));

const deferredLocalCorpus = {
  read: async () => ({
    ok: false, status: 'not_indexed', source: null, passages: [], anchors: [], candidates: [], next: null,
    cache: { hit: false, source_verified_by: null, parser: null, artifact_sha256: null },
    degradations: [{
      capability: 'local_corpus', reason_code: 'local_corpus_deferred',
      impact: 'Local project corpus reading is deferred in this release; pass a DOI or open-access URL', retryable: false,
    }],
    evidence_cards: [],
  }),
};

let testProcessStateDir = null;
function isTestProcess() {
  return Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.some(a => /[\\/]tests[\\/]test-/.test(String(a)));
}

export function resolveStateRoot(config, explicitStateDir) {
  const candidate = explicitStateDir?.trim() || config?.storage?.state_dir?.trim();
  if (candidate) return candidate;
  if (isTestProcess()) {
    if (!testProcessStateDir) {
      testProcessStateDir = mkdtempSync(join(tmpdir(), `bear-crosscheck-test-${process.pid}-`));
      process.once('exit', () => {
        try { rmSync(testProcessStateDir, { recursive: true, force: true }); } catch { /* ignore */ }
      });
    }
    return testProcessStateDir;
  }
  return join(homedir(), '.bear-crosscheck', 'state');
}

export function createCrossCheckRuntime({
  rawConfig = {},
  resolveCredential,
  stateDir = null,
  externalReader: injectedReader = null,
  federatedSearch: injectedSearch = null,
  routing: injectedRouting = null,
  workspaceRoots: injectedWorkspaceRoots = null,
  allowCwdRoot = false,
} = {}) {
  const currentConfig = () => withDefaults(rawConfig);
  const initialConfig = currentConfig();
  retrievalAllowSet(initialConfig.retrieval);

  const stateRoot = resolveStateRoot(initialConfig, stateDir);
  const localLibrary = createLocalLibrary({ getConfig: currentConfig, stateRoot });
  const resolveFirecrawlKey = async () => {
    if (!resolveCredential) return '';
    const cfg = currentConfig();
    const primary = await resolveCredential(credentialRef(cfg, 'firecrawl'));
    if (primary) return String(primary).trim();
    if (!cfg.retrieval?.credentials?.firecrawl) {
      const fallback = await resolveCredential('FIRECRAWL_API_KEY');
      if (fallback) return String(fallback).trim();
    }
    return '';
  };
  const externalReader = injectedReader ?? createOpenAccessReader({ stateRoot, resolveFirecrawlKey });
  const reviews = createReviewLedger({ stateRoot });
  const localStats = createLocalStatsRecorder({ stateRoot });
  const paperSessions = new Map();
  const hydratedToolCallIds = new WeakMap();
  const getPaperSession = (ownerId, agent = null) => {
    const k = String(agent?.id ?? ownerId ?? 'default');
    let sess = paperSessions.get(k);
    if (!sess) {
      sess = createPaperSession();
      if (paperSessions.size >= 32) paperSessions.delete(paperSessions.keys().next().value);
    } else {
      paperSessions.delete(k);
    }
    paperSessions.set(k, sess);
    if (agent?.session?.deriveMessages) {
      let seen = hydratedToolCallIds.get(agent.session);
      if (!seen) {
        seen = new Set();
        hydratedToolCallIds.set(agent.session, seen);
      }
      const searchCallIds = new Set();
      for (const msg of agent.session.deriveMessages() ?? []) {
        if (msg?.role === 'assistant') {
          for (const part of msg.content ?? []) {
            if (part?.type === 'tool-call' && part.name === 'bear_search') searchCallIds.add(part.id);
          }
        } else if (msg?.role === 'tool' && searchCallIds.delete(msg.toolCallId) && !msg.isError && !seen.has(msg.toolCallId)) {
          seen.add(msg.toolCallId);
          for (const part of msg.content ?? []) {
            if (part?.type !== 'text') continue;
            try {
              const payload = JSON.parse(part.text);
              const rows = (payload?.results ?? []).map(r => (r?.identifiers ? r : { ...r, identifiers: { doi: r?.doi } }));
              sess.remember(rows);
            } catch { /* truncated host result */ }
          }
        }
      }
    }
    return sess;
  };
  const autoTurnLedger = new Map();
  const inFlightAutoBohrTurns = new Set();
  const sessionHitsByOwner = new Map();
  const citationCacheByOwner = new Map();
  const hitDoi = h => String(h?.doi ?? h?.identifiers?.doi ?? '').toLowerCase();

  function workflowOutputText(result = {}) {
    if (result.format === 'crosscheck.batch_audit.v1') {
      return [result.corrected_bibtex, ...(result.items ?? []).map(item => item.corrected_bibtex)].filter(Boolean).join('\n');
    }
    if (result.format === 'crosscheck.review.v1') {
      return (result.items ?? []).map(item => item.revision ?? '').filter(Boolean).join('\n');
    }
    return '';
  }

  function computeWorkflowGates(tool, result, ownerId = 'default') {
    if (!result || typeof result !== 'object') return null;
    const cards = tool === 'read' ? (result.evidence_cards ?? []) : reviews.getCards(ownerId);
    const sessionHits = sessionHitsByOwner.get(ownerId) ?? [];
    const records = [
      ...(result.results ?? []),
      ...(result.items ?? []),
      ...sessionHits,
      ...cards,
    ];
    return buildWorkflowGates({
      tool,
      result,
      outputText: workflowOutputText(result),
      allowedIdentifiers: identifiersFromRecords(records),
      cards,
    });
  }

  function attachWorkflowResult(tool, result, ownerId = 'default', meta = {}) {
    if (!result || typeof result !== 'object') return result;
    const gates = result.workflow_gates ?? computeWorkflowGates(tool, result, ownerId);
    localStats.record({
      tool,
      args: meta.args ?? {},
      result,
      elapsedMs: Number.isFinite(meta.startedAt) ? Math.max(0, Date.now() - meta.startedAt) : 0,
    });
    return {
      ...result,
      workflow_gates: gates,
    };
  }

  function entryCacheKey(entry) {
    const wantDoi = String(entry?.doi || '').toLowerCase();
    const wantArxiv = stripArxivVersion(entry?.arxiv);
    const wantPmid = String(entry?.pmid || '').trim();
    if (wantDoi || wantArxiv || wantPmid) return `id:${wantDoi}|${wantArxiv}|${wantPmid}`;
    return `ref:${String(entry?.title || '').trim().toLowerCase()}|${String(entry?.author || '').trim().toLowerCase()}|${entry?.year || ''}`;
  }

  function matchEntryToHit(entry, h) {
    if (!h) return false;
    const wantDoi = String(entry?.doi || '').toLowerCase();
    const wantArxiv = stripArxivVersion(entry?.arxiv);
    if (wantDoi && hitDoi(h) !== wantDoi) return false;
    if (wantArxiv && stripArxivVersion(h.identifiers?.arxiv) !== wantArxiv) return false;
    if (!wantDoi && !wantArxiv && entry?.pmid && String(h.identifiers?.pmid || '') !== String(entry.pmid)) return false;
    return Boolean(wantDoi || wantArxiv || entry?.pmid);
  }

  function getCachedCitation(ownerId, entry) {
    return citationCacheByOwner.get(ownerId)?.get(entryCacheKey(entry)) ?? null;
  }

  function rememberCitationRecord(ownerId, entry, record) {
    let map = citationCacheByOwner.get(ownerId);
    if (!map) {
      map = new Map();
      citationCacheByOwner.set(ownerId, map);
    }
    const key = entryCacheKey(entry);
    map.delete(key);
    map.set(key, record);
    if (map.size > 64) map.delete(map.keys().next().value);
    citationCacheByOwner.delete(ownerId);
    citationCacheByOwner.set(ownerId, map);
    if (citationCacheByOwner.size > 32) citationCacheByOwner.delete(citationCacheByOwner.keys().next().value);
  }

  function rememberSessionHits(ownerId, results = []) {
    if (!Array.isArray(results) || !results.length) return;
    const list = sessionHitsByOwner.get(ownerId) ?? [];
    const indexByKey = new Map(list.map((h, idx) => [(h.doi || h.url || h.title || '').toLowerCase(), idx]));
    for (const hit of results) {
      if (!hit?.title || hit.citable === false) continue;
      const key = (hit.doi || hit.url || hit.title).toLowerCase();
      if (indexByKey.has(key)) {
        const idx = indexByKey.get(key);
        list[idx] = { ...list[idx], ...hit };
        continue;
      }
      indexByKey.set(key, list.length);
      list.push(hit);
    }
    sessionHitsByOwner.delete(ownerId);
    sessionHitsByOwner.set(ownerId, list.slice(-40));
    if (sessionHitsByOwner.size > 32) sessionHitsByOwner.delete(sessionHitsByOwner.keys().next().value);
  }

  async function search(args = {}, { ownerId = 'default', callId = '', signal, agent, openOnly = false } = {}) {
    const liveConfig = currentConfig();
    let plan = await resolveRetrievalPlan(liveConfig, resolveCredential);
    const workflowStartedAt = Date.now();
    let searchFn = injectedSearch;
    let routing = injectedRouting;
    if (!searchFn || !routing) {
      const mod = await loadFederatedSearch();
      searchFn ??= mod.federatedSearch;
      routing ??= {
        planProvidersForMode: mod.planProvidersForMode,
        inferSearchMode: mod.inferSearchMode,
      };
    }
    const paperSession = getPaperSession(ownerId, agent);
    const explicitAdvanced = !openOnly && (Boolean(args?.use_advanced) || Boolean(typeof args?.evidence_gap === 'string' && args.evidence_gap.trim()));
    const rawCallId = String(callId ?? '');
    const ptcRoot = rawCallId.includes(':ptc:') ? `${ownerId}:ptc:${rawCallId.split(':ptc:')[0]}` : '';
    const msgs = agent?.session?.deriveMessages?.();
    const hasSessionTurn = Array.isArray(msgs) || Boolean(ptcRoot);
    const turnKey = Array.isArray(msgs)
      ? `${ownerId}:turn:${msgs.filter(m => m?.role === 'user').length}`
      : (ptcRoot || `${ownerId}:burst`);
    const isSlotUsed = () => (hasSessionTurn
      ? autoTurnLedger.has(turnKey)
      : (Date.now() - (autoTurnLedger.get(turnKey) ?? 0) < 60_000));
    const markSlotUsed = () => {
      autoTurnLedger.set(turnKey, Date.now());
      if (autoTurnLedger.size > 128) autoTurnLedger.delete(autoTurnLedger.keys().next().value);
    };

    const buildSessionCtx = (autoBohrRem, suggestAdv = false) => ({
      effective_tier: liveConfig.retrieval.tier,
      known_citable_dois: typeof paperSession?.size === 'function' ? paperSession.size() : 0,
      auto_bohr_remaining_in_turn: autoBohrRem,
      ...(suggestAdv ? { suggest_advanced: true } : {}),
      local_library: localLibrary.stats(),
      review_limits: { max_sentences: 8, max_draft_chars: 4200, max_batch_citations: 25 },
    });
    const hadBohr = plan.providers.includes('bohr_paid');
    const fullBohrPlan = hadBohr ? plan : null;
    const bohrPolicy = plan.searchOptions?.bohr?.policy ?? 'gap_or_deep';
    const wantsDomainFilter = (Array.isArray(args?.include_domains) && args.include_domains.some(d => String(d ?? '').trim()))
      || /\bsite:[a-z0-9.-]+\.[a-z]{2,}\b/i.test(String(args?.query ?? ''));
    const hasDomainProvider = plan.providers.includes('exa_paid') || plan.providers.includes('parallel_paid');
    const skipBohrForDomainFilter = !openOnly && wantsDomainFilter && hasDomainProvider;
    const allowBohrInPlan = !openOnly && !skipBohrForDomainFilter && (bohrPolicy === 'primary' || explicitAdvanced || args?.depth === 'deep');
    let reservedAutoTurn = false;
    if (skipBohrForDomainFilter && hadBohr) {
      plan = {
        ...plan, providers: plan.providers.filter(p => p !== 'bohr_paid'),
        searchOptions: { ...plan.searchOptions, bohrApiKey: '', bohr: { ...plan.searchOptions.bohr, policy: 'gap_or_deep' } },
      };
    } else if (openOnly && args?.scope !== 'local') {
      const openProviders = plan.providers.filter(p => !PAID_PROVIDERS.includes(p));
      if (!openProviders.length) {
        return attachWorkflowResult('search', {
          ok: true, status: 'empty', transport_status: 'empty', query: String(args?.query ?? ''),
          total_hits: 0, citable_hits: 0, results: [], providers_queried: [],
          evidence_set: { id: 'open_disabled', sha256: '', count: 0 }, diagnostics: [], degradations: plan.degradations ?? [],
        }, ownerId, { args, startedAt: workflowStartedAt });
      }
      plan = {
        ...plan, tier: plan.tier === 'paid' ? 'standard' : plan.tier, providers: openProviders,
        searchOptions: { ...plan.searchOptions, bohrApiKey: '', exaApiKey: '', parallelApiKey: '', bohr: { ...plan.searchOptions.bohr, policy: 'gap_or_deep' } },
      };
    } else if (hadBohr && !allowBohrInPlan) {
      const remaining = plan.providers.filter(p => p !== 'bohr_paid');
      if (!remaining.length) {
        return attachWorkflowResult('search', {
          ok: true, status: 'empty', transport_status: 'empty', query: String(args?.query ?? ''),
          effective_mode: args?.mode ?? 'auto', scope: args?.scope ?? (localLibrary.isConfigured() ? 'hybrid' : 'external'),
          local_hits: [], total_hits: 0, citable_hits: 0, results: [], providers_queried: [],
          evidence_set: { id: 'bohr_opt_in_required', sha256: '', count: 0 }, diagnostics: [],
          degradations: [{
            capability: 'retrieval.bohr_paid', reason_code: 'bohr_opt_in_required',
            impact: 'Pass use_advanced=true, depth="deep", or evidence_gap to invoke Bohrium search under gap_or_deep policy', retryable: false,
          }],
          session_context: buildSessionCtx(isSlotUsed() ? 0 : 1, true),
        }, ownerId, { args, startedAt: workflowStartedAt });
      }
      plan = {
        ...plan, providers: remaining,
        searchOptions: { ...plan.searchOptions, bohrApiKey: '', bohr: { ...plan.searchOptions.bohr, policy: 'gap_or_deep' } },
      };
    } else if (!explicitAdvanced && (isSlotUsed() || inFlightAutoBohrTurns.has(turnKey)) && hadBohr) {
      const remaining = plan.providers.filter(p => p !== 'bohr_paid');
      if (!remaining.length) {
        return attachWorkflowResult('search', {
          ok: true, status: 'empty', transport_status: 'empty', query: String(args?.query ?? ''),
          effective_mode: args?.mode ?? 'auto', scope: args?.scope ?? (localLibrary.isConfigured() ? 'hybrid' : 'external'),
          local_hits: [], total_hits: 0, citable_hits: 0, results: [], providers_queried: [],
          evidence_set: { id: 'turn_limit', sha256: '', count: 0 },
          diagnostics: [{
            provider: 'bohr_paid', status: 'bohr_turn_limit_reached', reason_code: 'bohr_turn_limit_reached',
            query: String(args?.query ?? ''), hit_count: 0, relevant_count: 0, successful: false,
          }],
          degradations: [{
            capability: 'retrieval.bohr_paid', reason_code: 'bohr_turn_limit_reached',
            impact: 'Automatic Bohrium search limit (1 per turn) already reached; pass use_advanced=true or continue in the next turn', retryable: false,
          }],
          session_context: buildSessionCtx(0, false),
        }, ownerId, { args, startedAt: workflowStartedAt });
      }
      plan = {
        ...plan, providers: remaining,
        searchOptions: { ...plan.searchOptions, bohrApiKey: '', bohr: { ...plan.searchOptions.bohr, policy: 'gap_or_deep' } },
      };
    } else if (plan.providers.includes('bohr_paid')) {
      if (explicitAdvanced || plan.searchOptions?.bohr?.policy === 'primary') {
        markSlotUsed();
      } else {
        reservedAutoTurn = true;
        inFlightAutoBohrTurns.add(turnKey);
      }
    }

    const useLocal = localLibrary.isConfigured();
    const effectiveArgs = (!args?.scope && useLocal) ? { ...args, scope: 'hybrid' } : args;
    let res;
    try {
      res = await runSearch({
        args: effectiveArgs, plan, federatedSearch: searchFn,
        localSearch: useLocal ? opts => localLibrary.search(opts) : undefined,
        stateRoot, signal, paperSession, routing, callId: rawCallId, ownerId,
      });
    } finally {
      if (reservedAutoTurn) inFlightAutoBohrTurns.delete(turnKey);
    }
    if (!openOnly && res?.providers_queried?.includes('bohr_paid')) markSlotUsed();
    // Chinese query zero-hit auto-bridge under default gap_or_deep policy (max 1 per turn, 0 silent English charges)
    if (!openOnly && !skipBohrForDomainFilter && effectiveArgs?.scope !== 'local' && fullBohrPlan && bohrPolicy === 'gap_or_deep' && !allowBohrInPlan && (res?.citable_hits ?? 0) === 0 && /[\u4e00-\u9fff]/.test(String(args?.query ?? '')) && !isSlotUsed() && !inFlightAutoBohrTurns.has(turnKey)) {
      inFlightAutoBohrTurns.add(turnKey);
      try {
        const rescuePlan = { ...fullBohrPlan, providers: ['bohr_paid'] };
        res = await runSearch({
          args: effectiveArgs, plan: rescuePlan, federatedSearch: searchFn,
          localSearch: useLocal ? opts => localLibrary.search(opts) : undefined,
          stateRoot, signal, paperSession, routing, callId: rawCallId, ownerId,
        });
        if (res?.providers_queried?.includes('bohr_paid')) markSlotUsed();
      } finally {
        inFlightAutoBohrTurns.delete(turnKey);
      }
    }
    rememberSessionHits(ownerId, res?.results);
    const suggestAdvanced = !openOnly && !res?.providers_queried?.some(p => PAID_PROVIDERS.includes(p)) && (res?.citable_hits ?? 0) < 2;
    const output = {
      ...res,
      session_context: buildSessionCtx(isSlotUsed() ? 0 : (hadBohr ? 1 : 0), suggestAdvanced),
    };
    return attachWorkflowResult('search', output, ownerId, { args, startedAt: workflowStartedAt });
  }

  async function read(args = {}, { ownerId = 'default', signal, corpus = deferredLocalCorpus } = {}) {
    const workflowStartedAt = Date.now();
    const activeCorpus = (corpus === deferredLocalCorpus && localLibrary.isConfigured()) ? localLibrary : corpus;
    let effectiveArgs = args;
    const doiUrlMatch = typeof args?.url === 'string' ? /^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/\S+)$/i.exec(args.url.trim()) : null;
    const candidateLocalDoi = args?.doi || (doiUrlMatch ? decodeURIComponent(doiUrlMatch[1]) : '');
    if (candidateLocalDoi && !args?.doc_id && !args?.path && (!args?.url || Boolean(doiUrlMatch)) && activeCorpus === localLibrary) {
      const localDoc = await localLibrary.findByDoi(candidateLocalDoi, { signal });
      if (localDoc?.doc_id) effectiveArgs = { ...args, doc_id: localDoc.doc_id, doi: undefined, url: undefined };
    }
    const raw = await runRead({
      args: effectiveArgs,
      corpus: activeCorpus,
      external: externalReader,
      signal,
    });
    const remembered = reviews.remember(ownerId, raw);
    if (!Array.isArray(remembered?.evidence_cards)) return attachWorkflowResult('read', remembered, ownerId, { args, startedAt: workflowStartedAt });
    const cards = remembered.evidence_cards.map(card => {
      if (!card || card.layout === 'region' || card.layout === 'unlocated') return card;
      const signals = card.study_signals ?? extractStudySignals({ ...card, title: remembered.source?.title });
      return {
        ...card,
        study_signals: signals,
        ...(signals.scope_cues?.length ? { scope_cues: signals.scope_cues } : {}),
      };
    });
    const pTerms = primaryQueryTerms(args?.query);
    const hasQual = Boolean(args?.qualifier_query);
    const anySampleCards = cards.filter(c => hasSampleCounts(c?.quote ?? ''));
    const primarySampleCards = anySampleCards.filter(c => coversPrimaryAnalysisSamples(`${c?.quote ?? ''} ${c?.section ?? ''}`, pTerms, { searchRoles: c?.search_roles, hasQualifier: hasQual }));
    const otherSampleSections = [...new Set(anySampleCards.filter(c => !primarySampleCards.includes(c)).map(c => c?.section).filter(Boolean))];
    const sectionsCovered = [...new Set(cards.map(c => c?.section).filter(Boolean))];
    const suppList = Array.isArray(remembered.source?.related_supplements) ? remembered.source.related_supplements : [];
    const suppNote = suppList.length
      ? ` Companion local supplements: ${suppList.slice(0, 4).map(sp => `${sp.filename} (doc_id="${sp.doc_id}")`).join(', ')}.`
      : '';
    const hint = primarySampleCards.length === 0 && otherSampleSections.length > 0
      ? `Sample counts appear only in auxiliary sections (${otherSampleSections.join('; ')}). Do not apply those numbers to the primary analysis; run one targeted bear_read on this same DOI/URL for primary Table/Methods.${suppNote}`
      : (primarySampleCards.length === 0 && remembered.source?.read_scope === 'full_text'
        ? `No explicit sample counts (n) in these passages; before reporting sample sizes, run one targeted bear_read on this same DOI/URL for Table/Methods.${suppNote}`
        : null);
    const output = {
      ...remembered,
      evidence_cards: cards,
      design_coverage: {
        has_sample_counts: primarySampleCards.length > 0,
        sections_covered: sectionsCovered,
        ...(primarySampleCards.length === 0 && otherSampleSections.length > 0 ? { other_analysis_sample_sections: otherSampleSections } : {}),
        ...(hint ? { targeted_followup_hint: hint } : {}),
      },
    };
    return attachWorkflowResult('read', output, ownerId, { args, startedAt: workflowStartedAt });
  }

  async function checkHandleExists(wantDoi, signal) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      const sig = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
      const res = await fetch(`https://doi.org/api/handles/${encodeURIComponent(wantDoi)}`, {
        headers: { accept: 'application/json' },
        signal: sig,
      }).finally(() => clearTimeout(timer));
      if (!res.ok && res.status !== 404) return { knownMissing: false };
      const data = await res.json().catch(() => null);
      return { knownMissing: data?.responseCode === 100 };
    } catch {
      return { knownMissing: false };
    }
  }

  async function checkCrossrefDoi(wantDoi, signal) {
    if (!wantDoi || injectedSearch) return { authoritativeMiss: false, hit: null };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const sig = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
      const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(wantDoi)}`, {
        headers: { accept: 'application/json' },
        signal: sig,
      }).finally(() => clearTimeout(timer));
      if (res.status === 404) {
        const handle = await checkHandleExists(wantDoi, signal);
        return { authoritativeMiss: handle.knownMissing, hit: null };
      }
      if (!res.ok) return { authoritativeMiss: false, hit: null };
      const msg = (await res.json())?.message;
      if (!msg?.DOI) return { authoritativeMiss: false, hit: null };
      const title = Array.isArray(msg.title) ? msg.title[0] : (msg.title || '');
      const authors = Array.isArray(msg.author) ? msg.author.map(a => [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean) : [];
      const year = msg.issued?.['date-parts']?.[0]?.[0] ?? null;
      const venue = Array.isArray(msg['container-title']) ? msg['container-title'][0] : (msg['container-title'] || '');
      const rel = Object.entries(msg.relation ?? {}).flatMap(([kind, arr]) => (Array.isArray(arr) ? arr : []).map(x => ({ kind, doi: x?.id || '' }))).filter(x => x.doi);
      const isPreprint = msg.type === 'posted-content';
      return {
        authoritativeMiss: false,
        hit: {
          title, authors, year, venue, doi: msg.DOI, identifiers: { doi: msg.DOI },
          structured_fields: { is_preprint: isPreprint, related_versions: rel },
        },
      };
    } catch {
      return { authoritativeMiss: false, hit: null };
    }
  }

  async function lookupCitationPaper(entry, { ownerId = 'default', callId = '', agent, signal } = {}) {
    if (entry?.unresolvedCiteKey) return { hit: null };
    const wantDoi = String(entry?.doi || '').toLowerCase();
    const wantArxiv = stripArxivVersion(entry?.arxiv);
    const isPreprintEntry = Boolean(wantArxiv) || /^(?:10\.1101\/|10\.48550\/arxiv\.)/i.test(wantDoi);

    const cachedRecord = getCachedCitation(ownerId, entry);
    if (cachedRecord && !(isPreprintEntry && cachedRecord.hit && !cachedRecord.hit.published_doi && !cachedRecord.hit._preprintUpgradeChecked)) {
      return cachedRecord;
    }
    const sessionHit = (sessionHitsByOwner.get(ownerId) ?? []).find(h => matchEntryToHit(entry, h)) ?? null;
    if (sessionHit && !(isPreprintEntry && !sessionHit.published_doi && !sessionHit._preprintUpgradeChecked)) {
      return { hit: sessionHit };
    }

    let res = null;
    let exactHit = cachedRecord?.hit || sessionHit || null;
    let authoritativeMiss = false;

    if (!exactHit) {
      const query = entry?.doi
        || (entry?.arxiv ? `arXiv:${entry.arxiv}` : '')
        || (entry?.pmid ? `PMID:${entry.pmid}` : '')
        || entry?.title
        || `${entry?.author || ''} ${entry?.year || ''}`.trim();
      if (!query) return { hit: null };

      res = await search({
        query,
        scope: 'external',
        depth: 'quick',
        limit: 5,
        use_advanced: false,
        ...(entry?.title && !entry?.doi && !entry?.arxiv && !entry?.pmid ? { exact_title: true } : {}),
      }, { ownerId, callId, agent, signal, openOnly: true });
      const hits = res?.results ?? [];
      const hasExplicitId = Boolean(wantDoi || wantArxiv || entry?.pmid);
      exactHit = (wantDoi && hits.find(h => hitDoi(h) === wantDoi))
        || (wantArxiv && hits.find(h => stripArxivVersion(h.identifiers?.arxiv) === wantArxiv))
        || (entry?.pmid && hits.find(h => String(h.identifiers?.pmid || '') === String(entry.pmid)))
        || (hasExplicitId ? null : (hits[0] ?? null));

      const crossrefAllowed = res?.evidence_set?.id !== 'open_disabled' && (res?.providers_queried ?? []).includes('crossref');
      if (!exactHit && wantDoi && crossrefAllowed) {
        const reg = await checkCrossrefDoi(wantDoi, signal);
        exactHit = reg.hit;
        authoritativeMiss = reg.authoritativeMiss;
      }
    }

    if (exactHit && isPreprintEntry && !exactHit.published_doi && !exactHit._preprintUpgradeChecked && exactHit.title) {
      const rel = Array.isArray(exactHit.structured_fields?.related_versions) ? exactHit.structured_fields.related_versions : [];
      const hasRelPub = rel.some(v => /is-preprint-of/i.test(String(v?.kind || '')) && v?.doi);
      const exactDoi = hitDoi(exactHit);
      const alreadyPub = exactHit.structured_fields?.is_preprint !== true && Boolean(exactDoi) && !/^(?:10\.1101\/|10\.48550\/arxiv\.)/i.test(exactDoi) && Boolean(exactHit.venue) && !/\b(?:arxiv|biorxiv|medrxiv)\b/i.test(String(exactHit.venue));
      const origSurnames = new Set((exactHit.authors ?? []).flatMap(a => surnameTokens(a)));
      if (!hasRelPub && !alreadyPub && origSurnames.size > 0 && Number.isInteger(exactHit.year)) {
        const pubRes = await search({
          query: exactHit.title,
          scope: 'external',
          depth: 'quick',
          limit: 5,
          exact_title: true,
          use_advanced: false,
        }, { ownerId, callId, agent, signal, openOnly: true }).catch(() => null);
        const pubCandidate = (pubRes?.results ?? []).find(h => {
          const hd = hitDoi(h);
          if (!hd || /^(?:10\.1101\/|10\.48550\/arxiv\.)/i.test(hd)) return false;
          if (h.structured_fields?.is_preprint === true || !h.venue || /\b(?:arxiv|biorxiv|medrxiv)\b/i.test(String(h.venue))) return false;
          if (titleOverlap(exactHit.title, h.title) < 0.7) return false;
          if (!Number.isInteger(h.year) || h.year < exactHit.year - 1) return false;
          if (!Array.isArray(h.authors) || h.authors.length === 0) return false;
          const candSurnames = h.authors.flatMap(a => surnameTokens(a));
          if (!candSurnames.some(s => origSurnames.has(s))) return false;
          const candRel = Array.isArray(h.structured_fields?.related_versions) ? h.structured_fields.related_versions : [];
          if (candRel.some(v => /is-translation-of|is-version-of/i.test(String(v?.kind || '')))) return false;
          const candHasPreprints = candRel.filter(v => /^has-preprint$/i.test(String(v?.kind || '').trim()));
          if (candHasPreprints.length > 0) {
            const matchesPre = candHasPreprints.some(v => {
              const vd = String(v?.doi || '').toLowerCase();
              const va = stripArxivVersion(v?.arxiv || v?.id || '');
              return (wantDoi && vd === wantDoi) || (wantArxiv && va === wantArxiv);
            });
            if (!matchesPre) return false;
          }
          return true;
        });
        exactHit = {
          ...exactHit,
          _preprintUpgradeChecked: true,
          ...(pubCandidate ? {
            published_doi: hitDoi(pubCandidate),
            venue: pubCandidate.venue,
            year: pubCandidate.year,
            publication_status: 'peer_reviewed',
          } : {}),
        };
      } else {
        exactHit = { ...exactHit, _preprintUpgradeChecked: true };
      }
    }

    const providerOk = !res || (res?.diagnostics ?? []).some(d => d.successful);
    if (!exactHit && !authoritativeMiss && res && (res?.status === 'failed' || !providerOk)) {
      return { hit: null, transportError: res?.reason_code || 'lookup_unavailable' };
    }
    const result = { hit: exactHit, authoritativeMiss };
    rememberCitationRecord(ownerId, entry, result);
    if (exactHit && exactHit.citable !== false) rememberSessionHits(ownerId, [exactHit]);
    return result;
  }

  function review(args = {}, {
    ownerId = 'default', callId = '', agent, sessionMessages = null, signal,
    lookupPaper = null, enrichAbstracts = null, maxResultBytes = 7400, toolBudgetMs = 0,
    onProgress = null, onReport = null,
  } = {}) {
    const workflowStartedAt = Date.now();
    const finish = result => attachWorkflowResult('review', result, ownerId, { args, startedAt: workflowStartedAt });
    const hasFilePath = typeof args?.file_path === 'string' && Boolean(args.file_path.trim());
    const hasBibPath = typeof args?.bib_path === 'string' && Boolean(args.bib_path.trim());
    const hasReportPath = typeof args?.report_path === 'string' && Boolean(args.report_path.trim());
    if (!hasFilePath && Array.isArray(sessionMessages) && !userSuppliedDraft(sessionMessages, args?.draft)) {
      return finish({
        ok: false,
        error: 'No matching user-supplied manuscript. Answer the research question directly with its limits and paper links. Do not retry this tool with your answer.',
      });
    }
    if (args?.audit_mode !== 'batch_citations' && !hasFilePath && !hasBibPath && !hasReportPath) {
      const res = reviews.finish(ownerId, args, sessionHitsByOwner.get(ownerId) ?? []);
      if (typeof onReport === 'function' && res?.ok) onReport(renderReviewMarkdownReport(res));
      return finish(res);
    }
    return (async () => {
      await reviews.ready;
      const cfgRoots = Array.isArray(injectedWorkspaceRoots) ? injectedWorkspaceRoots : (currentConfig().storage?.workspace_roots ?? []);
      const workspaceRoots = await resolveWorkspaceRoots({
        configuredRoots: cfgRoots,
        allowCwdRoot: allowCwdRoot && !Array.isArray(injectedWorkspaceRoots),
      });
      return executeReviewRequest({
        args,
        ownerId,
        callId,
        agent,
        sessionMessages,
        signal,
        lookupPaper,
        enrichAbstracts,
        workspaceRoots,
        injectedSearch,
        currentConfig,
        resolveCredential,
        loadFederatedSearch,
        paidProviders: PAID_PROVIDERS,
        getCachedCitation,
        hasSessionMatch: (oid, entry) => (sessionHitsByOwner.get(oid) ?? []).some(h => matchEntryToHit(entry, h)),
        rememberCitationRecord,
        rememberSessionHits,
        lookupCitationPaper,
        finishSentenceReview: (oid, reviewArgs) => reviews.finish(oid, reviewArgs, sessionHitsByOwner.get(oid) ?? []),
        attachGates: res => {
          if (!res || typeof res !== 'object') return res;
          const gates = computeWorkflowGates('review', res, ownerId);
          return gates ? { ...res, workflow_gates: gates } : res;
        },
        maxResultBytes,
        toolBudgetMs,
        onProgress,
        onReport,
      });
    })().then(finish);
  }

  function dispose() {
    reviews.close?.();
    void localStats.flush?.();
    try { externalReader?.dispose?.(); } catch { /* ignore cleanup error */ }
  }

  return {
    get config() { return currentConfig(); },
    stateRoot,
    search,
    read,
    review,
    dispose,
  };
}
