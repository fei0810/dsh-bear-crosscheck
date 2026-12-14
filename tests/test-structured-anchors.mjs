import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compactAbstract, extractStudySignals, presentHit, presentRead, QA_GUIDANCE, summarizeSearch } from '../plugin/qa-presentation.mjs';
import { projectPmcSections } from '../plugin/pmc-sections.mjs';
import { findWordingEvidence } from '../plugin/passage-link.mjs';
import { selectReadSource } from '../plugin/read-selector.mjs';
import { runRead } from '../plugin/read.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { createReviewLedger } from '../plugin/draft-review.mjs';
import { createPaidRuntime } from '../src/search/paid-budget.mjs';

test('[锚点] extractStudySignals 正确识别 meta_analysis / replication 与不熟悉亚组提示', () => {
  const gronau = extractStudySignals({
    title: 'A Bayesian model-averaged meta-analysis of the power pose effect with informed and default priors',
    claim_scope: 'abstract',
    summary: 'Across six pre-registered studies, Bayesian model-averaged meta-analysis found strong evidence overall, whereas when restricted to participants unfamiliar with the effect the BF dropped to moderate (BF = 4.9).',
  });
  assert.equal(gronau.study_type, 'meta_analysis');
  assert.equal(gronau.evidence_tier, 'abstract_only');
  assert.ok(gronau.scope_cues.some(c => /unfamiliar|restricted to/i.test(c)), 'must extract subgroup cue');

  const ranehill = extractStudySignals({
    title: 'Assessing the Robustness of Power Posing: No Effect on Hormones and Risk Tolerance in a Large Sample of Men and Women',
    claim_scope: 'fulltext',
    summary: 'In a pre-registered replication (N = 200) with blinded experimenters, expansive posture showed no significant effect on testosterone or cortisol, though felt power increased.',
  });
  assert.equal(ranehill.study_type, 'replication');
  assert.equal(ranehill.evidence_tier, 'fulltext');
  assert.ok(ranehill.scope_cues.some(c => /N = 200|pre-registered replication|blinded/i.test(c)));
});

