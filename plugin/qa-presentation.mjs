import { reviewExcerpts } from './review-excerpts.mjs';
import { arxivId } from './paper-identifiers.mjs';
export { arxivId };
// Host-facing research guidance and short tool results for a conversational answer.
export const QA_GUIDANCE = [
  'Lead every scientific answer in the user’s language with the direct judgment, immediately bound to the study population, sample size (N), comparator/baseline (e.g. expansive vs. constrictive rather than neutral, or full sample vs. unfamiliar subgroup), and endpoint type (objective physiological vs. self-report). Never attribute a subgroup or restricted-sample statistic to the full sample.',
  'State evidence scope honestly from study_signals.evidence_tier: if a finding comes only from abstract_only, explicitly say it is based on the abstract and do not extrapolate unverified table/subgroup numbers. Before stating a decisive number, mechanism, or boundary condition, call bear_read with doi/url plus query (and qualifier_query for competing baselines or subgroups) to check the open full text once.',
  'Use bear_search first for literature questions, and inspect its top-ranked primary experimental hits (calling bear_read on read_with when an open full-text URL/DOI is provided for a directly relevant study) before pivoting to recalled review or method papers. Open scholarly indexes run first; if Bohrium CLI (bohr-cli) (recommended) or Exa/Parallel credentials are available, pass evidence_gap (naming what decisive comparison or replication is missing) or use_advanced=true for Chinese/cross-disciplinary queries, counter-evidence, or complex fact-checking.',
  'Label preprints explicitly as [Preprint] and check related_versions for peer-reviewed journal versions; never count a preprint and its published version as two independent studies. When primary studies conflict with large pre-registered replications or meta-analyses, present the divergence side by side.',
  'When inspecting bear_read evidence_cards, preserve any card whose search_roles includes "design_context" or whose study_signals.scope_cues is non-empty (do not drop it with fixed .slice(0, 4)), inspect full card.quote or numbered card.excerpts (keys like <id>.1) plus card.study_signals.scope_cues and compare_before_review, and bind each sample size to its specific analysis (never divide total N evenly or copy one table’s n onto another analysis). If design_coverage.has_sample_counts is false on a full-text paper before reporting sample sizes, run one targeted bear_read on that same DOI/URL (query = specific Table/Results metric, qualifier_query = Methods/group allocation).',
  'Once 1–2 search batches surface core comparative DOIs (or session_context.known_citable_dois >= 6), reuse known DOIs via bear_read instead of running 6+ exploratory searches; format multi-study comparisons in chat as structured bullet points or compact narrow tables (at most 3 short columns) so right-hand cells do not clip in narrow viewports.',
  'When the user supplies a draft or AI-generated passage to check, verify each claim with bear_search + bear_read (using qualifier_query to catch subgroup/baseline mismatches and missing key papers), then call bear_review once with the original draft, verified/revised sentences, and exact excerpt keys. For >8-sentence sections, split into chunks sharing the same section_id with chunk_index and chunk_total (or pass file_path without sentences first to get the chunk plan). For unresolved conditions leave text empty with uncertainty; set done=true for standalone draft checks. For bibliographies or full drafts (.bib/.tex/.md or Word/Vancouver/APA/GB/T 7714 plain-text reference lists without DOIs, passing source_format="references" for pure reference lists), call bear_review with audit_mode="batch_citations" (prefer file_path for local workspace files, optionally setting audit_all=true and report_path to save a deterministic Markdown report + .corrected.bib), and when summary.next_offset is returned (>25 citations), call bear_review again with offset=summary.next_offset until all entries are audited.',
].join(' ');

const SAMPLE_CUE_RE = /\b(?:n\s*=\s*[\d,]+|[\d,]+\s+(?:participants?|subjects?|patients?|studies|experiments?|trials?|pairs?|samples?))\b/giu;
const QUALIFIER_CUE_RE = /\b(?:unfamiliar|familiar|subgroup|sub-sample|exclud(?:e|ed|ing)|restricted to|only among|only when|no neutral control|versus neutral|blinded|pre-?registered)\b|不熟悉|排除|仅在|仅限|亚组|中性对照|预注册/giu;

