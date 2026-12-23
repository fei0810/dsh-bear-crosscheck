import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const hasNumber = value => {
  const withoutIdentifiers = clean(value)
    .replace(/(?:https?:\/\/|doi\s*[:：]?\s*)\S+/giu, ' ')
    .replace(/\b(?:pmid|arxiv)\s*[:：#]?\s*\S+/giu, ' ')
    .replace(/\b(?:table|figure|fig(?:ure)?|appendix|section|page|p\.)\s*[-_.]?\s*\d+\b/giu, ' ');
  return /(?<![A-Za-z])\d+(?:\.\d+)?/u.test(withoutIdentifiers);
};

const HIGH_RISK_PATTERNS = [
  /否定|没有|未报告|未观察到|不支持|排除|仅限|亚组|基线|对照|因果|导致|增加|下降|升高|降低/u,
  /\b(?:not reported|no significant|failed to|only among|restricted to|caused by|increase|decrease|baseline|subgroup|control|causal)\b/iu,
];
const LONG_DOCUMENT_PATTERNS = [
  /长文|年报|补充材料|附录|全文|表格|图注|年度报告/u,
  /\b(?:annual report|supplement(?:ary)?|appendix|full.?text|table|figure|long document)\b/iu,
];
const IDENTITY_PATTERNS = [/^\s*(?:10\.\d{4,9}\/|doi\s*[:：]|pmid\s*[:：]?|arxiv\s*[:：]?)/iu, /exact_title/u];

function addSignal(signals, value) {
  if (value && !signals.includes(value)) signals.push(value);
}

function taskText(tool, args) {
  return clean([
    tool,
    args?.query,
    args?.qualifier_query,
    args?.evidence_gap,
    args?.title,
    args?.author,
    args?.year,
    args?.version,
    args?.published_doi,
    args?.draft,
    ...(Array.isArray(args?.sentences) ? args.sentences.map(row => `${row?.original ?? ''} ${row?.text ?? ''}`) : []),
  ].join(' '));
}

function riskSignals(tool, args, state = {}) {
  const text = taskText(tool, args);
  const signals = [];
  const identityOnlySearch = tool === 'search'
    && (args?.exact_title || args?.doi || args?.pmid || args?.arxiv || args?.title || args?.author || args?.year)
    && !args?.draft && !args?.evidence_gap && !Array.isArray(args?.sentences);
  const numeric = !identityOnlySearch && hasNumber(text);
  const longDocument = LONG_DOCUMENT_PATTERNS.some(re => re.test(text))
    || Number(args?.max_chars) > 6000 || (Array.isArray(args?.pages) && args.pages.length > 2)
    || text.length > 2600;
  if (HIGH_RISK_PATTERNS.some(re => re.test(text))) addSignal(signals, 'semantic_polarity_or_scope');
  if (numeric) addSignal(signals, 'numeric_or_unit_claim');
  if (args?.qualifier_query) addSignal(signals, 'qualifier_query_present');
  if (args?.evidence_gap) addSignal(signals, 'explicit_evidence_gap');
  if (args?.exact_title || args?.doi || args?.pmid || args?.arxiv || args?.title || args?.author || args?.year) {
    addSignal(signals, 'source_identity_or_version_check');
  }
  if (longDocument) addSignal(signals, 'long_document_or_layout');
  if (args?.audit_mode === 'batch_citations') addSignal(signals, 'batch_citation_audit');
  if (Array.isArray(args?.sentences) && args.sentences.length > 1) addSignal(signals, 'multi_sentence_review');
  if (state?.read_status === 'partial' || state?.read_status === 'abstract_only') addSignal(signals, 'limited_read_scope');
  if (state?.has_next || state?.truncated) addSignal(signals, 'unfinished_evidence_window');
  if (state?.sample_counts_missing) addSignal(signals, 'analysis_sample_count_missing');
  if (Number(state?.evidence_count) > 0 || state?.has_session_evidence) addSignal(signals, 'existing_evidence_available');
  if (Number(state?.same_query_count) >= 2 || state?.no_progress) addSignal(signals, 'repeated_query_or_no_progress');
  if (state?.capabilities?.paid_search === false && (args?.use_advanced || args?.evidence_gap)) {
    addSignal(signals, 'requested_capability_unavailable');
  }
  return { text, signals, numeric, longDocument };
}

function routeFor(tool, args, signals, details) {
  if (args?.audit_mode === 'batch_citations') return 'batch_citation_audit';
  if (details.longDocument) return 'long_document_read';
  if (tool === 'review' && signals.length > 0) return 'high_risk_review';
  if (tool === 'review') return 'draft_review';
  if (tool === 'read') return signals.length > 0 ? 'evidence_read' : 'targeted_read';
  if (tool === 'search' && (signals.includes('source_identity_or_version_check') || IDENTITY_PATTERNS.some(re => re.test(String(args?.query ?? ''))))) return 'identity_lookup';
  if (tool === 'search' && signals.includes('existing_evidence_available') && !args?.evidence_gap) return 'evidence_reuse_check';
  return 'research_qa';
}

export function planCrossCheckWorkflow({ tool = 'unknown', args = {}, state = {} } = {}) {
  const details = riskSignals(tool, args, state);
  const route = routeFor(tool, args, details.signals, details);
  const score = details.signals.reduce((sum, signal) => sum + (
    ['semantic_polarity_or_scope', 'numeric_or_unit_claim', 'long_document_or_layout', 'unfinished_evidence_window', 'repeated_query_or_no_progress'].includes(signal) ? 2 : 1
  ), 0);
  const semanticReview = tool === 'review' && details.signals.includes('semantic_polarity_or_scope');
  const hardRisk = details.signals.some(signal => ['long_document_or_layout', 'unfinished_evidence_window', 'repeated_query_or_no_progress'].includes(signal));
  const risk = route === 'batch_citation_audit' || route === 'identity_lookup'
    ? 'low'
    : semanticReview || hardRisk || score >= 4 ? 'high' : score >= 2 ? 'medium' : 'low';
  const effort = risk === 'high' ? 'high' : risk === 'medium' ? 'medium' : 'low';
  const depth = risk === 'high' ? 'deep' : risk === 'medium' ? 'standard' : 'quick';
  const reviewPass = risk === 'high' ? 'fresh_context' : risk === 'medium' ? 'deterministic' : 'none';
  const budget = risk === 'high' ? 'deep' : risk === 'medium' ? 'standard' : 'fast';
  const mandatoryGates = ['stable_evidence_keys', 'delivery_integrity'];
  if (details.signals.includes('source_identity_or_version_check')) mandatoryGates.push('identifier_subset');
  if (details.signals.includes('numeric_or_unit_claim')) mandatoryGates.push('calculation');
  const hasExistingEvidence = details.signals.includes('existing_evidence_available');
  const noProgress = details.signals.includes('repeated_query_or_no_progress');
  const planCore = {
    tool,
    route,
    risk,
    signals: details.signals,
    effort_hint: effort,
    retrieval_depth_hint: args?.depth ?? depth,
    review_pass: reviewPass,
    budget_profile: budget,
    evidence_policy: hasExistingEvidence ? 'reuse_before_new_search' : 'new_evidence_allowed',
    recovery_policy: noProgress ? 'stop_or_change_query_before_retry' : risk === 'high' ? 'one_targeted_retry' : 'none',
    mandatory_gates: mandatoryGates,
    capability_observation: state?.capabilities ?? 'not_observed',
  };
  return {
    planner_version: 'crosscheck.router.shadow.v1',
    mode: 'shadow',
    shadow_only: true,
    ...planCore,
    model_policy: 'inherit_host_configuration',
    model_override: null,
    decision_model_policy: 'deterministic_shadow_signals',
    decision_model_override: null,
    execution_effect: 'none',
    max_escalations: risk === 'high' ? 1 : 0,
    plan_id: `P${digest(planCore)}`,
  };
}

