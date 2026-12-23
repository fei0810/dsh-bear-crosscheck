import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  calculationGate,
  deliveryGate,
  identifierSubsetGate,
  identifiersFromText,
  stableEvidenceKey,
} from '../plugin/workflow-gates.mjs';
import { planCrossCheckWorkflow } from '../plugin/workflow-router.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { createWorkflowShadowLedger } from '../plugin/workflow-shadow.mjs';
import { planTargetedReread } from '../plugin/workflow-experiment.mjs';

const developmentCases = JSON.parse(readFileSync(new URL('./fixtures/workflow-development-set.json', import.meta.url), 'utf8'));

test('[workflow router] shadow plan keeps host model configuration and separates risk from retrieval', () => {
  const identity = planCrossCheckWorkflow({ tool: 'search', args: { query: '10.1000/demo.1', exact_title: true } });
  assert.equal(identity.route, 'identity_lookup');
  assert.equal(identity.risk, 'low');
  assert.equal(identity.effort_hint, 'low');
  assert.equal(identity.model_policy, 'inherit_host_configuration');
  assert.equal(identity.model_override, null);
  assert.equal(identity.decision_model_policy, 'deterministic_shadow_signals');
  assert.ok(identity.mandatory_gates.includes('identifier_subset'));
  assert.equal(identity.execution_effect, 'none');

  const high = planCrossCheckWorkflow({
    tool: 'review',
    args: { draft: '从 10 到 5 下降 50%，但原文未报告因果关系。', sentences: [{ original: 'x' }] },
  });
  assert.equal(high.mode, 'shadow');
  assert.equal(high.shadow_only, true);
  assert.equal(high.risk, 'high');
  assert.equal(high.route, 'high_risk_review');
  assert.equal(high.review_pass, 'fresh_context');
  assert.ok(high.signals.includes('numeric_or_unit_claim'));
  assert.ok(high.signals.includes('semantic_polarity_or_scope'));
  assert.ok(high.mandatory_gates.includes('calculation'));

  const reuse = planCrossCheckWorkflow({
    tool: 'search',
    args: { query: 'same paper' },
    state: { evidence_count: 2, has_session_evidence: true, capabilities: { paid_search: true } },
  });
  assert.equal(reuse.route, 'evidence_reuse_check');
  assert.equal(reuse.evidence_policy, 'reuse_before_new_search');

  const stalled = planCrossCheckWorkflow({
    tool: 'search',
    args: { query: 'same paper', evidence_gap: 'missing table' },
    state: { same_query_count: 2, no_progress: true, capabilities: { paid_search: false } },
  });
  assert.ok(stalled.signals.includes('repeated_query_or_no_progress'));
  assert.ok(stalled.signals.includes('requested_capability_unavailable'));
  assert.equal(stalled.recovery_policy, 'stop_or_change_query_before_retry');
});

test('[workflow router] retrospective development set keeps high-risk cases visible', () => {
  for (const item of developmentCases) {
    const plan = planCrossCheckWorkflow({ tool: item.tool, args: item.args, state: item.state });
    for (const [field, expected] of Object.entries(item.expect ?? {})) {
      if (field === 'gate') assert.ok(plan.mandatory_gates.includes(expected), `${item.id} missing ${expected}`);
      else assert.equal(plan[field], expected, `${item.id} ${field}`);
    }
  }
});

test('[workflow experiment] targeted reread is the only enabled variable for high-risk plans', () => {
  const high = planTargetedReread({
    workflowPlan: { risk: 'high' },
    args: { query: 'primary analysis', qualifier_query: 'subgroup' },
  });
  assert.equal(high.enabled, true);
  assert.equal(high.max_passes, 1);
  assert.equal(high.execution_effect, 'one_targeted_read_experimental_only');
  assert.match(high.query, /primary analysis.*subgroup/u);

  const medium = planTargetedReread({ workflowPlan: { risk: 'medium' }, args: { query: 'same' } });
  assert.equal(medium.enabled, false);
  assert.equal(medium.max_passes, 0);
  assert.equal(medium.execution_effect, 'none');
});

