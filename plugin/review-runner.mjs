/**
 * @fileoverview bear_review 统一编排器：受控工作区文件读取、长稿件分块计划、
 * 批量验引多批续审汇总、缺失摘要批量补齐与确定性 Markdown 报告落盘。
 */
import { resolveRetrievalPlan } from './config.mjs';
import { enrichMissingCitationAbstracts } from './citation-abstract-enrich.mjs';
import { userReferencedPath, userSuppliedDraft } from './draft-review.mjs';
import {
  auditManuscriptCitations,
  formatBibtexEntry,
  parseManuscriptCitations,
} from './manuscript-audit.mjs';
import { finalizeBatchAuditSize, renderReviewMarkdownReport } from './markdown-report.mjs';
import {
  DEFAULT_MAX_WORKSPACE_CHARS,
  readWorkspaceDraftFile,
  splitDraftIntoChunks,
  writeWorkspaceAuditArtifacts,
} from './workspace-input.mjs';

const MAX_AUTO_AUDIT_BATCHES = 4;

function mergeFullBatchReports(batches, sourceFile) {
  if (!batches.length) return null;
  if (batches.length === 1) return batches[0];
  const items = batches.flatMap(b => b.items ?? []);
  const count = st => items.filter(i => i.status === st).length;
  const lastSum = batches.at(-1).summary ?? {};
  const verified = count('verified');
  const retracted = count('retracted');
  const fabricated = count('fabricated_doi');
  const preSup = count('preprint_superseded');
  const claimMis = count('claim_mismatch');
  const mismatch = count('author_year_mismatch') + count('title_mismatch');
  const unverified = count('unverified');
  const doiComp = items.filter(i => i.doi_completed).length;
  const absEnriched = batches.reduce((sum, b) => sum + (Number(b.summary?.abstracts_enriched) || 0), 0);
  const unprocessed = batches.reduce((sum, b) => sum + (Number(b.summary?.unprocessed) || 0), 0);
  return {
    ...batches.at(-1),
    ...(sourceFile ? { source_file: sourceFile } : {}),
    items,
    corrected_bibtex: batches.map(b => b.corrected_bibtex).filter(Boolean).join('\n\n'),
    completed_references: batches.map(b => b.completed_references).filter(Boolean).join('\n'),
    summary: {
      ...lastSum,
      offset: batches[0].summary?.offset ?? 0,
      total: items.length,
      unprocessed,
      verified,
      issues: preSup + fabricated + mismatch + claimMis + unverified + retracted,
      preprint_superseded: preSup,
      fabricated_doi: fabricated,
      mismatch,
      unverified,
      ...(retracted > 0 ? { retracted } : {}),
      ...(claimMis > 0 ? { claim_mismatch: claimMis } : {}),
      ...(doiComp > 0 ? { doi_completed: doiComp } : {}),
      ...(absEnriched > 0 ? { abstracts_enriched: absEnriched } : {}),
    },
  };
}

function summarizeChunkList(chunks) {
  return chunks.map(c => ({
    chunk_index: c.chunk_index,
    chunk_total: c.chunk_total,
    sentence_count: c.sentence_count,
    chars: c.text.length,
    char_start: c.char_start,
    char_end: c.char_end,
    preview: c.text.length > 160 ? `${c.text.slice(0, 157)}…` : c.text,
  }));
}

async function attachReportArtifact(result, fullReportPayload, { reportPath, workspaceRoots, onReport }) {
  const reportMd = fullReportPayload ? renderReviewMarkdownReport(fullReportPayload) : renderReviewMarkdownReport(result);
  if (typeof onReport === 'function' && reportMd) onReport(reportMd);
  if (!reportPath || !result?.ok) return result;
  const writeRes = await writeWorkspaceAuditArtifacts({
    reportPath,
    reportMarkdown: reportMd,
    correctedBibtex: fullReportPayload?.corrected_bibtex || result?.corrected_bibtex || '',
    workspaceRoots,
  });
  if (!writeRes.ok) {
    return {
      ...result,
      report_artifacts: { ok: false, error: writeRes.error },
    };
  }
  return {
    ...result,
    report_artifacts: {
      ok: true,
      report_path: writeRes.report_path,
      report_bytes: writeRes.report_bytes,
      ...(writeRes.bib_patch_path ? { bib_patch_path: writeRes.bib_patch_path, bib_patch_bytes: writeRes.bib_patch_bytes } : {}),
    },
  };
}

