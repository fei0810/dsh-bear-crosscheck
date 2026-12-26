import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  calculationGate,
  deliveryGate,
  identifierSubsetGate,
  identifiersFromText,
  stableEvidenceKey,
} from '../plugin/workflow-gates.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';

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

test('[workflow runtime] search, read and review expose deterministic gates with zero shadow/evidence disk churn', async () => {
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
    assert.ok(search.workflow_gates);
    assert.equal('workflow_plan' in search, false);
    assert.equal(existsSync(join(stateDir, 'workflow-shadow.jsonl')), false);
    assert.equal(existsSync(join(stateDir, 'evidence')), false);

    const read = await runtime.read({ doi: '10.1000/demo.1', query: 'treatment control sample count' }, { ownerId: 'workflow-test' });
    assert.ok(read.evidence_cards[0].evidence_key);
    assert.equal(read.workflow_gates.stable_evidence_keys.passed, true);

    const draft = 'The treatment group had n=10.';
    const review = runtime.review({
      draft,
      done: true,
      sentences: [{ original: draft, text: draft, excerpts: [read.evidence_cards[0].evidence_id] }],
    }, { ownerId: 'workflow-test', sessionMessages: null });
    assert.equal(review.ok, true);
    assert.ok(review.workflow_gates);
  } finally {
    runtime.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