export function extractStudySignals(item = {}) {
  const title = String(item.title ?? '');
  const text = String(item.summary ?? item.quote ?? '');
  const combined = `${title}\n${text}`;
  const isPreprint = Boolean(item.structured_fields?.is_preprint || item.publication_status === 'preprint' || item.preprint_server);

  const doiStr = String(item.doi ?? item.identifiers?.doi ?? '');
  const urlStr = String(item.url ?? item.canonical_url ?? '');
  let studyType = 'primary_study';
  if (/\b(?:meta-analys[ie]s|systematic review|bayesian model-averaged meta-analysis)\b|元分析|系统综述/i.test(combined)) {
    studyType = 'meta_analysis';
  } else if (/\b(?:replication|registered report|reproducib|pre-registered replication)\b|独立复验|概念复制|重复研究/i.test(combined)) {
    studyType = 'replication';
  } else if (/^10\.17504\/protocols\.io\./i.test(doiStr) || /\bprotocols\.io\b/i.test(urlStr) || /\bprotocol(?:\s+v\d+)?$/i.test(title.trim()) || /^protocols?\s+for\b/i.test(title.trim())) {
    studyType = 'protocol';
  } else if (isPreprint) {
    studyType = 'preprint';
  } else if (/\b(?:randomized|clinical trial|phase\s+[i1234v]+)\b|随机对照|临床试验/i.test(combined)) {
    studyType = 'clinical_trial';
  } else if (/\breview\b|综述/i.test(title)) {
    studyType = 'review';
  }

  let evidenceTier = 'metadata_only';
  if (['fulltext', 'full_text', 'excerpt'].includes(item.claim_scope) || ['fulltext', 'full_text', 'excerpt'].includes(item.read_scope) || item.extraction === 'pdf') {
    evidenceTier = 'fulltext';
  } else if (item.claim_scope === 'structured_registry') {
    evidenceTier = 'structured_registry';
  } else if (item.claim_scope === 'abstract' || item.read_scope === 'abstract_only' || text.trim().length >= 80) {
    evidenceTier = 'abstract_only';
  }

  const cues = [];
  const seen = new Set();
  const pushCue = raw => {
    const clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 4) return;
    const norm = clean.toLowerCase();
    if (seen.has(norm)) return;
    const used = cues.reduce((sum, s) => sum + s.length, 0);
    if (used + clean.length > 260) return;
    seen.add(norm);
    cues.push(clean);
  };

  const clauses = text.split(/(?<=[.!?。！？])\s+|\n+/u).map(s => s.trim()).filter(Boolean);
  for (const clause of clauses) {
    if (cues.length >= 3) break;
    const allMatches = [
      ...clause.matchAll(new RegExp(QUALIFIER_CUE_RE.source, 'giu')),
      ...clause.matchAll(new RegExp(SAMPLE_CUE_RE.source, 'giu')),
    ];
    if (!allMatches.length) continue;
    if (clause.length <= 210) {
      pushCue(clause);
      continue;
    }
    const firstStart = Math.min(...allMatches.map(m => m.index));
    const lastEnd = Math.max(...allMatches.map(m => m.index + m[0].length));
    let start = Math.max(0, firstStart - 35);
    let end = Math.min(clause.length, Math.max(firstStart + 170, Math.min(firstStart + 210, lastEnd + 45)));
    if (start > 0 && /\S/.test(clause[start - 1])) {
      const ws = clause.indexOf(' ', start);
      if (ws > start && ws < firstStart) start = ws + 1;
    }
    if (end < clause.length && /\S/.test(clause[end])) {
      const ws = clause.indexOf(' ', end);
      if (ws > end && ws - start <= 230) end = ws;
    }
    pushCue(clause.slice(start, end));
  }

  return {
    study_type: studyType,
    evidence_tier: evidenceTier,
    scope_cues: cues,
  };
}


function readSelector(hit) {
  if (hit.doc_id) return { doc_id: hit.doc_id };
  const pmcid = String(hit.identifiers?.pmcid ?? '').match(/^PMC\d+$/i)?.[0];
  if (pmcid) return { url: `https://europepmc.org/articles/${pmcid.toUpperCase()}` };
  const arxiv = hit.identifiers?.arxiv;
  if (arxiv && arxivId(`https://arxiv.org/abs/${arxiv}`)) return { url: `https://arxiv.org/abs/${arxiv}` };
  const doi = hit.identifiers?.doi;
  if (doi) return { doi };
  if (arxivId(hit.canonical_url)) return { url: hit.canonical_url };
  if (/^https:\/\/(?:pmc\.ncbi\.nlm\.nih\.gov|europepmc\.org)\/articles\/PMC\d+\/?$/i.test(hit.canonical_url ?? '')) return { url: hit.canonical_url };
  return null;
}

