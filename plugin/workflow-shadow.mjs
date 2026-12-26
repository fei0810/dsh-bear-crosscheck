import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const MAX_SHADOW_BYTES = 2 * 1024 * 1024;

const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);

export function workflowTaskKey(tool, args = {}) {
  return digest({
    tool,
    query: clean(args.query),
    qualifier_query: clean(args.qualifier_query),
    evidence_gap: clean(args.evidence_gap),
    doi: clean(args.doi).toLowerCase(),
    pmid: clean(args.pmid),
    arxiv: clean(args.arxiv).toLowerCase(),
    exact_title: Boolean(args.exact_title),
    audit_mode: clean(args.audit_mode),
  });
}

export function workflowEvidenceCount(result = {}) {
  return Math.max(
    Array.isArray(result.results) ? result.results.length : 0,
    Array.isArray(result.evidence_cards) ? result.evidence_cards.length : 0,
    Number(result.evidence_set?.count) || 0,
  );
}

export function workflowResultSignature(result = {}) {
  return digest({
    ok: result.ok !== false,
    status: result.status,
    retrieval_status: result.retrieval_assessment?.status,
    result_count: Array.isArray(result.results) ? result.results.length : 0,
    evidence_count: Array.isArray(result.evidence_cards) ? result.evidence_cards.length : 0,
    providers: Array.isArray(result.providers_queried) ? result.providers_queried : [],
    next: Boolean(result.next),
    gate_status: result.workflow_gates?.delivery?.status,
  });
}

function ownerKey(ownerId) {
  return `O${digest(String(ownerId ?? 'default'))}`;
}

export function createWorkflowShadowLedger({ stateRoot, filename = 'workflow-shadow.jsonl', maxBytes = MAX_SHADOW_BYTES } = {}) {
  const path = stateRoot ? join(stateRoot, filename) : null;
  return {
    path,
    flush: () => Promise.resolve(),
    record({ ownerId = 'default', tool, args = {}, plan = {}, result = {}, gates = {}, startedAt = null } = {}) {
      if (!path) return null;
      const row = {
        schema: 'crosscheck.workflow-shadow.v1',
        at: new Date().toISOString(),
        owner_key: ownerKey(ownerId),
        task_key: workflowTaskKey(tool, args),
        tool,
        route: plan.route ?? null,
        risk: plan.risk ?? null,
        signals: Array.isArray(plan.signals) ? plan.signals : [],
        effort_hint: plan.effort_hint ?? null,
        retrieval_depth_hint: plan.retrieval_depth_hint ?? null,
        actual_mode: result.effective_mode ?? result.mode ?? null,
        actual_providers: Array.isArray(result.providers_queried) ? result.providers_queried : [],
        result_status: result.status ?? null,
        result_ok: result.ok !== false,
        result_signature: workflowResultSignature(result),
        evidence_count: workflowEvidenceCount(result),
        gate_passed: gates.passed ?? null,
        adoption_allowed: gates.adoption_allowed ?? null,
        gate_actions: [
          gates.identifier_subset?.action,
          gates.calculation?.action,
          gates.delivery?.action,
        ].filter(Boolean),
        elapsed_ms: Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : null,
      };
      try {
        mkdirSync(stateRoot, { recursive: true });
        try {
          if (statSync(path).size >= maxBytes) renameSync(path, `${path}.1`);
        } catch { /* file does not exist yet */ }
        appendFileSync(path, `${JSON.stringify(row)}\n`, 'utf8');
      } catch {
        return null;
      }
      return row;
    },
  };
}
