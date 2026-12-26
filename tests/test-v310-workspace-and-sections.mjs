/**
 * @fileoverview v3.10.0 回归测试：
 *   1. MCP / IDE 受控工作区稿件直读、越权拦截、audit_all 多批汇总与确定性 Markdown 报告 / .corrected.bib 落盘；
 *   2. 无摘要权威期刊（NEJM / Science）张冠李戴联审前单次批量 PubMed efetch / Europe PMC 摘要补齐；
 *   3. 超 8 句长段落无损分块计划（crosscheck.section_plan.v1）、chunk_index 续审与前端 SectionSummaryBar 汇总。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createMcpServer } from '../mcp/server.mjs';
import { enrichMissingCitationAbstracts, selectCitationsNeedingAbstract } from '../plugin/citation-abstract-enrich.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { auditManuscriptCitations } from '../plugin/manuscript-audit.mjs';
import { presentReview } from '../plugin/qa-presentation.mjs';
import { resolveWorkspaceRoots, splitDraftIntoChunks } from '../plugin/workspace-input.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

async function loadReviewClientTail() {
  const clientSrc = await readFile(join(ROOT, 'plugin/client/review.js'), 'utf8');
  let registeredDef;
  vm.runInNewContext(clientSrc, {
    URL,
    window: { __ModuleLoader__: { load: def => { registeredDef = def; } } },
  });
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
  };
  const client = registeredDef.factory(() => React);
  let Tail;
  client.apply({
    effect: fn => fn(),
    inject: () => {},
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTab: () => {} },
    slots: {
      inject: (_name, fn) => fn(),
      register: (slot, component) => { if (slot.id === 'crosscheck-review') Tail = component; },
    },
  });
  const renderMock = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(renderMock);
    if (typeof node.type === 'function') return renderMock(node.type(node.props));
    return { ...node, children: (node.children || []).map(renderMock) };
  };
  return { Tail, renderMock };
}

test('[v3.10.0 工作区直读与安全边界] 阻止逃逸/敏感文件/危险 cwd，支持 audit_all 落盘 Markdown 报告与 .corrected.bib', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'bear-v310-ws-'));
  const outside = await mkdtemp(join(tmpdir(), 'bear-v310-out-'));
  try {
    // Implicit cwd root must reject filesystem root and homedir
    assert.deepEqual(await resolveWorkspaceRoots({ allowCwdRoot: true, cwd: '/' }), []);
    assert.deepEqual(await resolveWorkspaceRoots({ allowCwdRoot: true, cwd: homedir() }), []);

    const outsideSecret = join(outside, 'secret.md');
    await writeFile(outsideSecret, 'TOP SECRET', 'utf8');
    await symlink(outsideSecret, join(ws, 'escape.md'));
    await writeFile(join(ws, '.env.txt'), 'KEY=123', 'utf8');
    await mkdir(join(ws, '.git'), { recursive: true });
    await writeFile(join(ws, '.git', 'config.txt'), 'gitcfg', 'utf8');

    // Create a 38-entry BibTeX > 24,000 chars using comments/notes to verify file_path bypasses paste limit cleanly
    const filler = '% ' + 'manuscript commentary line '.repeat(40) + '\n';
    const bib38 = filler.repeat(25) + Array.from({ length: 38 }, (_, i) =>
      `@article{k${i + 1}, author = {Author${i + 1}, A.}, title = {Longitudinal Study ${i + 1} on Cellular Metabolism}, journal = {Nature}, year = {2023}, doi = {10.1038/s41586-023-${String(i + 1).padStart(5, '0')}}}`
    ).join('\n');
    assert.ok(bib38.length > 24000, 'fixture must exceed pasted draft 24,000-char cap');
    await writeFile(join(ws, 'refs.bib'), bib38, 'utf8');
    await symlink(join(outside, 'out-report.md'), join(ws, 'bad-report.md'));

    const rt = createCrossCheckRuntime({ workspaceRoots: [ws] });
    const mockLookup = async entry => ({
      hit: {
        title: entry.title,
        authors: [entry.author],
        year: entry.key === 'k38' ? 2020 : 2023, // force 1 mismatch in batch 2!
        venue: 'Nature',
        doi: entry.doi,
      },
    });

    // Security rejections
    const rTraversal = await rt.review({ file_path: '../secret.md', audit_mode: 'batch_citations' }, { lookupPaper: mockLookup });
    assert.equal(rTraversal.ok, false);
    const rSymlink = await rt.review({ file_path: 'escape.md', audit_mode: 'batch_citations' }, { lookupPaper: mockLookup });
    assert.equal(rSymlink.ok, false);
    assert.match(rSymlink.error, /outside authorized workspace/i);
    const rEnv = await rt.review({ file_path: '.env.txt', audit_mode: 'batch_citations' }, { lookupPaper: mockLookup });
    assert.equal(rEnv.ok, false);
    const rGit = await rt.review({ file_path: '.git/config.txt', audit_mode: 'batch_citations' }, { lookupPaper: mockLookup });
    assert.equal(rGit.ok, false);

    // DSH guard: file_path not mentioned in user message must be refused
    const rDshBlocked = await rt.review(
      { file_path: 'refs.bib', audit_mode: 'batch_citations' },
      { sessionMessages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize autophagy.' }] }], lookupPaper: mockLookup },
    );
    assert.equal(rDshBlocked.ok, false);
    assert.match(rDshBlocked.error, /not referenced/i);

    // Symlink report_path must be refused
    const rBadReport = await rt.review({ file_path: 'refs.bib', report_path: 'bad-report.md', audit_mode: 'batch_citations' }, { lookupPaper: mockLookup });
    assert.equal(rBadReport.report_artifacts?.ok, false);

    // DSH allowed when user mentions filename + audit_all writes full 38-item Markdown & .corrected.bib
    const rOk = await rt.review(
      {
        file_path: 'refs.bib',
        report_path: 'reports/audit.md',
        audit_mode: 'batch_citations',
        audit_all: true,
      },
      {
        sessionMessages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请帮我检查 refs.bib 的参考文献' }] }],
        lookupPaper: mockLookup,
      },
    );
    assert.equal(rOk.ok, true);
    assert.equal(rOk.source_file, 'refs.bib');
    assert.equal(rOk.summary.total, 38);
    assert.equal(rOk.summary.verified, 37);
    assert.equal(rOk.summary.mismatch, 1);
    assert.equal(rOk.report_artifacts?.ok, true);
    assert.equal(rOk.report_artifacts?.report_path, 'reports/audit.md');
    assert.equal(rOk.report_artifacts?.bib_patch_path, 'reports/audit.corrected.bib');

    const mdOnDisk = await readFile(join(ws, 'reports/audit.md'), 'utf8');
    const bibOnDisk = await readFile(join(ws, 'reports/audit.corrected.bib'), 'utf8');
    assert.ok(mdOnDisk.includes('共 38 条（总检出 38 条）'));
    assert.ok(mdOnDisk.includes('`k1`') && mdOnDisk.includes('`k38`'));
    assert.ok(mdOnDisk.includes('作者或年份不符'));
    assert.ok(bibOnDisk.includes('@article{k38,') && bibOnDisk.includes('year = {2020}'));

    // MCP server returns JSON in content[0] AND deterministic Markdown report in content[1] (offline mocked search!)
    const mcpRt = createCrossCheckRuntime({
      workspaceRoots: [ws],
      federatedSearch: async req => ({
        ok: true,
        status: 'completed',
        transport_status: 'completed',
        query: req.query,
        results: [{
          hit_id: 'h-mcp',
          title: `Longitudinal Study on Cellular Metabolism`,
          authors: ['Author1, A.'],
          year: 2023,
          venue: 'Nature',
          doi: req.query,
          identifiers: { doi: req.query },
          canonical_url: `https://doi.org/${req.query}`,
          citable: true,
          claim_scope: 'metadata_only',
          summary: '',
        }],
        providers_queried: ['openalex'],
        diagnostics: [{ provider: 'openalex', status: 'completed', query: req.query, hit_count: 1, relevant_count: 1, successful: true }],
        retrieval_assessment: { status: 'sufficient', query_plan: {}, source_results: [], counts: {}, sufficiency: { sufficient: true, thresholds: {}, missing: [], reasons: [], facet_coverage: [], excluded_hits: [] }, degradations: [] },
        degradations: [],
      }),
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const srv = createMcpServer({ runtime: mcpRt, input, output, errorLog: () => {} });
    let buf = '';
    const replyPromise = new Promise((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => rejectMsg(new Error('MCP reply timeout')), 5000);
      output.on('data', chunk => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id === 1) { clearTimeout(timer); resolveMsg(msg); }
        }
      });
    });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bear_review', arguments: { file_path: 'refs.bib', audit_mode: 'batch_citations', output_format: 'markdown' } } })}\n`);
    const callReply = await replyPromise;
    srv.close();
    assert.equal(callReply.result.content.length, 2, 'MCP file_path/markdown call must emit JSON + deterministic Markdown blocks');
    const parsed0 = JSON.parse(callReply.result.content[0].text);
    assert.equal(parsed0.source_file, 'refs.bib');
    assert.ok(callReply.result.content[1].text.includes('# Bear CrossCheck · 参考文献批量核验报告'));
  } finally {
    await rm(ws, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('[v3.10.0 无摘要顶刊张冠李戴补齐] 单次批量 NCBI efetch / Europe PMC 补齐 NEJM 与 Science 摘要并保持载荷紧凑', async () => {
  const manuscript = [
    'Large clinical evidence confirmed that hydroxychloroquine significantly reduced 28-day mortality in hospitalized COVID-19 patients [1].',
    'Furthermore, oral dapagliflozin reduced hospitalized heart failure readmission risk by 30% among diabetic outpatients [2].',
    'Recent studies span structural biology and pandemic therapeutics [1, 3].',
    '',
    'References',
    '[1] Horby P, Mafham M, Linsell L, et al. Effect of Hydroxychloroquine in Hospitalized Patients with Covid-19. N Engl J Med. 2020;383(21):2030-2040. doi:10.1056/nejmoa2022926',
    '[2] Baek M, DiMaio F, Anishchenko I, et al. Accurate prediction of protein structures and interactions using a three-track neural network. Science. 2021;373(6557):871-876. doi:10.1126/science.abj8754',
    '[3] Jumper J, Evans R, Pritzel A, et al. Highly accurate protein structure prediction with AlphaFold. Nature. 2021;596(7873):583-589. doi:10.1038/s41586-021-03819-2',
  ].join('\n');

  const noAbstractDb = {
    '10.1056/nejmoa2022926': {
      title: 'Effect of Hydroxychloroquine in Hospitalized Patients with Covid-19',
      authors: ['The RECOVERY Collaborative Group'],
      year: 2020,
      venue: 'New England Journal of Medicine',
      doi: '10.1056/nejmoa2022926',
      identifiers: { doi: '10.1056/nejmoa2022926', pmid: '33031652' },
      summary: '',
    },
    '10.1126/science.abj8754': {
      title: 'Accurate prediction of protein structures and interactions using a three-track neural network',
      authors: ['Minkyung Baek', 'Frank DiMaio'],
      year: 2021,
      venue: 'Science',
      doi: '10.1126/science.abj8754',
      identifiers: { doi: '10.1126/science.abj8754' }, // DOI-only, no pmid, no summary!
      summary: '',
    },
    '10.1038/s41586-021-03819-2': {
      title: 'Highly accurate protein structure prediction with AlphaFold',
      authors: ['John Jumper', 'Richard Evans'],
      year: 2021,
      venue: 'Nature',
      doi: '10.1038/s41586-021-03819-2',
      identifiers: { doi: '10.1038/s41586-021-03819-2', pmid: '34265844' },
      summary: '', // Only cited in multi-citation [1, 3] -> MUST NOT trigger extra enrichment fetch!
    },
  };

  let pubmedCalls = 0;
  let epmcCalls = 0;
  const audit = await auditManuscriptCitations({
    draft: manuscript,
    lookupPaper: async entry => ({ hit: structuredClone(noAbstractDb[entry.doi] ?? null) }),
    enrichAbstracts: (targets, opts) => enrichMissingCitationAbstracts(targets, {
      signal: opts.signal,
      fetchPubmedByPmids: async pmids => {
        pubmedCalls += 1;
        assert.deepEqual(pmids, ['33031652'], 'must skip multi-cite-only [3] and batch only soleCitation PMID');
        return [{
          identifiers: { pmid: '33031652' },
          summary: 'BACKGROUND: Hydroxychloroquine has been proposed for Covid-19. METHODS: We randomly assigned 1561 patients to hydroxychloroquine and 3155 to usual care. The primary outcome was 28-day mortality. RESULTS: Enrollment was closed after an interim analysis determined that there was a lack of efficacy (27.0% vs 25.0%; P = 0.15). CONCLUSIONS: Among patients hospitalized with Covid-19, those who received hydroxychloroquine did not have a lower incidence of death at 28 days than those who received usual care. (Funded by UKRI; ClinicalTrials.gov number, NCT04381936.)',
        }];
      },
      lookupEuropePmcByDois: async doiIds => {
        epmcCalls += 1;
        assert.deepEqual(doiIds, [{ kind: 'doi', value: '10.1126/science.abj8754' }]);
        return {
          records: [{
            doi: '10.1126/science.abj8754',
            pmid: '34282049',
            abstract: '<h4>Summary</h4>RoseTTAFold three-track neural network integrates sequence alignments, residue distance maps, and three-dimensional backbone coordinates to predict protein structures and complexes at high accuracy.',
          }],
        };
      },
    }),
  });

  assert.equal(audit.ok, true);
  assert.equal(pubmedCalls, 1);
  assert.equal(epmcCalls, 1);
  assert.equal(audit.summary.abstracts_enriched, 2);
  assert.equal(audit.summary.claim_mismatch, 2);
  assert.equal(audit.items[0].status, 'claim_mismatch');
  assert.equal(audit.items[0].claim_mismatch_kind, 'polarity_conflict');
  assert.equal(audit.items[1].status, 'claim_mismatch');
  assert.equal(audit.items[1].claim_mismatch_kind, 'topic_disjoint');
  assert.equal(audit.items[2].status, 'verified');
  assert.ok(Buffer.byteLength(JSON.stringify(audit)) <= 7400, 'enriched abstract must stay internal and not bloat JSON');

  // Verify zero calls when existing abstract >= 120 chars & graceful failure when provider fails
  const ctxMap = new Map([['k1', [{ sentence: 'Test sentence.', soleCitation: true }]]]);
  const skipped = selectCitationsNeedingAbstract([
    { entry: { key: 'k1' }, verdict: { status: 'verified', canonical: { summary: 'A'.repeat(125), identifiers: { pmid: '12345' } } } },
  ], ctxMap);
  assert.equal(skipped.length, 0);

  const fallbackRes = await enrichMissingCitationAbstracts(
    [{ row: { entry: { key: 'k1' }, verdict: { status: 'verified', canonical: { summary: '', identifiers: { pmid: '12345' } } } }, pmid: '12345', doi: '', existingLen: 0 }],
    { fetchPubmedByPmids: async () => { throw new Error('NCBI timeout'); } },
  );
  assert.equal(fallbackRes.enrichedCount, 0);
});

test('[v3.10.0 超 8 句长段落分块续审] section_plan 无损分块 + chunk_index 提取 + DSH SectionSummaryBar 汇总', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'bear-v310-sec-'));
  try {
    const sentences = [
      'Recent studies by Smith et al. (2022) measured recovery at Fig. 2 with p = 0.04 across 120 adults.',
      'Second, biomarker variance remained at 14.2% under standard fasting protocols.',
      'Third, cohort enrollment spanned three academic medical centers between 2019 and 2023.',
      'Fourth, baseline age averaged 54.6 years across randomized participants.',
      'Fifth, primary outcome assessments were conducted by blinded neurologists.',
      'Sixth, dropout rates did not differ meaningfully between intervention arms.',
      'Seventh, adverse events were mostly mild and resolved without hospitalization.',
      'Eighth, adherence exceeded 88% in both active and control groups.',
      'Ninth, secondary imaging readouts showed modest hippocampal preservation.',
      'Tenth, sensitivity analyses excluding incomplete diaries confirmed the main estimate.',
      'Eleventh, subgroup results among older adults warranted cautious interpretation.',
      'Twelfth, future pragmatic trials should evaluate long-term durability.',
    ];
    const longText = sentences.join(' ');
    const chunks = splitDraftIntoChunks(longText, { maxSentences: 8, maxChars: 4200 });
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0].sentence_count, 8, 'must not falsely split on et al. / Fig. 2 / decimals');
    assert.equal(chunks[1].sentence_count, 4);
    assert.equal(chunks[0].text, longText.slice(chunks[0].char_start, chunks[0].char_end));
    assert.equal(chunks[1].text, longText.slice(chunks[1].char_start, chunks[1].char_end));

    await writeFile(join(ws, 'discussion.md'), longText, 'utf8');
    const url = 'https://doi.org/10.1000/v310-long';
    const rt = createCrossCheckRuntime({
      workspaceRoots: [ws],
      externalReader: {
        readOpenAccess: async () => ({
          ok: true,
          status: 'ready',
          source: { title: 'Long Trial', doi: '10.1000/v310-long', url, document_url: url, extraction: 'html', read_scope: 'full_text' },
          passages: [{ text: chunks[0].text, start: 0, end: chunks[0].text.length, section: 'Results' }],
          anchors: [],
          candidates: [],
          next: null,
          cache: { hit: false },
          degradations: [],
          evidence_cards: [{ open_url: url, title: 'Long Trial', section: 'Results', read_scope: 'fulltext', char_start: 0, char_end: chunks[0].text.length, quote: chunks[0].text, context: { before: '', after: '' } }],
        }),
        dispose() {},
      },
    });

    // 1. Inspect plan without sentences
    const plan = await rt.review({ file_path: 'discussion.md', audit_mode: 'sentence', section_id: 'discussion' });
    assert.equal(plan.ok, true);
    assert.equal(plan.format, 'crosscheck.section_plan.v1');
    assert.equal(plan.total_chunks, 2);

    // 2. Review chunk 1 via file_path + chunk_index
    const readRes = await rt.read({ doi: '10.1000/v310-long', query: 'recovery' }, { ownerId: 'sec-1' });
    const cid = readRes.evidence_cards[0].evidence_id;
    const rev1 = await rt.review({
      file_path: 'discussion.md',
      section_id: 'discussion',
      chunk_index: 1,
      sentences: sentences.slice(0, 8).map(s => ({ original: s, text: s, excerpts: [cid] })),
    }, { ownerId: 'sec-1' });
    assert.equal(rev1.ok, true);
    assert.equal(rev1.section_id, 'discussion');
    assert.equal(rev1.chunk_index, 1);
    assert.equal(rev1.chunk_total, 2);
    const p1 = presentReview(rev1);
    assert.ok(p1.next_chunk_hint?.includes('chunk_index=2'));

    // 3. Review chunk 2 (with 1 unverified sentence)
    const rev2 = await rt.review({
      file_path: 'discussion.md',
      section_id: 'discussion',
      chunk_index: 2,
      sentences: [
        ...sentences.slice(8, 11).map(s => ({ original: s, text: '', excerpts: [], uncertainty: '暂未读到次要终点原文' })),
        { original: sentences[11], text: '', excerpts: [], uncertainty: '展望句无需引文' },
      ],
    }, { ownerId: 'sec-1' });
    assert.equal(rev2.ok, true);
    assert.equal(rev2.chunk_index, 2);
    assert.equal(rev2.chunk_total, 2);

    // 4. Verify DSH review.js renders merged SectionSummaryBar
    const { Tail, renderMock } = await loadReviewClientTail();
    const snap = {
      locations: { getTurn: () => ['c1', 'c2'] },
      nodes: new Map([
        ['c1', { kind: 'tool-call', data: { root: { kind: 'tool-result', isError: false, name: 'bear_review', content: [{ type: 'text', text: JSON.stringify(p1) }] } } }],
        ['c2', { kind: 'tool-call', data: { root: { kind: 'tool-result', isError: false, name: 'bear_review', content: [{ type: 'text', text: JSON.stringify(presentReview(rev2)) }] } } }],
      ]),
    };
    const uiTree = renderMock(Tail({ turn: { turn: 't-sec' }, open: () => {}, sessionId: 's-sec', useChat: sel => sel(snap) }));
    const uiText = JSON.stringify(uiTree);
    assert.ok(uiText.includes('整节汇总（discussion） · 已审 2/2 段'));
    assert.ok(uiText.includes('共 12 句 · 已就绪 8 / 8 句已核实 · 待核实 4 句'));
    assert.ok(uiText.includes('复制整节修订稿（含待核实标记）'));
    assert.ok(uiText.includes('仅复制整节已核实句（8 句）'));
    assert.ok(uiText.includes('稿句核对 · 第 1/2 段') && uiText.includes('稿句核对 · 第 2/2 段'));
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});