export function compactAbstract(text, maxChars = 860) {
  const clean = typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : '';
  if (!clean) return { text: '', truncated: false };
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  let head = clean.slice(0, Math.min(340, Math.floor(maxChars * 0.4)));
  const headSpace = head.lastIndexOf(' ');
  if (headSpace > 260) head = head.slice(0, headSpace);
  head = head.trimEnd();
  const tailBudget = Math.max(120, maxChars - head.length - 3);
  const tailWindow = clean.slice(-tailBudget);
  let tail = tailWindow;
  const sentMatch = tailWindow.match(/(?<=[.!?。！？]\s+)\S/u);
  if (sentMatch && tailWindow.length - sentMatch.index >= Math.max(80, tailBudget - 100)) {
    tail = tailWindow.slice(sentMatch.index);
  } else {
    const wordMatch = tailWindow.match(/\s+(\S)/u);
    if (wordMatch) tail = tailWindow.slice(wordMatch.index + wordMatch[0].length - 1);
  }
  return { text: `${head} … ${tail.trimStart()}`, truncated: true };
}

export function presentHit(hit) {
  const compacted = compactAbstract(hit.summary, 860);
  const isRetracted = Boolean(hit.retracted || hit.structured_fields?.is_retracted);
  return {
    hit_id: hit.hit_id, title: hit.title?.slice(0, 350), first_author: hit.authors?.[0], year: hit.year, venue: hit.venue?.slice(0, 160),
    doi: hit.identifiers?.doi ?? null, url: hit.canonical_url ?? null, citable: hit.citable,
    ...(isRetracted
      ? { publication_status: 'retracted', retracted: true }
      : hit.structured_fields?.is_preprint
        ? { publication_status: 'preprint', preprint_server: hit.structured_fields.preprint_server }
        : {}),
    discovered_by: hit.discovered_by, ...(hit.structured_fields?.related_versions?.length ? { related_versions: hit.structured_fields.related_versions } : {}), claim_scope: hit.claim_scope, source_id: hit.source_id, doc_id: hit.doc_id,
    origin: hit.origin, read_with: readSelector(hit),
    study_signals: extractStudySignals(hit),
    ...(compacted.truncated ? { summary_truncated: true } : {}),
    summary: compacted.text || undefined,
  };
}

