import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);
const text = value => String(value ?? '');
const normalizeDoi = raw => text(raw).trim()
  .replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, '')
  .replace(/^doi\s*[:：]\s*/iu, '')
  .replace(/[.,;:，；。》】)\]]+$/u, '')
  .toLowerCase();

function identifierKey(kind, value) {
  return `${kind}:${String(value).trim().toLowerCase()}`;
}

function addIdentifier(set, raw) {
  const value = text(raw).trim();
  if (!value) return;
  const doi = normalizeDoi(value);
  if (/^10\.\d{4,9}\/\S+$/iu.test(doi)) {
    set.add(identifierKey('doi', doi));
    set.add(identifierKey('url', `https://doi.org/${doi}`));
    return;
  }
  const pmid = value.match(/^(?:pmid\s*[:：]?\s*)?(\d{5,10})$/iu)?.[1];
  if (pmid) {
    set.add(identifierKey('pmid', pmid));
    set.add(identifierKey('url', `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`));
    return;
  }
  const arxiv = value.match(/^(?:arxiv\s*[:：]?\s*)?(\d{4}\.\d{4,5})(?:v\d+)?$/iu)?.[1];
  if (arxiv) {
    set.add(identifierKey('arxiv', arxiv.toLowerCase()));
    set.add(identifierKey('url', `https://arxiv.org/abs/${arxiv}`));
    return;
  }
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      set.add(identifierKey('url', url.href.replace(/#.*$/u, '')));
    }
  } catch { /* Ignore prose that is not a URL. */ }
}

export function identifiersFromText(value) {
  const source = text(value);
  const out = new Set();
  for (const match of source.matchAll(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*[:：]\s*)(10\.\d{4,9}\/[^\s\]})>"'，；。]+)/giu)) addIdentifier(out, match[1]);
  for (const match of source.matchAll(/\b(10\.\d{4,9}\/[^\s\]})>"'，；。]+)/giu)) addIdentifier(out, match[1]);
  for (const match of source.matchAll(/\bPMID\s*[:：#]?\s*(\d{5,10})\b/giu)) addIdentifier(out, match[1]);
  for (const match of source.matchAll(/\barXiv\s*[:：]?\s*(\d{4}\.\d{4,5})(?:v\d+)?\b/giu)) addIdentifier(out, match[1]);
  for (const match of source.matchAll(/https?:\/\/[^\s\]})>"'，；。]+/giu)) addIdentifier(out, match[0]);
  return [...out];
}

export function identifiersFromRecords(records = []) {
  const out = new Set();
  const visit = record => {
    if (!record || typeof record !== 'object') return;
    for (const value of [record.doi, record.published_doi, record.url, record.canonical_url, record.open_url, record.document_url, record.pmid]) addIdentifier(out, value);
    for (const value of [record.identifiers, record.canonical, record.evidence]) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  };
  records.forEach(visit);
  return [...out];
}

export function stableEvidenceKey(card = {}) {
  return `E${digest([
    text(card.open_url || card.url).replace(/#.*$/u, ''),
    Number.isSafeInteger(card.char_start) ? card.char_start : null,
    Number.isSafeInteger(card.char_end) ? card.char_end : null,
    text(card.quote),
    text(card.source_sha256),
    text(card.read_scope),
  ])}`;
}

export function annotateEvidenceCard(card = {}) {
  return card?.evidence_key ? card : { ...card, evidence_key: stableEvidenceKey(card) };
}

export function identifierSubsetGate(outputText, allowed = []) {
  const found = identifiersFromText(outputText);
  if (!found.length) return { status: 'not_applicable', passed: true, checked: 0, unknown: [], action: 'allow' };
  const allow = new Set(allowed);
  const unknown = found.filter(value => !allow.has(value));
  return {
    status: unknown.length ? 'blocked' : 'passed',
    passed: unknown.length === 0,
    checked: found.length,
    unknown,
    action: unknown.length ? 'block_adoption' : 'allow',
  };
}

function closeEnough(actual, expected) {
  const tolerance = Math.max(0.01, Math.abs(expected) * 0.02);
  return Math.abs(actual - expected) <= tolerance;
}

export function calculationGate(value) {
  const source = text(value).normalize('NFKC');
  const checks = [];
  const issues = [];
  const formula = /(-?\d+(?:\.\d+)?)\s*(\/|÷|[×x*＋+−-])\s*(-?\d+(?:\.\d+)?)\s*(?:=|≈|约(?:为|等于)?|equals)\s*(-?\d+(?:\.\d+)?)(?:\s*(%|％))?/giu;
  for (const match of source.matchAll(formula)) {
    const left = Number(match[1]);
    const right = Number(match[3]);
    const reportedRaw = Number(match[4]);
    const actual = match[5] ? reportedRaw / 100 : reportedRaw;
    const op = match[2].replace('×', '*').replace('x', '*').replace('÷', '/').replace('＋', '+').replace('−', '-');
    let expected = null;
    if (op === '/' && right === 0) {
      issues.push(`division_by_zero:${match[0]}`);
      continue;
    }
    if (op === '/') expected = left / right;
    if (op === '*') expected = left * right;
    if (op === '+') expected = left + right;
    if (op === '-') expected = left - right;
    if (expected === null) continue;
    const passed = closeEnough(actual, expected);
    checks.push({ expression: match[0], expected, actual, passed });
    if (!passed) issues.push(`formula_mismatch:${match[0]}`);
  }
  const change = /(?:从|from)\s*(-?\d+(?:\.\d+)?)\s*(?:到|to)\s*(-?\d+(?:\.\d+)?)[^。.!?\n]{0,80}?(增加|下降|升高|降低|increase|decrease)\s*(-?\d+(?:\.\d+)?)\s*(%|％)/giu;
  for (const match of source.matchAll(change)) {
    const before = Number(match[1]);
    const after = Number(match[2]);
    const reported = Number(match[4]);
    if (before === 0) {
      issues.push(`relative_change_zero_baseline:${match[0]}`);
      continue;
    }
    const expected = Math.abs((after - before) / before * 100);
    const direction = /下降|降低|decrease/iu.test(match[3]) ? after <= before : after >= before;
    const passed = closeEnough(reported, expected) && direction;
    checks.push({ expression: match[0], expected, actual: reported, passed });
    if (!passed) issues.push(`relative_change_mismatch:${match[0]}`);
  }
  return {
    status: checks.length ? (issues.length ? 'blocked' : 'passed') : 'not_applicable',
    passed: issues.length === 0,
    checked: checks.length,
    checks,
    issues,
    action: issues.length ? 'block_adoption' : 'allow',
  };
}

export function deliveryGate(tool, result = {}) {
  const issues = [];
  let action = 'allow';
  if (result.ok === false) {
    issues.push('tool_result_not_ok');
    action = 'block_adoption';
  }
  if (tool === 'search' && result.ok !== false) {
    const status = result.retrieval_assessment?.status;
    const missing = Array.isArray(result.retrieval_assessment?.sufficiency?.missing)
      ? result.retrieval_assessment.sufficiency.missing
      : [];
    const citableHits = Number.isInteger(result.citable_hits)
      ? result.citable_hits
      : (Array.isArray(result.results) ? result.results.filter(h => h?.citable !== false).length : null);
    if (citableHits === 0 || missing.length > 0 || ['insufficient', 'failed'].includes(status)) {
      issues.push(`retrieval_${status || (citableHits === 0 ? 'empty' : 'partial')}`);
      action = 'report_partial';
    }
  }
  if (tool === 'read') {
    if (result.next || result.status === 'partial' || result.evidence_cards?.some(card => card.quality_flags?.includes?.('truncated'))) {
      issues.push('read_window_incomplete');
      action = 'continue_read';
    }
  }
  if (result.format === 'crosscheck.batch_audit.v1') {
    const summary = result.summary ?? {};
    if (summary.truncated_entries > 0) issues.push('batch_entries_truncated');
    if (summary.unprocessed > 0) issues.push('batch_entries_unprocessed');
    if (summary.omitted_for_size > 0) issues.push('batch_output_omitted_for_size');
    if (issues.length) action = 'complete_remaining_batch';
  }
  if (result.format === 'crosscheck.review.v1') {
    if (!Array.isArray(result.items) || !result.items.length) issues.push('review_items_missing');
    if (result.patch_preview && result.patch_preview.total_sentences !== result.items?.length) issues.push('review_delivery_matrix_mismatch');
    if (issues.length) action = 'block_adoption';
  }
  return { status: issues.length ? 'incomplete' : 'complete', passed: issues.length === 0, issues, action };
}

export function buildWorkflowGates({ tool, result = {}, outputText = '', allowedIdentifiers = [], cards = [] } = {}) {
  const annotated = cards.map(annotateEvidenceCard);
  const identifier_subset = identifierSubsetGate(outputText, allowedIdentifiers);
  const calculation = calculationGate(outputText);
  const stable_evidence_keys = {
    status: annotated.length ? (annotated.every(card => Boolean(card.evidence_key)) ? 'passed' : 'blocked') : 'not_applicable',
    passed: annotated.every(card => Boolean(card.evidence_key)),
    checked: annotated.length,
    action: annotated.every(card => Boolean(card.evidence_key)) ? 'allow' : 'block_adoption',
  };
  const delivery = deliveryGate(tool, result);
  const passed = identifier_subset.passed && calculation.passed && stable_evidence_keys.passed && delivery.passed;
  return {
    gate_version: 'crosscheck.workflow-gates.v1',
    mode: 'shadow',
    passed,
    adoption_allowed: passed,
    identifier_subset,
    stable_evidence_keys,
    calculation,
    delivery,
  };
}

