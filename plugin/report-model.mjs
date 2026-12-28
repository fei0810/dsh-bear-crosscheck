/**
 * @fileoverview 核稿报告统一视图模型与内容锚点哈希生成器。
 *
 * 将逐句核对（`crosscheck.review.v1`）与批量验引（`crosscheck.batch_audit.v1`）
 * 规范化为严格脱敏、零本机绝对路径、可直接嵌入单文件 HTML 报告的 JSON 载荷。
 */
import { createHash } from 'node:crypto';
import { basename } from 'node:path';

const sha256Hex = v => createHash('sha256').update(String(v ?? ''), 'utf8').digest('hex');
const normSpace = s => String(s ?? '').replace(/\s+/gu, ' ').trim();

const AUDIT_PRIORITY = Object.freeze({
  retracted: 0,
  fabricated_doi: 1,
  claim_mismatch: 2,
  author_year_mismatch: 3,
  title_mismatch: 4,
  preprint_superseded: 5,
  unverified: 6,
  verified: 7,
});

const AUDIT_STATUS_LABELS = Object.freeze({
  verified: '已核验',
  retracted: '已撤稿告警',
  fabricated_doi: '疑似编造 DOI',
  claim_mismatch: '疑似张冠李戴',
  author_year_mismatch: '作者或年份不符',
  title_mismatch: '题名不符',
  preprint_superseded: '已有正式期刊版',
  unverified: '待核实',
});

const SENTENCE_DECISION_LABELS = Object.freeze({
  keep: '可保留',
  revise: '建议改写',
  omit: '建议移除此处引用',
  unverified: '待核实',
});

const CLUE_LABELS = Object.freeze({
  seminal: '基石文献',
  counter: '反方线索',
  replication: '独立复验',
});

const NON_WAIVABLE_AUDIT_STATUSES = new Set(['retracted', 'fabricated_doi']);

export function safeHttpsUrl(raw) {
  try {
    const u = new URL(String(raw ?? ''));
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
  } catch {
    return '';
  }
}

function sanitizeRelativeSource(raw) {
  const s = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!s) return null;
  if (s.startsWith('/') || s.startsWith('~/') || /^[A-Za-z]:\//.test(s)) {
    return basename(s) || null;
  }
  return s.replace(/^(\.\.\/)+/, '').slice(0, 180) || null;
}

export function sentenceAnchorSha256(original) {
  return sha256Hex(`sent.v1|${normSpace(original)}`);
}

export function citationAnchorSha256(item = {}) {
  const idOrKey = String(item.canonical?.doi || item.claimed?.doi || item.key || '').trim().toLowerCase();
  const title = normSpace(item.canonical?.title || item.claimed?.title || '').toLowerCase();
  const year = String(item.canonical?.year || item.claimed?.year || '').trim();
  const status = String(item.status || '').trim();
  return sha256Hex(`cite.v1|${idOrKey}|${title}|${year}|${status}`);
}

function summarizeGates(gates) {
  if (!gates || typeof gates !== 'object') return null;
  return {
    mode: String(gates.mode || 'shadow'),
    passed: Boolean(gates.passed),
    adoption_allowed: Boolean(gates.adoption_allowed),
    delivery_status: String(gates.delivery?.status || 'unknown'),
    delivery_issues: Array.isArray(gates.delivery?.issues) ? gates.delivery.issues.slice(0, 8).map(String) : [],
    identifier_status: String(gates.identifier_subset?.status || 'not_applicable'),
    calculation_status: String(gates.calculation?.status || 'not_applicable'),
  };
}