export function summarizeSearch(value, { maxBytes = 7400 } = {}) {
  const notableDiagnostics = (value.diagnostics ?? []).slice(0, 16)
    .filter(d => d && (
      d.successful === false
      || (d.status && !['completed', 'ok'].includes(d.status))
      || (d.reason_code && !['completed', 'ok'].includes(d.reason_code))
      || Boolean(d.task_id)
      || Boolean(d.error_detail)
    ))
    .map(({ provider, status, reason_code, task_id, error_detail }) => ({
      provider,
      status,
      ...(reason_code && reason_code !== status ? { reason_code } : {}),
      ...(task_id ? { task_id } : {}),
      ...(error_detail ? { error_detail: String(error_detail).slice(0, 160) } : {}),
    }));
  const evidenceSet = value.evidence_set
    ? {
        id: value.evidence_set.id,
        ...(Number.isInteger(value.evidence_set.count) ? { count: value.evidence_set.count } : {}),
      }
    : undefined;
  const summary = {
    status: value.status, scope: value.scope, total_hits: value.total_hits, citable_hits: value.citable_hits,
    transport_status: value.transport_status, effective_mode: value.effective_mode,
    retrieval_assessment: { status: value.retrieval_assessment?.status, missing: value.retrieval_assessment?.sufficiency?.missing },
    providers_queried: value.providers_queried,
    ...(evidenceSet ? { evidence_set: evidenceSet } : {}),
    ...(notableDiagnostics.length ? { diagnostics: notableDiagnostics } : {}),
    degradations: value.degradations?.slice(0, 12).map(({ reason_code }) => reason_code),
    ...(value.session_context ? { session_context: value.session_context } : {}),
    ...(value.paid_repeat_skipped?.length ? { paid_repeat_skipped: value.paid_repeat_skipped } : {}),
    ...(value.title_candidates?.length ? { title_candidates: value.title_candidates.map(presentHit), candidate_guidance: 'Near title only. Compare the canonical title, authors and DOI before using this paper. Read by DOI for missing evidence.' } : {}),
    ...(value.reused_dois?.length ? { reused_dois: value.reused_dois } : {}),
    results: [], omitted_hits: value.results.length,
  };
  const rows = value.results.map(presentHit);
  // Reserve room for evidence before adding more bibliographic records. The
  // visible abstracts are excerpts; the evidence set keeps the original data.
  const byEvidence = [...rows.filter(hasFinding), ...rows.filter(hit => !hasFinding(hit))];
  summary.next_decision = !byEvidence.some(hasFinding)
    ? 'These records establish at most paper identity. Read a relevant candidate or name the missing comparison in the next search.'
    : (value.session_context?.known_citable_dois ?? 0) >= 6
      ? 'Session already holds sufficient candidate DOIs. Stop broad exploratory searches; use bear_read on known DOIs (including targeted Table/Methods reads for missing sample counts) and search again only for a specific named evidence_gap.'
      : 'Compare reported findings and conditions. Answer if covered. Read by DOI only for a material missing detail; seek another study only for a named gap.';
  for (const { summary: abstract, ...citation } of byEvidence) {
    const paper = { ...citation };
    if (abstract) paper.summary = abstract;
    summary.results.push(paper);
    if (Buffer.byteLength(JSON.stringify(summary)) > maxBytes) {
      summary.results.pop();
      break;
    }
    summary.omitted_hits--;
  }
  if (Buffer.byteLength(JSON.stringify(summary)) > maxBytes && summary.title_candidates?.length) {
    while (summary.title_candidates.length > 0 && Buffer.byteLength(JSON.stringify(summary)) > maxBytes) {
      summary.title_candidates.pop();
    }
    if (!summary.title_candidates.length) delete summary.title_candidates;
  }
  while (summary.results.length > 0 && Buffer.byteLength(JSON.stringify(summary)) > maxBytes) {
    summary.results.pop();
    summary.omitted_hits++;
  }
  if (Buffer.byteLength(JSON.stringify(summary)) > maxBytes && Array.isArray(summary.diagnostics)) {
    for (const d of summary.diagnostics) delete d.error_detail;
  }
  return summary;
}

function hasFinding(hit) {
  return hit.citable !== false && Boolean(hit.summary) && ['abstract', 'fulltext', 'structured_registry'].includes(hit.claim_scope);
}