test('[预算] summarizeSearch 附带 study_signals 后仍严格 <= 7400 字节', () => {
  const hits = Array.from({ length: 18 }, (_, i) => ({
    hit_id: `hit_${i + 1}`,
    title: `Replication study ${i + 1} on expansive posture`,
    authors: ['Tester'],
    year: 2020 + (i % 5),
    venue: 'Journal of Testing',
    identifiers: { doi: `10.1000/test.${i + 1}` },
    canonical_url: `https://doi.org/10.1000/test.${i + 1}`,
    citable: true,
    claim_scope: 'abstract',
    discovered_by: ['openalex'],
    summary: 'In a sample of N = 200 participants, restricted to unfamiliar subjects, the effect was small. '.repeat(12),
  }));
  const summary = summarizeSearch({
    status: 'completed',
    scope: 'external',
    total_hits: hits.length,
    citable_hits: hits.length,
    transport_status: 'completed',
    effective_mode: 'auto',
    retrieval_assessment: { status: 'sufficient', sufficiency: { missing: [] } },
    providers_queried: ['openalex'],
    evidence_set: { id: 'es-0000000000000000', sha256: '0'.repeat(64), count: hits.length },
    diagnostics: [{ provider: 'openalex', status: 'completed' }],
    degradations: [],
    results: hits,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 7400);
  assert.ok(summary.results.length >= 1);
  assert.equal(summary.results[0].study_signals.study_type, 'replication');
  assert.equal(summary.results[0].study_signals.evidence_tier, 'abstract_only');
});

test('[核验双模] bear_review 在 DSH 拦截非用户稿句，在 MCP 模式允许 read -> review 闭环', async () => {
  const gronauUrl = 'https://doi.org/10.1080/23743603.2017.1326760';
  const quoteText = 'In the Bayesian model-averaged meta-analysis, the evidence was strong across all participants (BF = 33.0), but moderate when restricted to participants unfamiliar with the effect (BF = 4.9).';
  const runtime = createCrossCheckRuntime({
    externalReader: {
      readOpenAccess: async () => ({
        ok: true,
        status: 'ready',
        source: { title: 'Gronau 2017', doi: '10.1080/23743603.2017.1326760', url: gronauUrl, document_url: gronauUrl, extraction: 'html', read_scope: 'full_text' },
        passages: [{ text: quoteText, start: 0, end: quoteText.length, section: 'Results' }],
        anchors: [],
        candidates: [],
        next: null,
        cache: { hit: false },
        degradations: [],
        evidence_cards: [{
          open_url: gronauUrl,
          title: 'Gronau 2017',
          section: 'Results',
          read_scope: 'fulltext',
          char_start: 0,
          char_end: quoteText.length,
          quote: quoteText,
          context: { before: '', after: '' },
        }],
      }),
      dispose() {},
    },
  });

  const readOut = await runtime.read({ doi: '10.1080/23743603.2017.1326760', query: 'Bayesian meta-analysis' }, { ownerId: 'mcp-default' });
  const presented = presentRead(readOut);
  const cardId = readOut.evidence_cards[0].evidence_id;
  assert.ok(cardId);
  assert.equal(presented.evidence_cards[0].study_signals.evidence_tier, 'fulltext');

  const draft = 'Gronau 等人的元分析显示扩张姿势对力量感的贝叶斯因子约为 4.9。';

  // DSH mode without user-supplied draft must reject
  const dshBlocked = runtime.review({
    draft,
    done: true,
    sentences: [{ text: draft, excerpts: [cardId] }],
  }, {
    ownerId: 'mcp-default',
    sessionMessages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '扩张姿势有效吗？' }] }],
  });
  assert.equal(dshBlocked.ok, false);

  // MCP mode (sessionMessages: null) completes the review card cleanly
  const revised = 'Gronau 等人的元分析在全样本中给出强证据（BF = 33.0），而在仅限不熟悉该效应的被试亚组中为中等证据（BF = 4.9）。';
  const mcpOk = runtime.review({
    draft,
    done: true,
    sentences: [{ text: revised, excerpts: [cardId] }],
  }, {
    ownerId: 'mcp-default',
    sessionMessages: null,
  });
  assert.equal(mcpOk.ok, true);
  assert.equal(mcpOk.items[0].decision, 'revise');
  assert.equal(mcpOk.items[0].evidence[0].url, `${gronauUrl}#Results`);
  assert.ok(presentHit({ title: 'T', canonical_url: gronauUrl, summary: 'S'.repeat(100) }).study_signals);
});