function buildBatchViewModel(audit) {
  const s = audit.summary ?? {};
  const rawItems = Array.isArray(audit.items) ? audit.items : [];
  const total = Number.isFinite(s.total) ? s.total : rawItems.length;
  const detectedTotal = Number.isFinite(s.detected_total) ? s.detected_total : total;
  const unprocessed = Number(s.unprocessed) || 0;
  const truncated = Number(s.truncated_entries) || 0;
  const partial = Boolean(audit.status === 'partial' || unprocessed > 0 || truncated > 0 || detectedTotal > total);
  const partialNote = partial
    ? `仅完成 ${total} / ${detectedTotal} 条核验${unprocessed > 0 ? `（含超时未处理 ${unprocessed} 条）` : ''}${truncated > 0 ? `（待续审 ${truncated} 条）` : ''}${Number.isInteger(s.next_offset) ? `，下次传 offset: ${s.next_offset} 续审` : ''}；不可视作整稿已审完。`
    : '';

  const items = rawItems.map((item, idx) => {
    const status = String(item.status || 'unverified');
    const nonWaivable = NON_WAIVABLE_AUDIT_STATUSES.has(status);
    const waivable = !nonWaivable && status !== 'verified';
    const canonicalUrl = safeHttpsUrl(item.canonical?.url);
    const filterBucket = status === 'verified' ? 'passed' : status === 'unverified' ? 'unverified' : 'issue';
    return {
      index: idx + 1,
      key: String(item.key || `ref-${idx + 1}`).slice(0, 120),
      status,
      status_label: AUDIT_STATUS_LABELS[status] || status,
      filter_bucket: filterBucket,
      priority: AUDIT_PRIORITY[status] ?? 6,
      doi_completed: Boolean(item.doi_completed),
      unchecked_reason: item.unchecked_reason ? String(item.unchecked_reason) : null,
      reason: String(item.reason || '').slice(0, 600),
      claim_mismatch_kind: item.claim_mismatch_kind ? String(item.claim_mismatch_kind) : null,
      citing_sentence: item.citing_sentence ? String(item.citing_sentence).slice(0, 600) : null,
      claimed: item.claimed ? {
        title: item.claimed.title ? String(item.claimed.title).slice(0, 300) : null,
        author: item.claimed.author ? String(item.claimed.author).slice(0, 200) : null,
        year: item.claimed.year ?? null,
        doi: item.claimed.doi ? String(item.claimed.doi).slice(0, 180) : null,
      } : null,
      canonical: item.canonical ? {
        title: item.canonical.title ? String(item.canonical.title).slice(0, 300) : null,
        authors: Array.isArray(item.canonical.authors) ? item.canonical.authors.slice(0, 6).map(a => String(a).slice(0, 120)) : [],
        year: item.canonical.year ?? null,
        venue: item.canonical.venue ? String(item.canonical.venue).slice(0, 160) : null,
        doi: item.canonical.doi ? String(item.canonical.doi).slice(0, 180) : null,
        url: canonicalUrl || null,
      } : null,
      waivable,
      non_waivable_reason: nonWaivable ? '高危机器拦截项（撤稿 / 编造 DOI）不可豁免' : null,
      anchor_sha256: citationAnchorSha256(item),
    };
  }).sort((a, b) => a.priority - b.priority || a.index - b.index);

  const cov = s.claim_check_coverage ?? null;
  return {
    kind: 'batch_citations',
    title: 'Bear CrossCheck · 参考文献批量核验报告',
    generated_at: new Date().toISOString(),
    source_file: sanitizeRelativeSource(audit.source_file),
    source_sha256: audit.source_sha256 ? String(audit.source_sha256).slice(0, 64) : null,
    source_format: String(audit.source_format || 'auto'),
    expanded_tex_files: Array.isArray(audit.expanded_tex_files) ? audit.expanded_tex_files.map(sanitizeRelativeSource).filter(Boolean).slice(0, 40) : [],
    linked_bib_files: Array.isArray(audit.linked_bib_files) ? audit.linked_bib_files.map(sanitizeRelativeSource).filter(Boolean).slice(0, 40) : [],
    partial,
    partial_note: partialNote,
    summary: {
      total,
      detected_total: detectedTotal,
      verified: Number(s.verified) || 0,
      issues: Number(s.issues) || 0,
      unverified: Number(s.unverified) || 0,
      retracted: Number(s.retracted) || 0,
      fabricated_doi: Number(s.fabricated_doi) || 0,
      claim_mismatch: Number(s.claim_mismatch) || 0,
      mismatch: Number(s.mismatch) || 0,
      preprint_superseded: Number(s.preprint_superseded) || 0,
      doi_completed: Number(s.doi_completed) || 0,
      unprocessed,
      truncated_entries: truncated,
      next_offset: Number.isInteger(s.next_offset) ? s.next_offset : null,
      claim_check_coverage: cov ? {
        cited_sentences_total: Number(cov.cited_sentences_total) || 0,
        sole_citation_sentences_checked: Number(cov.sole_citation_sentences_checked) || 0,
        skipped_multi_citation_sentences: Number(cov.skipped_multi_citation_sentences) || 0,
        entries_checked_against_abstract: Number(cov.entries_checked_against_abstract) || 0,
        entries_skipped_no_abstract: Number(cov.entries_skipped_no_abstract) || 0,
      } : null,
      unchecked: s.unchecked ? {
        unresolved_key: Number(s.unchecked.unresolved_key) || 0,
        no_identifier: Number(s.unchecked.no_identifier) || 0,
        transport_error: Number(s.unchecked.transport_error) || 0,
        not_found: Number(s.unchecked.not_found) || 0,
      } : null,
    },
    workflow_gates: summarizeGates(audit.workflow_gates),
    items,
    corrected_bibtex: audit.corrected_bibtex ? String(audit.corrected_bibtex) : '',
    completed_references: audit.completed_references ? String(audit.completed_references) : '',
    related_clues: [],
  };
}