test('[workflow experiment] runtime executes at most one targeted reread per high-risk read task', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'crosscheck-targeted-reread-'));
  let calls = 0;
  const runtime = createCrossCheckRuntime({
    stateDir,
    rawConfig: {
      retrieval: { tier: 'keyless', local_library: { enabled: false } },
      workflow: { targeted_reread_experiment: true },
    },
    externalReader: {
      readOpenAccess: async () => {
        calls += 1;
        return {
          ok: true,
          status: 'ready',
          source: { title: 'Demo paper', doi: '10.1000/demo.1', url: 'https://doi.org/10.1000/demo.1', read_scope: 'full_text' },
          passages: [],
          anchors: [],
          candidates: [],
          next: null,
          cache: { hit: false },
          degradations: [],
          evidence_cards: [{
            evidence_key: `E${calls}`,
            open_url: 'https://doi.org/10.1000/demo.1#Results',
            section: calls === 1 ? 'Results' : 'Methods',
            read_scope: 'full_text',
            char_start: calls,
            char_end: calls + 10,
            quote: calls === 1 ? 'Primary result.' : 'Limiting condition.',
          }],
        };
      },
      dispose() {},
    },
  });
  try {
    const args = { doi: '10.1000/demo.1', query: 'full text table', max_chars: 12000, pages: [1, 2, 3] };
    const first = await runtime.read(args, { ownerId: 'experiment-test' });
    const second = await runtime.read(args, { ownerId: 'experiment-test' });
    assert.equal(calls, 3);
    assert.equal(first.workflow_experiment.executed, true);
    assert.equal(first.workflow_experiment.max_passes, 1);
    assert.equal(first.workflow_experiment.added_evidence_cards, 1);
    assert.equal(second.workflow_experiment.executed, undefined);
  } finally {
    runtime.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('[workflow gates] identifiers are an exact subset and stable evidence keys are content-addressed', () => {
  const text = 'DOI 10.1000/demo.1，PMID: 12345678，https://example.org/paper';
  const found = identifiersFromText(text);
  assert.ok(found.includes('doi:10.1000/demo.1'));
  assert.ok(found.includes('pmid:12345678'));
  assert.ok(found.includes('url:https://example.org/paper'));
  assert.equal(identifierSubsetGate(text, found).passed, true);
  assert.equal(identifierSubsetGate('DOI 10.1000/unknown.1', found).passed, false);

  const card = { open_url: 'https://doi.org/10.1000/demo.1#Results', char_start: 12, char_end: 30, quote: 'Exact evidence', read_scope: 'full_text' };
  assert.equal(stableEvidenceKey(card), stableEvidenceKey({ ...card }));
  assert.notEqual(stableEvidenceKey(card), stableEvidenceKey({ ...card, quote: 'Different evidence' }));
});

test('[workflow gates] explicit formulas and relative changes are checked without evaluating arbitrary code', () => {
  assert.equal(calculationGate('10 / 20 = 50%').passed, true);
  assert.equal(calculationGate('10 / 20 = 40%').passed, false);
  assert.equal(calculationGate('从 10 到 5 下降 50%').passed, true);
  assert.equal(calculationGate('从 10 到 5 增加 50%').passed, false);
  assert.equal(calculationGate('The answer is approximately ten percent.').status, 'not_applicable');
});

test('[workflow gates] delivery gate marks incomplete reads and truncated batch audits', () => {
  assert.equal(deliveryGate('read', { status: 'ready', next: { offset: 100 } }).action, 'continue_read');
  assert.equal(deliveryGate('review', { ok: false, error: 'cancelled' }).passed, false);
  assert.equal(deliveryGate('review', {
    format: 'crosscheck.batch_audit.v1',
    summary: { truncated_entries: 2, unprocessed: 0 },
  }).passed, false);
  assert.equal(deliveryGate('review', {
    format: 'crosscheck.review.v1',
    items: [{ original: 'a' }],
    patch_preview: { total_sentences: 1 },
  }).passed, true);
});

test('[workflow shadow] records hashed plan and result telemetry without raw task text', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'crosscheck-shadow-'));
  try {
    const ledger = createWorkflowShadowLedger({ stateRoot: stateDir });
    const row = ledger.record({
      ownerId: 'owner@example.com',
      tool: 'search',
      args: { query: 'private query text' },
      plan: { route: 'research_qa', risk: 'medium', signals: ['numeric_or_unit_claim'] },
      result: { ok: true, status: 'completed', results: [{ title: 'Demo' }], providers_queried: ['openalex'] },
      gates: { passed: true, adoption_allowed: true, delivery: { action: 'allow' } },
    });
    assert.match(row.task_key, /^\w+$/u);
    const saved = readFileSync(ledger.path, 'utf8');
    assert.doesNotMatch(saved, /private query text|owner@example\.com/u);
    assert.match(saved, /crosscheck\.workflow-shadow\.v1/u);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('[workflow runtime] search, read and review expose shadow plan, gates and stable evidence keys', async () => {
  const quote = 'The treatment group had n=10 and the control group had n=10.';
  const stateDir = mkdtempSync(join(tmpdir(), 'crosscheck-runtime-'));
  const runtime = createCrossCheckRuntime({
    stateDir,
    rawConfig: { retrieval: { tier: 'keyless', local_library: { enabled: false } } },
    federatedSearch: async () => ({
      status: 'completed',
      diagnostics: [{ provider: 'openalex', status: 'completed', successful: true, hit_count: 1, relevant_count: 1 }],
      results: [{ title: 'Demo paper', doi: '10.1000/demo.1', canonical_url: 'https://doi.org/10.1000/demo.1', citable: true, claim_scope: 'abstract', summary: 'A result.' }],
    }),
    externalReader: {
      readOpenAccess: async () => ({
        ok: true,
        status: 'ready',
        source: { title: 'Demo paper', doi: '10.1000/demo.1', url: 'https://doi.org/10.1000/demo.1', document_url: 'https://doi.org/10.1000/demo.1', read_scope: 'full_text' },
        passages: [{ text: quote, start: 0, end: quote.length, section: 'Results' }],
        anchors: [],
        candidates: [],
        next: null,
        cache: { hit: false },
        degradations: [],
        evidence_cards: [{
          open_url: 'https://doi.org/10.1000/demo.1#Results',
          title: 'Demo paper',
          section: 'Results',
          read_scope: 'full_text',
          char_start: 0,
          char_end: quote.length,
          quote,
          context: { before: '', after: '' },
        }],
      }),
      dispose() {},
    },
  });

  try {
    const search = await runtime.search({ query: 'demo paper', depth: 'quick' }, { ownerId: 'workflow-test' });
    assert.equal(search.workflow_plan.mode, 'shadow');
    assert.equal(search.workflow_plan.model_policy, 'inherit_host_configuration');
    assert.equal(search.workflow_plan.capability_observation.model_switch, false);
    assert.ok(search.workflow_gates);

    const repeated = await runtime.search({ query: 'demo paper', depth: 'quick' }, { ownerId: 'workflow-test' });
    assert.ok(repeated.workflow_plan.signals.includes('repeated_query_or_no_progress'));

    const read = await runtime.read({ doi: '10.1000/demo.1', query: 'treatment control sample count' }, { ownerId: 'workflow-test' });
    assert.ok(read.evidence_cards[0].evidence_key);
    assert.equal(read.workflow_plan.route, 'evidence_read');
    assert.equal(read.workflow_gates.stable_evidence_keys.passed, true);

    const draft = 'The treatment group had n=10.';
    const review = runtime.review({
      draft,
      done: true,
      sentences: [{ original: draft, text: draft, excerpts: [read.evidence_cards[0].evidence_id] }],
    }, { ownerId: 'workflow-test', sessionMessages: null });
    assert.equal(review.ok, true);
    assert.equal(review.workflow_plan.mode, 'shadow');
    assert.ok(review.workflow_gates);
    assert.match(readFileSync(join(stateDir, 'workflow-shadow.jsonl'), 'utf8'), /crosscheck\.workflow-shadow\.v1/u);
  } finally {
    runtime.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