// Passage bodies, anchors and evidence cards overlap. Give the model one copy
// of each excerpt, while the structured tool value retains the full contract.
export function presentRead(value, { maxBytes = 7400 } = {}) {
  const { source, evidence_cards = [], next, degradations, status } = value;
  const view = {
    ok: value.ok, status,
    ...(value.page_verified === false ? { page_verified: false } : {}),
    source: source && { title: source.title?.slice(0, 350), doi: source.doi, url: source.url,
      doc_id: source.doc_id, origin: source.origin, read_scope: source.read_scope,
      ...(source.related_supplements?.length ? { related_supplements: source.related_supplements.slice(0, 6) } : {}) },
    ...(value.supplementary_hint ? { supplementary_hint: value.supplementary_hint } : {}),
    ...(value.wording_check ? { wording_check: value.wording_check } : {}),
    ...(value.design_coverage ? { design_coverage: value.design_coverage } : {}),
    ...(value.numeric_comparisons?.length ? { compare_before_review: value.numeric_comparisons.map(pair => ({ phrase: pair.phrase, reports: pair.reports })) } : {}),
    next, ...(['invalid_request', 'needs_selection'].includes(status) ? { correction: degradations?.[0]?.impact } : {}), degradations: degradations?.slice(0, 8).map(({ reason_code }) => reason_code),
    candidates: value.candidates?.slice(0, 5).map(({ doc_id, title }) => ({ doc_id, title })),
    evidence_cards: [],
  };
  view.citation_guidance = 'For a research question, answer directly with the judgment, material conditions and linked papers once supported. Label any remaining uncertainty.';
  if (!evidence_cards.length) {
    view.citation_guidance += ' This lookup provides no quotable evidence. Do not retain an unsupported number.';
  } else if (value.wording_check) {
    view.citation_guidance += ' Only for manuscript wording supplied by the user, submit the original draft and copy-ready sentences to bear_review with the decisive excerpt keys.';
  }
  for (const card of evidence_cards) {
    if (card.layout === 'unlocated') continue;
    if (card.layout === 'region') {
      view.evidence_cards.push({ region_key: card.evidence_id, page: card.page, open_url: card.open_url, matched_search_terms: card.matched_terms,
        review: 'Visual verification required. Link the region for inspection. Only for a user-supplied manuscript, use its region_key with empty text and uncertainty. Do not transcribe the formula or seek another rendering of it.' });
      continue;
    }
    const entry = { evidence_id: card.evidence_id, evidence_key: card.evidence_key, open_url: card.open_url, page: card.page, section: card.section, read_scope: card.read_scope,
      study_signals: extractStudySignals({ ...card, title: source?.title }),
      ...(card.search_roles ? { search_roles: card.search_roles } : {}),
      char_start: card.char_start, char_end: card.char_end, quality_flags: card.quality_flags,
      quote: card.quote, context: { before: card.context?.before?.slice(-150), after: card.context?.after?.slice(0, 150) } };
    view.evidence_cards.push(entry);
    // Keep a representative excerpt from each card inside the host event's 8 KiB display window.
    const budget = Math.max(128, Math.floor((maxBytes * 0.65) / evidence_cards.length));
    if (Buffer.byteLength(entry.quote) > budget) {
      const prefix = Buffer.from(entry.quote).subarray(0, budget).toString('utf8').replace(/\uFFFD$/, '');
      entry.quote = prefix;
      entry.excerpt_shortened = true;
      delete entry.context.after;
      if (Number.isSafeInteger(entry.char_start)) entry.continue_at = entry.char_start + prefix.length;
    }
    if ((value.wording_check || card.extraction === 'pdf') && card.evidence_id) {
      const shown = entry.quote.replace(/\s+/gu, ' ').trim();
      const spans = [];
      let offset = 0;
      for (const span of reviewExcerpts(card.quote)) {
        const at = shown.indexOf(span, offset);
        if (at < 0) break;
        spans.push(span);
        offset = at + span.length;
      }
      if (spans.length) {
        const tail = shown.slice(offset).trim();
        if (tail) entry.tail_quote = tail;
        entry.excerpts = Object.fromEntries(spans.map((span, index) => [card.evidence_id + '.' + (index + 1), span]));
        delete entry.quote;
        delete entry.evidence_id;
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(view)) > maxBytes) {
    for (const card of view.evidence_cards) delete card.context;
  }
  if (view.evidence_cards.some(card => card.excerpts) && Buffer.byteLength(JSON.stringify(view)) > maxBytes) {
    for (const card of view.evidence_cards) {
      delete card.quality_flags;
      delete card.tail_quote;
      delete card.char_start;
      delete card.char_end;
    }
    // Keep the event parseable within the host byte limit. Drop whole
    // excerpts, never a partial evidence key or half a JSON object.
    const compared = new Set(value.numeric_comparisons?.flatMap(pair => pair.reports.map(r => r.id)));
    while (Buffer.byteLength(JSON.stringify(view)) > maxBytes) {
      const candidates = view.evidence_cards.filter(c => c.excerpts && Object.keys(c.excerpts).length > 1 && Object.keys(c.excerpts).some(k => !compared.has(k)))
        .sort((a, b) => Object.keys(b.excerpts).length - Object.keys(a.excerpts).length);
      if (!candidates.length) break;
      const card = candidates[0];
      const keys = Object.keys(card.excerpts).filter(k => !compared.has(k));
      const expendable = keys.findLast(k => !/\d/.test(card.excerpts[k]));
      delete card.excerpts[expendable ?? keys.at(-1)];
      card.excerpt_shortened = true;
    }
  }
  return view;
}

const EVICT_TIERS = [
  new Set(['verified']),
  new Set(['unverified']),
  new Set(['preprint_superseded', 'author_year_mismatch', 'title_mismatch']),
  new Set(['claim_mismatch']),
];

function dropLowPriorityPresentedItem(items) {
  for (const tier of EVICT_TIERS) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (tier.has(items[i]?.status)) { items.splice(i, 1); return; }
    }
  }
  items.pop();
}