test('[3.4.1 回归] 首轮跨边界 4 摘录直接绑定、未绑定报错可自愈、excerpt 归入全文及摘要保留尾段结论', async () => {
  // 1) extractStudySignals: read_scope='excerpt' -> fulltext; protocols.io -> protocol
  assert.equal(extractStudySignals({ title: 'Total Protein', read_scope: 'excerpt', quote: 'x'.repeat(20) }).evidence_tier, 'fulltext');
  assert.equal(extractStudySignals({ title: 'Protocols for Determining the Linear Range v1', doi: '10.17504/protocols.io.g78bzrw', summary: 'Step-by-step protocol.' }).study_type, 'protocol');

  // 2) compactAbstract preserves opening setup AND trailing quantitative conclusions
  const structuredAbs = `${'Western blot is routinely used to quantify protein differences across rat brain regions including hippocampus, cortex, and striatum after ovariectomy or VCD treatment. '.repeat(7)}Results showed GAPDH linearity was restricted to 5–15 μg whereas REVERT total protein stain remained linear from 0.5–40 μg and detected hippocampal α-tubulin differences missed by GAPDH.`;
  const compacted = compactAbstract(structuredAbs, 860);
  assert.equal(compacted.truncated, true);
  assert.ok(compacted.text.length <= 860);
  assert.ok(compacted.text.startsWith('Western blot is routinely used'));
  assert.ok(compacted.text.includes('5–15 μg') && compacted.text.includes('0.5–40 μg'));

  // 3) projectPmcSections extracts readable heading while preserving #s2e anchor
  const html = '<article><section id="s2e"><h3>Linear range of controls</h3><p>The working range of β-actin where linearity was maintained was between 1 and 30 µg of protein loaded. Saturation of the β-tubulin signal occurred at 8–10 µg of protein load.</p></section></article>';
  const projected = projectPmcSections(html);
  assert.equal(projected.sections[0].id, 's2e');
  assert.equal(projected.sections[0].title, 'Linear range of controls');
  const pmcRead = await runRead({
    args: { doi: '10.1371/journal.pone.0072457', query: 'working range β-actin linear saturation' },
    external: {
      readOpenAccess: async () => ({
        ok: true,
        status: 'ready',
        source: { title: 'Eaton 2013', doi: '10.1371/journal.pone.0072457', document_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3758299/', extraction: 'html', read_scope: 'full_text' },
        artifact: { sections: projected.sections, parser: { name: 'pmc-html' } },
        passages: [{ text: 'The working range of β-actin where linearity was maintained was between 1 and 30 µg of protein loaded.', start: 25, end: 126, section: 'Linear range of controls', html_anchor: 's2e', context_before: 'Linear range of controls\n\n', context_after: ' Saturation of the β-tubulin signal occurred at 8–10 µg of protein load.' }],
        anchors: [],
        candidates: [],
        next: null,
        cache: { hit: false },
        degradations: [],
      }),
    },
  });
  assert.equal(pmcRead.evidence_cards[0].section, 'Linear range of controls');
  assert.equal(pmcRead.evidence_cards[0].open_url, 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3758299/#s2e');

  // 4) Exact Turn-1 Eaton 4-excerpt bear_review reproducer (excerpt 1 spans context.before + card.quote) + unbound error
  const eatonBase = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC3758299/';
  const q1Full = 'The working range of β-actin where linearity was maintained was between 1 and 30 µg of protein loaded (figure 4a & b).';
  const q2 = 'Saturation of the β-tubulin signal occurred at 8–10 µg of protein load.';
  const q3 = 'linear in its detection across a broader range of protein loading than either actin or tubulin (1 to 40 ug; Figure 4G & H). The coefficient of variations for both Bicinchoninic Acid solution (BCA) assay and total protein analysis were 0.979 and 0.996 respectively.';
  const q4 = 'Figure 4. Linear range and sensitivity of total protein stain is greater than the conventional loading controls β-actin or β-tubulin.';
  const runtime = createCrossCheckRuntime({
    externalReader: {
      readOpenAccess: async () => ({
        ok: true,
        status: 'ready',
        source: { title: 'Eaton 2013', doi: '10.1371/journal.pone.0072457', url: eatonBase, document_url: eatonBase, extraction: 'html', read_scope: 'full_text' },
        passages: [
          { text: '30 µg of protein loaded (figure 4a & b).', start: 78, end: 118, section: 's2e', context_before: 'ein, produced from mouse whole brain tissue homogenate. The working range of β-actin where linearity was maintained was between 1 and ', context_after: ' Note that tubulin saturates.' },
          { text: q2, start: 200, end: 200 + q2.length, section: 's2e' },
          { text: q3, start: 400, end: 400 + q3.length, section: 's2f' },
          { text: q4, start: 800, end: 800 + q4.length, section: 's2e' },
        ],
        anchors: [],
        candidates: [],
        next: null,
        cache: { hit: false },
        degradations: [],
        evidence_cards: [
          { open_url: `${eatonBase}#s2e`, title: 'Eaton 2013', section: 's2e', read_scope: 'full_text', char_start: 78, char_end: 118, quote: '30 µg of protein loaded (figure 4a & b).', context: { before: 'ein, produced from mouse whole brain tissue homogenate. The working range of β-actin where linearity was maintained was between 1 and ', after: ' Note that tubulin saturates.' } },
          { open_url: `${eatonBase}#s2e`, title: 'Eaton 2013', section: 's2e', read_scope: 'full_text', char_start: 200, char_end: 200 + q2.length, quote: q2, context: { before: '', after: '' } },
          { open_url: `${eatonBase}#s2f`, title: 'Eaton 2013', section: 's2f', read_scope: 'full_text', char_start: 400, char_end: 400 + q3.length, quote: q3, context: { before: '', after: '' } },
          { open_url: `${eatonBase}#s2e`, title: 'Eaton 2013', section: 's2e', read_scope: 'full_text', char_start: 800, char_end: 800 + q4.length, quote: q4, context: { before: '', after: '' } },
        ],
      }),
      dispose() {},
    },
  });
  await runtime.read({ doi: '10.1371/journal.pone.0072457', query: 'GAPDH linear range' }, { ownerId: 'eaton-repro' });
  const draft = '在 Eaton 等人（2013）的实验中，GAPDH 信号保持严格线性。';
  const revised = 'Eaton 等人（2013）发现 β-actin 在 1–30 μg 内线性，β-tubulin 在 8–10 μg 饱和，总蛋白染色在 1–40 μg 线性（R² = 0.996）。';
  const bound4 = runtime.review({
    draft,
    done: true,
    sentences: [{ original: draft, text: revised, excerpts: [q1Full, q2, q3, q4] }],
  }, { ownerId: 'eaton-repro', sessionMessages: null });
  assert.equal(bound4.ok, true);
  assert.equal(bound4.items[0].decision, 'revise');
  assert.equal(bound4.items[0].evidence.length, 4);
  assert.equal(bound4.items[0].revision, revised);

  const missingExcerpt = runtime.review({
    draft,
    done: true,
    sentences: [{ original: draft, text: revised, excerpts: ['This exact excerpt was never returned by bear_read.'] }],
  }, { ownerId: 'eaton-repro', sessionMessages: null });
  assert.equal(missingExcerpt.ok, false);
  assert.match(missingExcerpt.error, /Excerpt not found verbatim/);

  // 5) 105-char Eaton section heading must not chop off trailing "Experiments" at 96 chars; DOI + PMC URL co-selection succeeds
  const longHeading = 'Limitations in Standard Loading Controls: β-actin and β-tubulin Working Range and Sensitivity Experiments';
  const longSec = projectPmcSections(`<article><section id="s2e"><h3>${longHeading}</h3><p>Total protein linear range.</p></section></article>`);
  assert.equal(longSec.sections[0].title, longHeading);

  const coSelected = selectReadSource({
    doi: '10.1016/j.ab.2022.114840',
    url: 'https://europepmc.org/articles/PMC10214384',
    query: 'stain-free GAPDH variability',
  });
  assert.equal(coSelected.mode, 'external');
  assert.equal(coSelected.selector.url, 'https://europepmc.org/articles/PMC10214384');
  assert.equal(coSelected.selector.check_doi, '10.1016/j.ab.2022.114840');
});

test('[3.4.5 样本量完整子句与 PTC read 卡片] scope_cues 保留全组人数不截断且 runtime.read 附带 scope_cues', async () => {
  const fullClause = 'Samples representing each of the treatment groups were loaded onto the same gel (total n=12; OVX (n=4), VCD-treated (n=4), diestrus (n=2), proestrus (n=2); each at 12 μg/lane).';
  const signals = extractStudySignals({
    title: 'REVERT total protein stain study',
    claim_scope: 'fulltext',
    summary: fullClause,
  });
  assert.equal(signals.scope_cues.length, 1);
  assert.ok(signals.scope_cues[0].includes('OVX (n=4), VCD-treated (n=4), diestrus (n=2), proestrus (n=2)'), 'must preserve all four group counts in one unclipped cue');

  const runtime = createCrossCheckRuntime({
    externalReader: {
      readOpenAccess: async () => ({
        ok: true,
        status: 'ready',
        source: { title: 'Kirshner 2018', doi: '10.1016/j.mce.2018.01.015', url: 'https://doi.org/10.1016/j.mce.2018.01.015', read_scope: 'full_text' },
        passages: [{ text: fullClause, start: 0, end: fullClause.length, section: '2.10' }],
        anchors: [],
        candidates: [],
        next: null,
        cache: { hit: false },
        degradations: [],
        evidence_cards: [{
          open_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC6045444/#S12',
          title: 'Kirshner 2018',
          section: '2.10',
          read_scope: 'full_text',
          char_start: 0,
          char_end: fullClause.length,
          quote: fullClause,
          context: { before: '', after: '' },
        }],
      }),
      dispose() {},
    },
  });
  const readOut = await runtime.read({ doi: '10.1016/j.mce.2018.01.015', query: 'coefficient of variation' }, { ownerId: 'ptc-cues' });
  assert.ok(readOut.evidence_cards[0].scope_cues[0].includes('diestrus (n=2), proestrus (n=2)'));
  assert.equal(readOut.evidence_cards[0].study_signals.evidence_tier, 'fulltext');
  assert.ok(QA_GUIDANCE.includes('.slice(0, 4)'));
  assert.ok(QA_GUIDANCE.includes('narrow tables'));
});

test('[3.4.6 全文样本量救援与分析绑定] 自动去重多余摘要并按查询分析救援样本分组卡片及缺失提示', async () => {
  const sections = [
    { id: 'abstract1', title: 'Abstract', body: 'REVERT total protein normalization outperformed housekeeping proteins in brain blot variability across gonadal hormone states.' },
    { id: 'S2_2', title: '2.2 Serum Estradiol Assay (Table 1)', body: 'Serum estradiol concentrations were measured across four hormone cohorts in peripheral blood (serum assay n=24 overall across ELISA plates).' },
    { id: 'S2_10', title: '2.10 Blot Variability Analysis', body: 'Samples representing each of the treatment groups were loaded onto the same blot for densitometry variability analysis (total n=12; GroupA (n=4), GroupB (n=4), GroupC (n=2), GroupD (n=2); each loaded equally).' },
    { id: 'S3', title: '3. Results', body: 'REVERT total protein stain showed lower coefficient of variation and wider linear range than housekeeping proteins in brain homogenates.' },
    { id: 'S4', title: '4. Discussion', body: 'These findings demonstrate that REVERT total protein normalization eliminates gonadal hormone bias in brain blot variability comparisons.' },
    { id: 'S4_1', title: '4.1 Housekeeping protein bias', body: 'Housekeeping proteins varied significantly across gonadal hormone states in hippocampal and cortical homogenates.' },
  ];
  let cursor = 0;
  const pages = [];
  const parts = [];
  for (const sec of sections) {
    const chunk = `${sec.title}\n\n${sec.body}`;
    const start = cursor;
    parts.push(chunk);
    cursor += chunk.length + 2;
    pages.push({ id: sec.id, title: sec.title, start, end: start + chunk.length });
  }
  const fullText = parts.join('\n\n');
  const rescued = findWordingEvidence(fullText, {
    query: 'REVERT housekeeping protein gonadal hormone blot variability',
    qualifier_query: 'brain region hormone normalization',
    max_chars: 6000,
    context_chars: 120,
  }, pages);
  const absCards = rescued.filter(p => p.html_anchor === 'abstract1');
  assert.ok(absCards.length <= 1, 'abstract must be capped to at most 1 card when body sections exist');
  const designIdx = rescued.findIndex(p => p.search_roles?.includes('design_context'));
  assert.ok(designIdx >= 0 && designIdx < 4, 'analysis-matched design_context card must be rescued into the first 4 cards');
  assert.ok(rescued[designIdx].text.includes('GroupA (n=4), GroupB (n=4), GroupC (n=2), GroupD (n=2)'));
  assert.equal(rescued[designIdx].text.includes('serum assay n=24'), false, 'must bind per-assay sample count rather than unrelated serum assay');

  const rtWithDesign = createCrossCheckRuntime({
    externalReader: {
      readOpenAccess: async () => ({
        ok: true,
        status: 'ready',
        source: { title: 'Test Study', doi: '10.1000/design.1', url: 'https://doi.org/10.1000/design.1', extraction: 'html', read_scope: 'full_text' },
        artifact: { parser: 'pmc_html', full_text: fullText, sections: pages },
        passages: rescued,
        anchors: [],
        candidates: [],
        next: null,
        cache: { hit: false },
        degradations: [],
        evidence_cards: [],
      }),
      dispose() {},
    },
  });
  const outHasCounts = await rtWithDesign.read({ doi: '10.1000/design.1', query: 'blot variability' }, { ownerId: 'design-ok' });
  assert.equal(outHasCounts.design_coverage.has_sample_counts, true);
  assert.ok(outHasCounts.evidence_cards.some(c => c.search_roles?.includes('design_context')));

  const noCountsText = 'Discussion only without any numeric group counts in this excerpt.';
  const rtMissingCounts = createCrossCheckRuntime({
    externalReader: {
      readOpenAccess: async () => ({
        ok: true,
        status: 'ready',
        source: { title: 'No Counts Excerpt', doi: '10.1000/design.2', url: 'https://doi.org/10.1000/design.2', extraction: 'html', read_scope: 'full_text' },
        passages: [{ text: noCountsText, start: 0, end: noCountsText.length, section: 'Discussion' }],
        anchors: [],
        candidates: [],
        next: null,
        cache: { hit: false },
        degradations: [],
        evidence_cards: [],
      }),
      dispose() {},
    },
  });
  const outNoCounts = await rtMissingCounts.read({ doi: '10.1000/design.2', query: 'counts' }, { ownerId: 'design-miss' });
  assert.equal(outNoCounts.design_coverage.has_sample_counts, false);
  assert.match(outNoCounts.design_coverage.targeted_followup_hint, /targeted bear_read on this same DOI/i);
});

test('[3.4.7 跨分析样本量隔离与首读救援] qualifier 命中 Table 1 样本数时不阻断 Table 2 救援，且无主分析样本数时保持 has_sample_counts=false', async () => {
  const buildPaper = includeTable2 => {
    const sections = [
      { id: 'abstract1', title: 'Abstract', body: 'REVERT total protein stain was compared with housekeeping proteins GAPDH and beta-actin across gonadal hormone brain regions.' },
      { id: 'S2_1', title: '2.1 Animals and hormone treatments', body: 'Female rats received ovariectomized surgery or VCD with estradiol replacement and brain region dissections across cycles.' },
      { id: 'S3_4', title: '3.4 Housekeeping protein bias', body: 'REVERT housekeeping protein GAPDH beta-actin variability gonadal hormone differences were quantified across treatment conditions in brain tissue.' },
      { id: 'S4_1', title: '4.1 Evidence that HKPs are affected by gonadal hormone status', body: 'REVERT housekeeping protein GAPDH beta-actin variability gonadal hormone was evaluated across brain regions in ovariectomized estradiol treated rats.' },
      { id: 'S4', title: '4. Discussion', body: 'REVERT housekeeping protein GAPDH beta-actin variability gonadal hormone comparison confirmed lower variation for total protein normalization.' },
      { id: 'T1', title: 'Table 1. Summary of serum hormone levels in cycling, ovariectomized and VCD-treated rats.', body: 'Serum estradiol and testosterone in ovariectomized and estradiol brain region cohorts: Proestrus n=8, Diestrus n=7, OVX-1 n=7, OVX-6 n=7, VCD-1 n=8, VCD-6 n=8.' },
      ...(includeTable2 ? [{
        id: 'T2',
        title: 'Table 2. Summary of calculated %CV for quantification of TP and individual HKPs.',
        body: 'Brain Region FCX STR HPC Gel 1 Gel 2 TP GAPDH β-actin α-tubulin. For each target, %CV was calculated from 12 samples/gel representing OVX (n=4), VCD (n=4), diestrus (n=2) and proestrus (n=2).',
      }] : []),
    ];
    let cursor = 0;
    const pages = [];
    const parts = [];
    for (const sec of sections) {
      const chunk = `${sec.title}\n\n${sec.body}`;
      const start = cursor;
      parts.push(chunk);
      cursor += chunk.length + 2;
      pages.push({ id: sec.id, title: sec.title, start, end: start + chunk.length });
    }
    return { fullText: parts.join('\n\n'), pages };
  };

  const queryArgs = {
    query: 'REVERT housekeeping protein GAPDH beta-actin variability gonadal hormone',
    qualifier_query: 'ovariectomized estradiol brain region',
    max_chars: 6000,
    context_chars: 120,
  };

  // Case A: Table 1 (serum n=8,7) is selected by qualifier_query, yet Table 2 (12 samples/gel; 4,4,2,2) MUST still be rescued on first read
  const paperA = buildPaper(true);
  const passagesA = findWordingEvidence(paperA.fullText, queryArgs, paperA.pages);
  assert.ok(passagesA.some(p => p.html_anchor === 'T1'), 'fixture should verify Table 1 is selected by qualifier_query');
  const designCardA = passagesA.find(p => p.search_roles?.includes('design_context'));
  assert.ok(designCardA, 'Table 1 serum counts must NOT block rescuing primary-analysis Table 2');
  assert.ok(designCardA.text.includes('12 samples/gel'));
  assert.ok(designCardA.text.includes('OVX (n=4), VCD (n=4), diestrus (n=2) and proestrus (n=2)'));

  const rtA = createCrossCheckRuntime({
    externalReader: {
      readOpenAccess: async () => ({
        ok: true, status: 'ready',
        source: { title: 'Kirshner 2018 fixture', doi: '10.1000/case.a', url: 'https://doi.org/10.1000/case.a', extraction: 'html', read_scope: 'full_text' },
        artifact: { parser: 'pmc_html', full_text: paperA.fullText, sections: paperA.pages },
        passages: passagesA, anchors: [], candidates: [], next: null, cache: { hit: false }, degradations: [], evidence_cards: [],
      }),
      dispose() {},
    },
  });
  const outA = await rtA.read({ doi: '10.1000/case.a', ...queryArgs }, { ownerId: 'case-a' });
  assert.equal(outA.design_coverage.has_sample_counts, true);
  assert.ok(outA.evidence_cards.some(c => c.search_roles?.includes('design_context') && c.quote.includes('OVX (n=4), VCD (n=4), diestrus (n=2) and proestrus (n=2)')));

  // Case B: Table 1 (serum n=8,7) IS returned, while no Table 2 / blot-variability counts exist -> MUST report has_sample_counts: false + warning hint
  const paperB = buildPaper(false);
  const passagesB = findWordingEvidence(paperB.fullText, queryArgs, paperB.pages);
  const rtB = createCrossCheckRuntime({
    externalReader: {
      readOpenAccess: async () => ({
        ok: true, status: 'ready',
        source: { title: 'Kirshner 2018 no-T2 fixture', doi: '10.1000/case.b', url: 'https://doi.org/10.1000/case.b', extraction: 'html', read_scope: 'full_text' },
        artifact: { parser: 'pmc_html', full_text: paperB.fullText, sections: paperB.pages },
        passages: passagesB, anchors: [], candidates: [], next: null, cache: { hit: false }, degradations: [], evidence_cards: [],
      }),
      dispose() {},
    },
  });
  const outB = await rtB.read({ doi: '10.1000/case.b', ...queryArgs }, { ownerId: 'case-b' });
  assert.equal(outB.design_coverage.has_sample_counts, false, 'auxiliary Table 1 counts must NOT mark primary analysis covered');
  assert.ok(outB.design_coverage.other_analysis_sample_sections.some(s => s.startsWith('Table 1')));
  assert.match(outB.design_coverage.targeted_followup_hint, /Do not apply those numbers to the primary analysis/i);
  assert.match(outB.design_coverage.targeted_followup_hint, /targeted bear_read on this same DOI/i);
});

test('[3.7.0 护栏] sentences 防 %/倍率混淆降级、拒绝新增裸 URL、readStatus 零落盘及 summarizeSearch 7400B 硬限', async () => {
  const ledger = createReviewLedger();
  const owner = 'guard-u1';
  const r = ledger.remember(owner, {
    ok: true,
    status: 'ready',
    evidence_cards: [{
      open_url: 'https://doi.org/10.1000/unit#page=1',
      title: 'Unit Test Study',
      read_scope: 'full_text',
      char_start: 0,
      char_end: 56,
      quote: 'Outcome improved by 15% compared with placebo in rats.',
      context: { before: '', after: '' },
    }],
  });
  const eid = r.evidence_cards[0].evidence_id;

  // 1. Swapping 15% to 15× must downgrade sentence to unverified
  const unitRev = ledger.finish(owner, {
    draft: 'Outcome improved by 15%.',
    done: true,
    sentences: [{ original: 'Outcome improved by 15%.', text: 'Outcome improved 15× vs placebo.', excerpts: [eid] }],
  });
  assert.equal(unitRev.ok, true);
  assert.equal(unitRev.items[0].decision, 'unverified');
  assert.equal(unitRev.items[0].revision, '');

  // 2. Adding a bare URL in proposed prose must be rejected
  const urlRev = ledger.finish(owner, {
    draft: 'Outcome improved by 15%.',
    done: true,
    sentences: [{ original: 'Outcome improved by 15%.', text: 'Outcome improved by 15% see https://evil.example.com/p.', excerpts: [eid] }],
  });
  assert.equal(urlRev.ok, false);
  assert.match(urlRev.error, /bare URLs/i);

  // 3. paid-budget readStatus() must NOT create a 0-CNY ledger file
  const tmpBudget = await mkdtemp(join(tmpdir(), 'bear-budget-ro-'));
  try {
    const ledgerPath = join(tmpBudget, 'ledger.json');
    const rt0 = createPaidRuntime({ ledgerPath, budgetCny: 0 });
    const ro = await rt0.readStatus();
    assert.equal(ro.configured, false);
    assert.equal(ro.limit_fen, 0);
    await assert.rejects(access(ledgerPath), { code: 'ENOENT' });
  } finally {
    await rm(tmpBudget, { recursive: true, force: true });
  }

  // 4. summarizeSearch final payload with long Chinese title_candidates stays <= 7400 bytes
  const bigSummary = summarizeSearch({
    status: 'completed',
    scope: 'external',
    total_hits: 3,
    citable_hits: 3,
    transport_status: 'completed',
    effective_mode: 'biomed',
    retrieval_assessment: { status: 'sufficient', sufficiency: { missing: [] } },
    providers_queried: ['crossref'],
    evidence_set: { id: 'es-1234567890abcdef', sha256: 'a'.repeat(64), count: 3 },
    diagnostics: [],
    degradations: [],
    title_candidates: Array.from({ length: 8 }, (_, idx) => ({
      hit_id: `tc-${idx}`,
      title: `中文超长候选标题测试第${idx}篇 `.repeat(15),
      identifiers: { doi: `10.1000/tc.${idx}` },
      canonical_url: `https://doi.org/10.1000/tc.${idx}`,
      summary: '摘要测试内容'.repeat(120),
      citable: true,
      claim_scope: 'abstract',
    })),
    results: Array.from({ length: 3 }, (_, idx) => ({
      hit_id: `r-${idx}`,
      title: `Paper ${idx}`,
      identifiers: { doi: `10.1000/p.${idx}` },
      canonical_url: `https://doi.org/10.1000/p.${idx}`,
      summary: 'Abstract text '.repeat(40),
      citable: true,
      claim_scope: 'abstract',
    })),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(bigSummary)) <= 7400, `Expected <= 7400B, got ${Buffer.byteLength(JSON.stringify(bigSummary))}`);
});
