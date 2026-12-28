/**
 * @fileoverview bear_review 统一编排器：受控工作区文件读取、外部 `.bib` 自动联审、
 * 长稿件分块计划与分段原文读取、时间预算保护的多批续审汇总、缺失摘要补齐与报告落盘。
 */
import { loadLinkedWorkspaceBibs } from './bibtex-patcher.mjs';
import { resolveRetrievalPlan } from './config.mjs';
import { enrichMissingCitationAbstracts } from './citation-abstract-enrich.mjs';
import { userReferencedPath, userSuppliedDraft } from './draft-review.mjs';
import { discoverWorkspaceBblFallback, expandLatexWorkspaceManuscript } from './latex-project.mjs';
import {
  auditManuscriptCitations,
  formatBibtexEntry,
  parseManuscriptCitations,
} from './manuscript-audit.mjs';
import { finalizeBatchAuditSize, renderReviewMarkdownReport } from './markdown-report.mjs';
import { renderInteractiveHtmlReport } from './html-report.mjs';
import { annotateSentenceFileAnchors } from './sentence-align.mjs';
import {
  DEFAULT_MAX_WORKSPACE_CHARS,
  readWorkspaceDraftFile,
  splitDraftIntoChunks,
  writeWorkspaceAuditArtifacts,
} from './workspace-input.mjs';

const MAX_AUTO_AUDIT_BATCHES = 4;