export function presentReview(value, { maxBytes = 7400 } = {}) {
  if (!value || typeof value !== 'object') return value;
  const maxChars = Math.round(maxBytes * 1.074);
  const {
    workflow_plan: _wp,
    workflow_gates: _wg,
    workflow_experiment: _we,
    diagnostics_signals: _ds,
    ...rest
  } = value;
  const out = { ...rest };
  if (out.evidence_set && typeof out.evidence_set === 'object') {
    const { sha256: _sha, ...esRest } = out.evidence_set;
    out.evidence_set = esRest;
  }
  if (out.format !== 'crosscheck.review.v1') {
    if (out.format === 'crosscheck.batch_audit.v1' && Number.isInteger(out.summary?.next_offset)) {
      const rem = Math.max(0, (out.summary.detected_total ?? 0) - out.summary.next_offset);
      if (rem > 0) {
        out.next_batch_hint = `Call bear_review({ audit_mode: "batch_citations", source_format: "${out.source_format || 'auto'}", offset: ${out.summary.next_offset}${out.source_file ? `, file_path: "${out.source_file}"` : ', draft'} }) to verify the remaining ${rem} citations.`;
      }
    }
    const s = JSON.stringify(out);
    if (Buffer.byteLength(s) <= maxBytes && s.length < maxChars + 50) return out;
    if (out.format === 'crosscheck.batch_audit.v1' && Array.isArray(out.items)) {
      out.items = out.items.map(it => ({ ...it }));
      if (Buffer.byteLength(JSON.stringify(out)) > maxBytes && out.completed_references) delete out.completed_references;
      if (Buffer.byteLength(JSON.stringify(out)) > maxBytes && out.corrected_bibtex) out.corrected_bibtex = '';
      while (out.items.length > 0 && (Buffer.byteLength(JSON.stringify(out)) > maxBytes || JSON.stringify(out).length >= maxChars)) {
        dropLowPriorityPresentedItem(out.items);
        if (out.summary && typeof out.summary === 'object') {
          out.summary = { ...out.summary, omitted_for_size: (out.summary.omitted_for_size ?? 0) + 1 };
        }
      }
    }
    return out;
  }
  if (Number.isInteger(out.chunk_index) && Number.isInteger(out.chunk_total) && out.chunk_index < out.chunk_total) {
    out.next_chunk_hint = `Call bear_review with section_id="${out.section_id || 'section'}", chunk_index=${out.chunk_index + 1}, chunk_total=${out.chunk_total}${out.source_file ? `, file_path="${out.source_file}"` : ''} to continue the long section.`;
  }
  const fitsBytes = () => {
    const s = JSON.stringify(out);
    return Buffer.byteLength(s) <= maxBytes && s.length < maxChars;
  };
  const fitsChars = () => JSON.stringify(out).length < maxChars;
  if (fitsBytes()) return out;
  if (Array.isArray(out.items)) {
    out.items = out.items.map(row => ({
      ...row,
      evidence: Array.isArray(row.evidence) ? row.evidence.map(ref => ({ ...ref })) : [],
    }));
  }
  if (out.patch_preview?.unified_diff) {
    out.patch_preview = { ...out.patch_preview, unified_diff: '' };
    if (fitsBytes()) return out;
  }
  for (const row of out.items ?? []) {
    for (const ref of row.evidence) {
      ref.before = '';
      ref.after = '';
    }
  }
  if (fitsBytes()) return out;
  if (Array.isArray(out.related_clues)) {
    out.related_clues = out.related_clues.map(({ note: _n, ...clue }) => clue);
    if (fitsBytes()) return out;
  }
  for (const row of out.items ?? []) {
    for (const ref of row.evidence) {
      if (ref.title && ref.title.length > 80) ref.title = ref.title.slice(0, 80);
      if (typeof ref.quote === 'string' && ref.quote.length > 180) ref.quote = `${ref.quote.slice(0, 177)}…`;
    }
  }
  if (fitsBytes()) return out;
  if (out.patch_preview?.revised_paragraph) {
    out.patch_preview = { ...out.patch_preview, revised_paragraph: '' };
    if (fitsBytes() || fitsChars()) return out;
  }
  if (!fitsChars() && (out.related_clues || out.deep_review_handoff)) {
    delete out.related_clues;
    delete out.deep_review_handoff;
  }
  return out;
}
