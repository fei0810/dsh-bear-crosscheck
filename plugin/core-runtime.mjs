/**
 * @fileoverview 宿主无关的三工具核心运行时（DSH 插件与标准 MCP Server 共用）。
 *
 * 严格零 @deepseek-ai/* 依赖，可在纯 Node 24+ 环境下直接运行。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPaidRuntime } from '../src/search/paid-budget.mjs';
import { createPaperSession } from '../src/search/session-papers.mjs';
import {
  resolveRetrievalPlan,
  retrievalAllowSet,
  withDefaults,
} from './config.mjs';
import { createReviewLedger, userSuppliedDraft } from './draft-review.mjs';
import { createOpenAccessReader } from './open-access-reader.mjs';
import { coversPrimaryAnalysisSamples, hasSampleCounts, primaryQueryTerms } from './passage-link.mjs';
import { runRead } from './read.mjs';
import { extractStudySignals } from './qa-presentation.mjs';
import { runSearch } from './search.mjs';
import { sessionPaperHistory } from './session-papers.mjs';

const lazy = loader => {
  let promise;
  return () => (promise ??= loader());
};

const loadFederatedSearch = lazy(() => import('../src/search/federated-search.mjs'));

const deferredLocalCorpus = {
  read: async () => ({
    ok: false,
    status: 'not_indexed',
    source: null,
    passages: [],
    anchors: [],
    candidates: [],
    next: null,
    cache: { hit: false, source_verified_by: null, parser: null, artifact_sha256: null },
    degradations: [{
      capability: 'local_corpus',
      reason_code: 'local_corpus_deferred',
      impact: 'Local project corpus reading is deferred in this release; pass a DOI or open-access URL',
      retryable: false,
    }],
    evidence_cards: [],
  }),
};

export function resolveStateRoot(config, explicitStateDir) {
  const candidate = explicitStateDir?.trim() || config?.storage?.state_dir?.trim();
  return candidate || join(homedir(), '.bear-crosscheck', 'state');
}

export function createCrossCheckRuntime({
  rawConfig = {},
  resolveCredential,
  stateDir = null,
  externalReader: injectedReader = null,
  federatedSearch: injectedSearch = null,
  routing: injectedRouting = null,
} = {}) {
  const currentConfig = () => withDefaults(rawConfig);
  const initialConfig = currentConfig();
  retrievalAllowSet(initialConfig.retrieval);

  const stateRoot = resolveStateRoot(initialConfig, stateDir);
  const paidLedgerPath = join(stateRoot, 'paid-search-ledger.json');
  let paidBudgetKey = '';
  let paidBudget = null;
  const getPaidBudget = cfg => {
    const nextKey = `${cfg.retrieval.paid.budget_cny}:${cfg.retrieval.paid.max_searches_per_run}`;
    if (!paidBudget || paidBudgetKey !== nextKey) {
      paidBudgetKey = nextKey;
      paidBudget = createPaidRuntime({
        ledgerPath: paidLedgerPath,
        budgetCny: cfg.retrieval.paid.budget_cny,
        maxSearchesPerRun: cfg.retrieval.paid.max_searches_per_run,
      });
    }
    return paidBudget;
  };
  getPaidBudget(initialConfig);
  const externalReader = injectedReader ?? createOpenAccessReader({ stateRoot });
  const reviews = createReviewLedger();
  const papersFor = sessionPaperHistory(stateRoot);
  const mcpPaperSession = createPaperSession();
  const autoTurnLedger = new Map();

  async function search(args = {}, { ownerId = 'default', callId = '', signal, agent } = {}) {
    const liveConfig = currentConfig();
    let plan = await resolveRetrievalPlan(liveConfig, resolveCredential);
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
    const paperSession = agent ? await papersFor(agent) : mcpPaperSession;
    const explicitAdvanced = Boolean(args?.use_advanced) || Boolean(typeof args?.evidence_gap === 'string' && args.evidence_gap.trim());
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

    const hadBohr = plan.providers.includes('bohr_paid');
    if (!explicitAdvanced && isSlotUsed() && hadBohr && plan.providers.some(p => p !== 'bohr_paid')) {
      plan = {
        ...plan,
        providers: plan.providers.filter(p => p !== 'bohr_paid'),
        searchOptions: {
          ...plan.searchOptions,
          bohrApiKey: '',
          bohr: { ...plan.searchOptions.bohr, policy: 'gap_or_deep' },
        },
      };
    } else if (plan.providers.includes('bohr_paid') && (explicitAdvanced || plan.searchOptions?.bohr?.policy === 'primary')) {
      markSlotUsed();
    }

    const res = await runSearch({
      args,
      plan,
      federatedSearch: searchFn,
      stateRoot,
      signal,
      paperSession,
      routing,
      callId: rawCallId,
      ownerId,
      paidRuntime: getPaidBudget(liveConfig).fork(),
    });
    if (res?.providers_queried?.includes('bohr_paid')) markSlotUsed();
    return {
      ...res,
      session_context: {
        known_citable_dois: typeof paperSession?.size === 'function' ? paperSession.size() : 0,
        auto_bohr_remaining_in_turn: isSlotUsed() ? 0 : (hadBohr ? 1 : 0),
      },
    };
  }

  async function read(args = {}, { ownerId = 'default', signal, corpus = deferredLocalCorpus } = {}) {
    const raw = await runRead({
      args,
      corpus,
      external: externalReader,
      signal,
    });
    const remembered = reviews.remember(ownerId, raw);
    if (!Array.isArray(remembered?.evidence_cards)) return remembered;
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
    const hint = primarySampleCards.length === 0 && otherSampleSections.length > 0
      ? `Sample counts in the returned cards appear only in auxiliary/other sections (${otherSampleSections.join('; ')}), not in passages matching the primary queried analysis. Do not apply those numbers to the primary analysis; before reporting sample sizes, run one targeted bear_read on this same DOI/URL with query aimed at the primary Table/Results metric and qualifier_query aimed at Methods/group allocation.`
      : (primarySampleCards.length === 0 && remembered.source?.read_scope === 'full_text'
        ? 'No explicit sample/group counts (n) appeared in these passages. Before reporting sample sizes or group comparisons, run one targeted bear_read on this same DOI/URL with query aimed at the specific Table/Results metric and qualifier_query aimed at Methods/group allocation.'
        : null);
    return {
      ...remembered,
      evidence_cards: cards,
      design_coverage: {
        has_sample_counts: primarySampleCards.length > 0,
        sections_covered: sectionsCovered,
        ...(primarySampleCards.length === 0 && otherSampleSections.length > 0 ? { other_analysis_sample_sections: otherSampleSections } : {}),
        ...(hint ? { targeted_followup_hint: hint } : {}),
      },
    };
  }

  function review(args = {}, { ownerId = 'default', sessionMessages = null } = {}) {
    if (Array.isArray(sessionMessages) && !userSuppliedDraft(sessionMessages, args?.draft)) {
      return {
        ok: false,
        error: 'No matching user-supplied manuscript. Answer the research question directly with its limits and paper links. Do not retry this tool with your answer.',
      };
    }
    return reviews.finish(ownerId, args);
  }

  function dispose() {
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