function buildSentenceViewModel(review) {
  const rawItems = Array.isArray(review.items) ? review.items : [];
  const chunkIndex = Number.isInteger(review.chunk_index) ? review.chunk_index : null;
  const chunkTotal = Number.isInteger(review.chunk_total) ? review.chunk_total : null;
  const partial = Boolean(chunkTotal && chunkTotal > 1);
  const partialNote = partial
    ? `当前报告仅覆盖长节第 ${chunkIndex ?? 1} / ${chunkTotal} 段（${rawItems.length} 句），不可视作整份稿件已完成核对。`
    : '';

  const items = rawItems.map((item, idx) => {
    const decision = String(item.decision || 'unverified');
    const hardGate = Boolean(item.hard_gate);
    const gateId = item.gate_id ? String(item.gate_id) : null;
    const waivable = !hardGate && (decision === 'revise' || decision === 'unverified');
    const filterBucket = decision === 'keep' ? 'passed' : decision === 'unverified' ? 'unverified' : 'issue';
    const evidence = (Array.isArray(item.evidence) ? item.evidence : []).map((ref, j) => ({
      index: j + 1,
      title: ref.title ? String(ref.title).slice(0, 200) : '',
      section: ref.section ? String(ref.section).slice(0, 80) : null,
      page: Number.isInteger(ref.page) ? ref.page : null,
      scope: ref.scope === 'abstract_only' ? 'abstract_only' : 'fulltext',
      url: safeHttpsUrl(ref.url) || null,
      quote: ref.quote ? String(ref.quote).slice(0, 900) : '',
    }));
    return {
      index: idx + 1,
      decision,
      decision_label: SENTENCE_DECISION_LABELS[decision] || decision,
      filter_bucket: filterBucket,
      hard_gate: hardGate,
      gate_id: gateId,
      line_start: Number.isInteger(item.line_start) ? item.line_start : null,
      line_end: Number.isInteger(item.line_end) ? item.line_end : null,
      original: String(item.original || ''),
      revision: String(item.revision || ''),
      reason: String(item.reason || '').slice(0, 600),
      evidence,
      waivable,
      non_waivable_reason: hardGate ? `硬门禁拦截项（${gateId || 'hard_gate'}）不可豁免` : null,
      anchor_sha256: sentenceAnchorSha256(item.original),
    };
  });

  const keepCount = items.filter(i => i.decision === 'keep').length;
  const reviseCount = items.filter(i => i.decision === 'revise').length;
  const unverifiedCount = items.filter(i => i.decision === 'unverified').length;
  const hardGateCount = items.filter(i => i.hard_gate).length;

  const relatedClues = (Array.isArray(review.related_clues) ? review.related_clues : []).map(c => ({
    kind: String(c.kind || 'seminal'),
    kind_label: CLUE_LABELS[c.kind] || '相关线索',
    title: String(c.title || '').slice(0, 180),
    year: c.year ?? null,
    venue: String(c.venue || '').slice(0, 100),
    url: safeHttpsUrl(c.url) || null,
    note: String(c.note || '').slice(0, 260),
  }));

  return {
    kind: 'sentence',
    title: `Bear CrossCheck · 稿句核对报告${partial ? `（第 ${chunkIndex ?? 1}/${chunkTotal} 段）` : ''}`,
    generated_at: new Date().toISOString(),
    source_file: sanitizeRelativeSource(review.source_file),
    source_sha256: review.source_sha256 ? String(review.source_sha256).slice(0, 64) : null,
    section_id: review.section_id ? String(review.section_id) : null,
    chunk_index: chunkIndex,
    chunk_total: chunkTotal,
    partial,
    partial_note: partialNote,
    summary: {
      total: items.length,
      verified: keepCount + reviseCount,
      keep: keepCount,
      revise: reviseCount,
      issues: reviseCount + hardGateCount,
      unverified: unverifiedCount,
      hard_gates: hardGateCount,
    },
    workflow_gates: summarizeGates(review.workflow_gates),
    items,
    related_clues: relatedClues,
    deep_review_handoff: review.deep_review_handoff ? String(review.deep_review_handoff) : null,
  };
}

export function buildReportViewModel(payload = {}) {
  if (payload?.format === 'crosscheck.batch_audit.v1') {
    return buildBatchViewModel(payload);
  }
  return buildSentenceViewModel(payload);
}