export async function executeReviewRequest({
  args = {},
  ownerId = 'default',
  callId = '',
  agent,
  sessionMessages = null,
  signal,
  lookupPaper = null,
  enrichAbstracts = null,
  workspaceRoots = [],
  injectedSearch = null,
  currentConfig,
  resolveCredential,
  loadFederatedSearch,
  paidProviders,
  getCachedCitation,
  hasSessionMatch,
  rememberCitationRecord,
  rememberSessionHits,
  lookupCitationPaper,
  finishSentenceReview,
  onReport = null,
}) {
  const hasFilePath = typeof args?.file_path === 'string' && Boolean(args.file_path.trim());
  let effectiveDraft = typeof args?.draft === 'string' ? args.draft : '';
  let sourceFile = null;
  let maxDraftChars = 24000;

  if (hasFilePath) {
    if (Array.isArray(sessionMessages) && !userReferencedPath(sessionMessages, args.file_path)) {
      return {
        ok: false,
        error: 'Refused file_path not referenced in user message. Ask the user which file to verify.',
      };
    }
    const readRes = await readWorkspaceDraftFile(args.file_path, { workspaceRoots });
    if (!readRes.ok) return { ok: false, error: readRes.error };
    effectiveDraft = readRes.content;
    sourceFile = readRes.relativePath;
    maxDraftChars = DEFAULT_MAX_WORKSPACE_CHARS;
  } else if (Array.isArray(sessionMessages) && !userSuppliedDraft(sessionMessages, effectiveDraft)) {
    return {
      ok: false,
      error: 'No matching user-supplied manuscript. Answer the research question directly with its limits and paper links. Do not retry this tool with your answer.',
    };
  }

  if (!effectiveDraft.trim()) {
    return { ok: false, error: 'Provide either draft text or an authorized workspace file_path.' };
  }

  const reportPath = typeof args?.report_path === 'string' && args.report_path.trim() ? args.report_path.trim() : '';

  if (args?.audit_mode === 'batch_citations') {
    if (signal?.aborted) {
      return { ok: false, status: 'cancelled', error: 'Citation audit cancelled before starting.' };
    }
    let openProviders = [];
    let livePlan = null;
    let mod = null;
    if (!lookupPaper && !injectedSearch && !signal?.aborted) {
      try {
        livePlan = await resolveRetrievalPlan(currentConfig(), resolveCredential);
        openProviders = (livePlan?.providers ?? []).filter(p => !paidProviders.includes(p));
        mod = openProviders.length ? await loadFederatedSearch() : null;
      } catch { /* fall back gracefully */ }
    }

    const prefetchSlice = async sliceOffset => {
      if (typeof mod?.batchLookupCitationsFromProviders !== 'function') return;
      try {
        const entries = parseManuscriptCitations(effectiveDraft, args.source_format ?? 'auto', { offset: sliceOffset });
        const toPrefetch = entries.filter(e => {
          if (!e || e.unresolvedCiteKey || e.unresolvedNoId) return false;
          if (e.doi && (!/^10\.\d{4,9}\/\S+$/i.test(e.doi) || /^10\.0\d{3}\//.test(e.doi))) return false;
          if (getCachedCitation(ownerId, e)?.hit) return false;
          if (hasSessionMatch(ownerId, e)) return false;
          return Boolean(e.doi || e.arxiv || e.pmid);
        });
        if (!toPrefetch.length) return;
        const batchRes = await mod.batchLookupCitationsFromProviders(toPrefetch, {
          allowedProviders: openProviders,
          openalexApiKey: livePlan?.searchOptions?.openalexApiKey,
          ncbiApiKey: livePlan?.searchOptions?.ncbiApiKey,
          contactEmail: livePlan?.contactEmail,
          signal,
        });
        const byIndex = Array.isArray(batchRes?.byIndex) ? batchRes.byIndex : [];
        for (let i = 0; i < toPrefetch.length; i++) {
          const rec = byIndex[i];
          if (rec?.hit || rec?.authoritativeMiss) {
            rememberCitationRecord(ownerId, toPrefetch[i], { hit: rec.hit ?? null, authoritativeMiss: Boolean(rec.authoritativeMiss) });
            if (rec.hit && rec.hit.citable !== false) rememberSessionHits(ownerId, [rec.hit]);
          }
        }
      } catch { /* Smoothly fall back to per-entry lookupCitationPaper. */ }
    };

    const effectiveEnrich = enrichAbstracts ?? (
      !lookupPaper && !injectedSearch && (openProviders.includes('ncbi_eutils') || openProviders.includes('europe_pmc'))
        ? (targets, opts) => enrichMissingCitationAbstracts(targets, {
            fetchPubmedByPmids: mod?.fetchPubmedAbstractsByPmids ?? null,
            allowNcbi: openProviders.includes('ncbi_eutils'),
            allowEuropePmc: openProviders.includes('europe_pmc'),
            ncbiApiKey: livePlan?.searchOptions?.ncbiApiKey,
            contactEmail: livePlan?.contactEmail,
            signal: opts?.signal ?? signal,
          })
        : null
    );

    const effectiveLookup = lookupPaper ?? ((entry, opts) => lookupCitationPaper(entry, { ownerId, callId, agent, signal: opts?.signal ?? signal }));
    const autoAll = args?.audit_all === true;
    const startOffset = Number.isInteger(args?.offset) && args.offset > 0 ? args.offset : 0;
    const maxBatches = autoAll ? MAX_AUTO_AUDIT_BATCHES : 1;
    const fullBatches = [];
    let currentOffset = startOffset;
    let lastCompact = null;

    for (let batchIdx = 0; batchIdx < maxBatches; batchIdx++) {
      if (signal?.aborted) break;
      await prefetchSlice(currentOffset);
      let capturedFull = null;
      const res = await auditManuscriptCitations({
        draft: effectiveDraft,
        sourceFormat: args.source_format ?? 'auto',
        offset: currentOffset,
        maxDraftChars,
        sourceFile,
        enrichAbstracts: effectiveEnrich,
        onFullAudit: full => { capturedFull = full; },
        signal,
        lookupPaper: effectiveLookup,
      });
      if (capturedFull) fullBatches.push(capturedFull);
      lastCompact = res;
      if (!res?.ok || !autoAll || !Number.isInteger(res.summary?.next_offset) || res.summary.truncated_entries <= 0) {
        break;
      }
      currentOffset = res.summary.next_offset;
    }

    const mergedFull = mergeFullBatchReports(fullBatches, sourceFile);
    let finalResult = lastCompact;
    if (autoAll && mergedFull && fullBatches.length > 1) {
      finalResult = finalizeBatchAuditSize(structuredClone(mergedFull), { formatBibtexEntry });
    }
    return attachReportArtifact(finalResult, mergedFull, { reportPath, workspaceRoots, onReport });
  }

  // Sentence mode: support long-file chunk planning and targeted chunk extraction.
  const chunks = splitDraftIntoChunks(effectiveDraft, { maxSentences: 8, maxChars: 4200 });
  const hasExplicitChunk = Number.isInteger(args?.chunk_index) && args.chunk_index >= 1;
  if (hasFilePath && !Array.isArray(args?.sentences) && !hasExplicitChunk) {
    const planResult = {
      ok: true,
      format: 'crosscheck.section_plan.v1',
      ...(sourceFile ? { source_file: sourceFile } : {}),
      section_id: (typeof args?.section_id === 'string' && args.section_id.trim()) || (sourceFile ? sourceFile.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 48) : 'section'),
      total_chunks: chunks.length,
      chunks: summarizeChunkList(chunks),
    };
    return attachReportArtifact(planResult, planResult, { reportPath, workspaceRoots, onReport });
  }

  let sentenceDraft = effectiveDraft;
  let chunkMeta = {};
  if (hasFilePath && hasExplicitChunk) {
    const target = chunks[args.chunk_index - 1];
    if (!target) {
      return { ok: false, error: `chunk_index ${args.chunk_index} is out of range (1..${chunks.length || 1}).` };
    }
    sentenceDraft = target.text;
    chunkMeta = {
      section_id: (typeof args?.section_id === 'string' && args.section_id.trim()) || (sourceFile ? sourceFile.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 48) : 'section'),
      chunk_index: target.chunk_index,
      chunk_total: target.chunk_total,
      ...(sourceFile ? { source_file: sourceFile } : {}),
    };
  } else if (sourceFile) {
    chunkMeta = { source_file: sourceFile };
  }

  const sentenceRes = finishSentenceReview(ownerId, { ...args, ...chunkMeta, draft: sentenceDraft });
  return attachReportArtifact(sentenceRes, sentenceRes, { reportPath, workspaceRoots, onReport });
}