function mergeFullBatchReports(batches, sourceFile, linkedBibFiles = [], expandedTexFiles = [], forcedPartial = false) {
  if (!batches.length) return null;
  if (batches.length === 1 && !forcedPartial) return batches[0];
  const items = batches.flatMap(b => b.items ?? []);
  const count = st => items.filter(i => i.status === st).length;
  const last = batches.at(-1);
  const lastSum = last.summary ?? {};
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
  const unchecked = { unresolved_key: 0, no_identifier: 0, transport_error: 0, not_found: 0 };
  for (const it of items) {
    if (it.unchecked_reason && Object.hasOwn(unchecked, it.unchecked_reason)) unchecked[it.unchecked_reason] += 1;
  }
  const firstCov = batches[0].summary?.claim_check_coverage;
  const mergedCov = firstCov ? {
    cited_sentences_total: firstCov.cited_sentences_total,
    sole_citation_sentences_checked: firstCov.sole_citation_sentences_checked,
    skipped_multi_citation_sentences: firstCov.skipped_multi_citation_sentences,
    entries_checked_against_abstract: batches.reduce((s, b) => s + (b.summary?.claim_check_coverage?.entries_checked_against_abstract ?? 0), 0),
    entries_skipped_no_abstract: batches.reduce((s, b) => s + (b.summary?.claim_check_coverage?.entries_skipped_no_abstract ?? 0), 0),
    entries_without_intext_context: batches.reduce((s, b) => s + (b.summary?.claim_check_coverage?.entries_without_intext_context ?? 0), 0),
  } : null;
  const anyPartial = forcedPartial || batches.some(b => b.status === 'partial');
  return {
    ...last,
    status: anyPartial ? 'partial' : last.status,
    ...(sourceFile ? { source_file: sourceFile } : {}),
    ...(expandedTexFiles.length ? { expanded_tex_files: expandedTexFiles } : {}),
    ...(linkedBibFiles.length ? { linked_bib_files: linkedBibFiles } : {}),
    items,
    corrected_bibtex: batches.map(b => b.corrected_bibtex).filter(Boolean).join('\n\n'),
    completed_references: batches.map(b => b.completed_references).filter(Boolean).join('\n'),
    summary: {
      ...lastSum,
      offset: batches[0].summary?.offset ?? 0,
      total: items.length,
      unprocessed,
      verified,
      issues: preSup + fabricated + mismatch + claimMis + retracted,
      preprint_superseded: preSup,
      fabricated_doi: fabricated,
      mismatch,
      unverified,
      ...(unverified > 0 ? { unchecked } : {}),
      ...(retracted > 0 ? { retracted } : {}),
      ...(claimMis > 0 ? { claim_mismatch: claimMis } : {}),
      ...(doiComp > 0 ? { doi_completed: doiComp } : {}),
      ...(absEnriched > 0 ? { abstracts_enriched: absEnriched } : {}),
      ...(mergedCov ? { claim_check_coverage: mergedCov } : {}),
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

async function attachReportArtifact(result, fullReportPayload, {
  reportPath,
  workspaceRoots,
  forbiddenRealPaths = [],
  onReport,
  attachGates,
  skipDiskWrite = false,
}) {
  const gatedResult = typeof attachGates === 'function' && result?.ok ? attachGates(result) : result;
  const gatedFull = typeof attachGates === 'function' && fullReportPayload?.ok
    ? (fullReportPayload === result ? gatedResult : attachGates(fullReportPayload))
    : fullReportPayload;
  const payloadForReport = gatedFull ?? gatedResult;
  const reportMd = renderReviewMarkdownReport(payloadForReport);
  if (typeof onReport === 'function' && reportMd) onReport(reportMd);
  if (!reportPath || !gatedResult?.ok) return gatedResult;
  if (skipDiskWrite) {
    return {
      ...gatedResult,
      report_artifacts: {
        ok: false,
        skipped: true,
        reason: 'section_plan_or_chunk_preview_not_written',
      },
    };
  }
  const lowerPath = reportPath.toLowerCase();
  const isHtmlReport = lowerPath.endsWith('.html') || lowerPath.endsWith('.htm');
  const reportHtml = isHtmlReport ? renderInteractiveHtmlReport(payloadForReport) : null;
  const writeRes = await writeWorkspaceAuditArtifacts({
    reportPath,
    reportMarkdown: reportMd,
    reportHtml,
    correctedBibtex: payloadForReport?.corrected_bibtex || gatedResult?.corrected_bibtex || '',
    workspaceRoots,
    forbiddenRealPaths,
  });
  if (!writeRes.ok) {
    return {
      ...gatedResult,
      report_artifacts: { ok: false, error: writeRes.error },
    };
  }
  return {
    ...gatedResult,
    report_artifacts: {
      ok: true,
      report_path: writeRes.report_path,
      report_format: writeRes.report_format,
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
  attachGates = null,
  maxResultBytes = 7400,
  toolBudgetMs = 0,
  onProgress = null,
  onReport = null,
}) {
  const startedAt = Date.now();
  const hasFilePath = typeof args?.file_path === 'string' && Boolean(args.file_path.trim());
  const hasBibPath = typeof args?.bib_path === 'string' && Boolean(args.bib_path.trim());
  let effectiveDraft = typeof args?.draft === 'string' ? args.draft : '';
  let sourceFile = null;
  let maxDraftChars = 24000;
  const forbiddenRealPaths = [];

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
    forbiddenRealPaths.push(readRes.realPath);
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

    const safeReadWorkspaceChild = async (p, opts) => {
      const r = await readWorkspaceDraftFile(p, opts);
      if (r.ok && !forbiddenRealPaths.includes(r.realPath)) forbiddenRealPaths.push(r.realPath);
      return r;
    };

    // Controlled multi-file LaTeX (\input / \include / \subfile) & .bbl expansion inside workspaceRoots
    let expandedTexFiles = [];
    let linkedBibFiles = [];
    const isBibInput = sourceFile?.toLowerCase().endsWith('.bib') || args?.source_format === 'bibtex';
    if (!isBibInput && hasFilePath && workspaceRoots.length) {
      const expanded = await expandLatexWorkspaceManuscript({
        rootContent: effectiveDraft,
        rootRelativePath: sourceFile || '',
        rootRealPath: forbiddenRealPaths[0] || '',
        workspaceRoots,
        readDraftFile: safeReadWorkspaceChild,
        maxChars: maxDraftChars,
      });
      effectiveDraft = expanded.content;
      expandedTexFiles = expanded.expandedTexFiles;
      for (const bbl of expanded.expandedBblFiles) {
        if (!linkedBibFiles.includes(bbl)) linkedBibFiles.push(bbl);
      }
    }

    // Auto-discover external \bibliography{...} / \addbibresource{...} / YAML bibliography or explicit bib_path!
    let externalBibText = '';
    if (!isBibInput && (hasFilePath || hasBibPath) && workspaceRoots.length) {
      if (hasBibPath && Array.isArray(sessionMessages) && !userReferencedPath(sessionMessages, args.bib_path)) {
        return { ok: false, error: 'Refused bib_path not referenced in user message.' };
      }
      const linked = await loadLinkedWorkspaceBibs({
        manuscriptText: effectiveDraft,
        sourceRelativePath: sourceFile || '',
        explicitBibPath: hasBibPath ? args.bib_path : '',
        workspaceRoots,
        readDraftFile: safeReadWorkspaceChild,
      });
      if (!linked.ok) return { ok: false, error: linked.error };
      externalBibText = linked.combinedBibText;
      for (const bf of linked.bibFiles) {
        if (!linkedBibFiles.includes(bf)) linkedBibFiles.push(bf);
      }
      if (!externalBibText && hasFilePath) {
        const bblFallback = await discoverWorkspaceBblFallback({
          manuscriptText: effectiveDraft,
          sourceRelativePath: sourceFile || '',
          workspaceRoots,
          readDraftFile: safeReadWorkspaceChild,
          maxChars: maxDraftChars,
        });
        effectiveDraft = bblFallback.appendedContent;
        for (const bf of bblFallback.bblFiles) {
          if (!linkedBibFiles.includes(bf)) linkedBibFiles.push(bf);
        }
      }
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
        const entries = parseManuscriptCitations(effectiveDraft, args.source_format ?? 'auto', {
          offset: sliceOffset, externalBibText,
        });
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
    const sharedUsedBibKeys = new Set();
    let currentOffset = startOffset;
    let lastCompact = null;
    let budgetStoppedEarly = false;

    for (let batchIdx = 0; batchIdx < maxBatches; batchIdx++) {
      if (signal?.aborted) break;
      const elapsed = Date.now() - startedAt;
      if (batchIdx > 0 && toolBudgetMs > 0 && elapsed > toolBudgetMs - 5500) {
        budgetStoppedEarly = true;
        break;
      }
      const sliceBudgetMs = toolBudgetMs > 0
        ? Math.max(1200, toolBudgetMs - elapsed - 800)
        : 45000;
      await prefetchSlice(currentOffset);
      let capturedFull = null;
      const res = await auditManuscriptCitations({
        draft: effectiveDraft,
        sourceFormat: args.source_format ?? 'auto',
        offset: currentOffset,
        maxDraftChars,
        sourceFile,
        externalBibText,
        linkedBibFiles,
        expandedTexFiles,
        usedBibKeys: sharedUsedBibKeys,
        maxResultBytes,
        timeoutMs: sliceBudgetMs,
        onFullAudit: full => { capturedFull = full; },
        signal,
        lookupPaper: effectiveLookup,
      });
      if (capturedFull) fullBatches.push(capturedFull);
      lastCompact = res;
      const doneSoFar = fullBatches.reduce((sum, b) => sum + (b.items?.length ?? 0), 0);
      const totalDet = res?.summary?.detected_total ?? doneSoFar;
      onProgress?.({
        progress: doneSoFar,
        total: totalDet,
        message: `Audited ${doneSoFar}/${totalDet} citations`,
      });
      if (!res?.ok || res.status === 'partial' || !autoAll || !Number.isInteger(res.summary?.next_offset)) {
        break;
      }
      currentOffset = res.summary.next_offset;
    }

    const mergedFull = mergeFullBatchReports(fullBatches, sourceFile, linkedBibFiles, expandedTexFiles, budgetStoppedEarly);
    let finalResult = lastCompact;
    if (mergedFull && (fullBatches.length > 1 || budgetStoppedEarly)) {
      finalResult = finalizeBatchAuditSize(structuredClone(mergedFull), { formatBibtexEntry, maxBytes: maxResultBytes });
    }
    return attachReportArtifact(finalResult, mergedFull, { reportPath, workspaceRoots, forbiddenRealPaths, onReport, attachGates });
  }

  // Sentence mode: support long-file chunk planning, raw chunk inspection, and targeted chunk verification.
  const chunks = splitDraftIntoChunks(effectiveDraft, { maxSentences: 8, maxChars: 4200 });
  const hasExplicitChunk = Number.isInteger(args?.chunk_index) && args.chunk_index >= 1;
  const resolvedSectionId = (typeof args?.section_id === 'string' && args.section_id.trim())
    || (sourceFile ? sourceFile.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 48) : 'section');

  if (hasFilePath && !Array.isArray(args?.sentences) && !hasExplicitChunk) {
    const planResult = {
      ok: true,
      format: 'crosscheck.section_plan.v1',
      ...(sourceFile ? { source_file: sourceFile } : {}),
      section_id: resolvedSectionId,
      total_chunks: chunks.length,
      chunks: summarizeChunkList(chunks),
    };
    return attachReportArtifact(planResult, planResult, { reportPath, workspaceRoots, forbiddenRealPaths, onReport, attachGates, skipDiskWrite: true });
  }

  if (hasFilePath && hasExplicitChunk && !Array.isArray(args?.sentences)) {
    const target = chunks[args.chunk_index - 1];
    if (!target) {
      return { ok: false, error: `chunk_index ${args.chunk_index} is out of range (1..${chunks.length || 1}).` };
    }
    const chunkView = {
      ok: true,
      format: 'crosscheck.section_chunk.v1',
      ...(sourceFile ? { source_file: sourceFile } : {}),
      section_id: resolvedSectionId,
      chunk_index: target.chunk_index,
      chunk_total: target.chunk_total,
      char_start: target.char_start,
      char_end: target.char_end,
      sentence_count: target.sentence_count,
      draft: target.text,
    };
    return attachReportArtifact(chunkView, chunkView, { reportPath, workspaceRoots, forbiddenRealPaths, onReport, attachGates, skipDiskWrite: true });
  }

  let sentenceDraft = effectiveDraft;
  let chunkMeta = {};
  let chunkCharOffset = 0;
  if (hasFilePath && hasExplicitChunk) {
    const target = chunks[args.chunk_index - 1];
    if (!target) {
      return { ok: false, error: `chunk_index ${args.chunk_index} is out of range (1..${chunks.length || 1}).` };
    }
    sentenceDraft = target.text;
    chunkCharOffset = target.char_start ?? 0;
    chunkMeta = {
      section_id: resolvedSectionId,
      chunk_index: target.chunk_index,
      chunk_total: target.chunk_total,
      ...(sourceFile ? { source_file: sourceFile } : {}),
    };
  } else if (sourceFile) {
    chunkMeta = { source_file: sourceFile };
  }

  let sentenceRes = finishSentenceReview(ownerId, { ...args, ...chunkMeta, draft: sentenceDraft });
  if (hasFilePath && sentenceRes?.ok) {
    sentenceRes = annotateSentenceFileAnchors(sentenceRes, {
      fullFileText: effectiveDraft,
      chunkCharOffset,
      sourceFile,
    });
  }
  return attachReportArtifact(sentenceRes, sentenceRes, { reportPath, workspaceRoots, forbiddenRealPaths, onReport, attachGates });
}
