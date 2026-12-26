/**
 * @fileoverview v3.9.0 真实用户全链路体验升级回归测试：
 *   1. 无 DOI 纯文本参考文献列表（Vancouver / APA / 国标 GB/T 7714）验真、自动补齐 DOI 与普通正文防泄密；
 *   2. >25 条参考文献 offset 游标分批续审 + 前端 review.js 同稿多批无缝合并总表；
 *   3. 正文引文张冠李戴（Citation-Claim Misattribution：阴性篡改阳性 & 跨学科主题脱节）识别与多引文防误杀；
 *   4. 逐句核对卡 keep 默认就绪、含 unverified 句免死锁导出（带【待核实】标记稿 / 仅已核实句）与闭源论文救济提示。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { auditManuscriptCitations } from '../plugin/manuscript-audit.mjs';
import { presentReview } from '../plugin/qa-presentation.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function loadReviewClientTail() {
  return readFile(join(ROOT, 'plugin/client/review.js'), 'utf8').then(clientSrc => {
    let registeredDef;
    vm.runInNewContext(clientSrc, {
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
  });
}

test('[v3.9.0 无 DOI 引文列表] Vancouver / APA / 国标 GB/T 7714 自动验真补齐 DOI + AI 编造拦截 + 普通正文零泄密', async () => {
  const wordRefs = [
    '[1] Jumper JA. Highly accurate protein structure prediction with AlphaFold. Nature. 2021;596(7873):583-589.',
    '2. Vaswani, A., Shazeer, N., & Parmar, N. (2017). Attention is all you need. Advances in Neural Information Processing Systems, 30, 5998-6008.',
    '[3] 张三, 李四. 基于深度学习的蛋白质折叠结构预测研究[J]. 生物化学与生物物理进展, 2022, 49(5): 812-820.',
    '[4] Nobody A, Ghost B. Completely hallucinated mitochondrial quantum telepathy[J]. Nature Medicine, 2024, 30(2): 10-18.',
    '[5] Horby P, Mafham M, Linsell L, et al. Effect of Hydroxychloroquine in Hospitalized Patients with Covid-19. N Engl J Med. 2020;383(21):2030-2040.',
  ].join('\n');

  const queriedTitles = [];
  const res = await auditManuscriptCitations({
    draft: wordRefs,
    sourceFormat: 'auto',
    lookupPaper: async entry => {
      queriedTitles.push(entry.title);
      if (/Hydroxychloroquine in Hospitalized Patients/i.test(entry.title)) {
        return {
          hit: {
            title: 'Effect of Hydroxychloroquine in Hospitalized Patients with Covid-19',
            authors: ['The RECOVERY Collaborative Group'],
            year: 2020,
            venue: 'New England Journal of Medicine',
            doi: '10.1056/nejmoa2022926',
            identifiers: { doi: '10.1056/nejmoa2022926' },
          },
        };
      }
      if (/AlphaFold/i.test(entry.title)) {
        return {
          hit: {
            title: 'Highly accurate protein structure prediction with AlphaFold',
            authors: ['John A. Jumper', 'Richard Evans'],
            year: 2021,
            venue: 'Nature',
            doi: '10.1038/s41586-021-03819-2',
            identifiers: { doi: '10.1038/s41586-021-03819-2' },
          },
        };
      }
      if (/Attention is all you need/i.test(entry.title)) {
        return {
          hit: {
            title: 'Attention Is All You Need',
            authors: ['Ashish Vaswani', 'Noam Shazeer'],
            year: 2017,
            venue: 'NeurIPS',
            doi: '10.5555/3295222.3295349',
            identifiers: { doi: '10.5555/3295222.3295349' },
          },
        };
      }
      if (/蛋白质折叠结构预测/.test(entry.title)) {
        return {
          hit: {
            title: '基于深度学习的蛋白质折叠结构预测研究',
            authors: ['张三', '李四'],
            year: 2022,
            venue: '生物化学与生物物理进展',
            doi: '10.16476/j.pibb.2022.0123',
            identifiers: { doi: '10.16476/j.pibb.2022.0123' },
          },
        };
      }
      // Return an unrelated fuzzy hit for [4] -> must NOT falsely verify!
      return {
        hit: {
          title: 'Mitochondrial ATP Synthase Structural Dynamics in Yeast',
          authors: ['Other Author'],
          year: 2021,
          venue: 'Cell',
          doi: '10.1016/j.cell.2021.01.001',
        },
      };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.source_format, 'references', 'auto mode must recognize pure structured reference list');
  assert.equal(queriedTitles.length, 5);
  assert.equal(res.summary.verified, 4);
  assert.equal(res.summary.unverified, 1);
  assert.equal(res.summary.doi_completed, 4);
  assert.equal(res.items[0].status, 'verified', 'single-author Vancouver "Jumper JA" must match John A. Jumper without false mismatch');
  assert.equal(res.items[0].doi_completed, true);
  assert.equal(res.items[0].canonical.doi, '10.1038/s41586-021-03819-2');
  assert.equal(res.items[1].status, 'verified');
  assert.equal(res.items[2].status, 'verified', 'Chinese GB/T 7714 reference must verify CJK author & title and complete DOI');
  assert.equal(res.items[3].status, 'unverified', 'hallucinated ID-less reference must stay unverified against unrelated fuzzy hit');
  assert.equal(res.items[4].status, 'verified', 'Consortium-authored clinical trial (The RECOVERY Collaborative Group) must match individual investigator citation');
  assert.equal(res.items[4].canonical.doi, '10.1056/nejmoa2022926');
  assert.ok(res.completed_references.includes('https://doi.org/10.1038/s41586-021-03819-2'));
  assert.ok(res.corrected_bibtex.includes('10.16476/j.pibb.2022.0123'));
});

test('[v3.9.0 分批续审与前端多批合并] 38 条 BibTeX 经 offset=0/25 两批核验并在前端无缝合并为 38 条单张总表', async () => {
  const bib38 = Array.from({ length: 38 }, (_, i) =>
    `@article{ref${i + 1}, author = {Author${i + 1}, A.}, title = { Longitudinal Study ${i + 1} on Cellular Metabolism }, journal = {Nature}, year = {2023}, doi = {10.1038/s41586-023-${String(i + 1).padStart(5, '0')}}}`
  ).join('\n');

  const mockLookup = async entry => ({
    hit: {
      title: entry.title,
      authors: [entry.author],
      year: 2023,
      venue: 'Nature',
      doi: entry.doi,
    },
  });

  const batch1 = await auditManuscriptCitations({ draft: bib38, offset: 0, lookupPaper: mockLookup });
  assert.equal(batch1.summary.total, 25);
  assert.equal(batch1.summary.detected_total, 38);
  assert.equal(batch1.summary.truncated_entries, 13);
  assert.equal(batch1.summary.next_offset, 25);
  const presented1 = presentReview(batch1);
  assert.ok(presented1.next_batch_hint?.includes('offset: 25'));

  const batch2 = await auditManuscriptCitations({ draft: bib38, offset: 25, lookupPaper: mockLookup });
  assert.equal(batch2.summary.offset, 25);
  assert.equal(batch2.summary.total, 13);
  assert.equal(batch2.summary.truncated_entries, 0);
  assert.equal(batch2.summary.next_offset, undefined);

  const { Tail, renderMock } = await loadReviewClientTail();
  const snap = {
    locations: { getTurn: () => ['c1', 'c2'] },
    nodes: new Map([
      ['c1', { kind: 'tool-call', data: { root: { kind: 'tool-result', isError: false, name: 'bear_review', content: [{ type: 'text', text: JSON.stringify(presented1) }] } } }],
      ['c2', { kind: 'tool-call', data: { root: { kind: 'tool-result', isError: false, name: 'bear_review', content: [{ type: 'text', text: JSON.stringify(presentReview(batch2)) }] } } }],
    ]),
  };
  const rendered = JSON.stringify(renderMock(Tail({ turn: { turn: 't-merge' }, open: () => {}, sessionId: 's-merge', useChat: sel => sel(snap) })));
  assert.ok(rendered.includes('共 38 条 · 已核验 38 · 问题 0'), `Expected merged 38-item summary in UI, got: ${rendered.slice(0, 400)}`);
  assert.ok(rendered.includes('ref1') && rendered.includes('ref38'), 'Merged card must contain both batch 1 (ref1) and batch 2 (ref38)');
});

test('[v3.9.0 引文-正文张冠李戴联审] 精准拦截真文献阴性翻阳性与跨领域乱引，放行正常单引与多引综述句', async () => {
  const manuscript = [
    'Large clinical evidence confirmed that hydroxychloroquine significantly reduced 28-day mortality in hospitalized COVID-19 patients [1].',
    'Furthermore, oral dapagliflozin reduced hospitalized heart failure readmission risk by 30% among diabetic outpatients [2].',
    'Deep neural networks accurately predict three-dimensional protein backbone coordinates from multiple sequence alignments [3].',
    'Recent computational and clinical advances span structural biology and pandemic therapeutics [1, 3].',
    '',
    'References',
    '[1] Horby P, Mafham M, Linsell L, et al. Effect of Hydroxychloroquine in Hospitalized Patients with Covid-19. N Engl J Med. 2020;383(21):2030-2040. doi:10.1056/nejmoa2022926',
    '[2] Jumper J, Evans R, Pritzel A, et al. Highly accurate protein structure prediction with AlphaFold. Nature. 2021;596(7873):583-589. doi:10.1038/s41586-021-03819-2',
    '[3] Baek M, DiMaio F, Anishchenko I, et al. Accurate prediction of protein structures and interactions using a three-track neural network. Science. 2021;373(6557):871-876. doi:10.1126/science.abj8754',
  ].join('\n');

  const db = {
    '10.1056/nejmoa2022926': {
      title: 'Effect of Hydroxychloroquine in Hospitalized Patients with Covid-19',
      authors: ['Peter Horby', 'Marion Mafham'],
      year: 2020,
      venue: 'New England Journal of Medicine',
      doi: '10.1056/nejmoa2022926',
      summary: 'In this randomized platform trial of hospitalized Covid-19 patients, 28-day mortality did not differ significantly between hydroxychloroquine and usual care (27.0% vs 25.0%; rate ratio 1.09; p = 0.15).',
    },
    '10.1038/s41586-021-03819-2': {
      title: 'Highly accurate protein structure prediction with AlphaFold',
      authors: ['John Jumper', 'Richard Evans'],
      year: 2021,
      venue: 'Nature',
      doi: '10.1038/s41586-021-03819-2',
      summary: 'AlphaFold neural network architecture predicts three-dimensional atomic coordinates of folded protein structures from amino acid sequences and evolutionary multiple sequence alignments at atomic accuracy in CASP14.',
    },
    '10.1126/science.abj8754': {
      title: 'Accurate prediction of protein structures and interactions using a three-track neural network',
      authors: ['Minkyung Baek', 'Frank DiMaio'],
      year: 2021,
      venue: 'Science',
      doi: '10.1126/science.abj8754',
      summary: 'RoseTTAFold three-track neural network integrates sequence alignments, residue distance maps, and three-dimensional backbone coordinates to predict protein structures and complexes.',
    },
  };

  const audit = await auditManuscriptCitations({
    draft: manuscript,
    lookupPaper: async entry => ({ hit: db[entry.doi] ?? null }),
  });

  assert.equal(audit.ok, true);
  assert.equal(audit.summary.claim_mismatch, 2);
  assert.equal(audit.summary.verified, 1);
  assert.equal(audit.items[0].status, 'claim_mismatch');
  assert.equal(audit.items[0].claim_mismatch_kind, 'polarity_conflict', '[1] flipped null NEJM RECOVERY trial into significant mortality reduction');
  assert.equal(audit.items[1].status, 'claim_mismatch');
  assert.equal(audit.items[1].claim_mismatch_kind, 'topic_disjoint', '[2] cited AlphaFold protein structure paper on heart failure dapagliflozin claim');
  assert.equal(audit.items[2].status, 'verified', '[3] faithful protein structure citation + multi-cite [1, 3] must NOT false-trigger');
});

test('[v3.9.0 逐句卡最后一公里体验] keep 默认就绪、含待核实句免死锁双复制出口与闭源论文 PDF 救济提示', async () => {
  const rt = createCrossCheckRuntime({
    rawConfig: { retrieval: { tier: 'keyless' } },
    federatedSearch: async () => ({
      ok: true,
      status: 'completed',
      transport_status: 'completed',
      query: '10.1038/closed-paywall-2024',
      results: [{
        hit_id: 'h1',
        title: 'Closed Access Paywalled Clinical Study',
        authors: ['Jane Closed'],
        year: 2024,
        venue: 'Nature Medicine',
        doi: '10.1038/closed-paywall-2024',
        identifiers: { doi: '10.1038/closed-paywall-2024' },
        canonical_url: 'https://doi.org/10.1038/closed-paywall-2024',
        citable: true,
        open_access: false,
        claim_scope: 'abstract',
        summary: 'Abstract summary of the closed access clinical study without subgroup Table 3 numbers.',
      }],
      providers_queried: ['openalex'],
      diagnostics: [{ provider: 'openalex', status: 'completed', query: 'q', hit_count: 1, relevant_count: 1, successful: true }],
      retrieval_assessment: { status: 'sufficient', query_plan: {}, source_results: [], counts: {}, sufficiency: { sufficient: true, thresholds: {}, missing: [], reasons: [], facet_coverage: [], excluded_hits: [] }, degradations: [] },
      degradations: [],
    }),
    externalReader: {
      readOpenAccess: async () => ({
        ok: true,
        status: 'ready',
        source: {
          source_id: 'ext_oa1',
          title: 'Open Access Trial',
          doi: '10.1000/oa.trial',
          url: 'https://doi.org/10.1000/oa.trial',
          document_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC123456/',
          extraction: 'html',
          read_scope: 'full_text',
        },
        artifact: { full_text: 'Sample size was 120 adults. In the severe subgroup, 28-day mortality was 14.2%.' },
        passages: [{
          section: 'Results',
          text: 'Sample size was 120 adults. In the severe subgroup, 28-day mortality was 14.2%.',
          start: 0,
          end: 79,
          offset_unit: 'utf16',
          context_before: '',
          context_after: '',
        }],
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

  await rt.search({ query: '10.1038/closed-paywall-2024' }, { ownerId: 'ux-1' });
  const readRes = await rt.read({ doi: '10.1000/oa.trial', quote: 'Sample size was 120 adults. In the severe subgroup, 28-day mortality was 14.2%.' }, { ownerId: 'ux-1' });
  const cid = readRes.evidence_cards[0].evidence_id;

  const s1 = 'Sample size was 120 adults.';
  const s2 = 'Overall 28-day mortality was 14.2%.';
  const s3 = 'Subgroup Table 3 in Closed et al. reported 9.1% relapse.';
  const draft = `${s1} ${s2} ${s3}`;

  const rev = await rt.review({
    draft,
    done: true,
    sentences: [
      { original: s1, text: s1, excerpts: [`${cid}.1`] }, // keep
      { original: s2, text: 'In the severe subgroup, 28-day mortality was 14.2%.', excerpts: [`${cid}.2`] }, // revise
      { original: s3, text: '', excerpts: [] }, // unverified on closed-access session hit!
    ],
  }, { ownerId: 'ux-1' });

  assert.equal(rev.ok, true);
  assert.ok(rev.items[2].reason.includes('本地文献库'), `Closed-access unverified item must guide user to local PDF library, got: ${rev.items[2].reason}`);

  const { Tail, renderMock } = await loadReviewClientTail();
  const snap = {
    locations: { getTurn: () => ['r1'] },
    nodes: new Map([
      ['r1', { kind: 'tool-call', data: { root: { kind: 'tool-result', isError: false, name: 'bear_review', content: [{ type: 'text', text: JSON.stringify(presentReview(rev)) }] } } }],
    ]),
  };
  const uiTree = renderMock(Tail({ turn: { turn: 't-ux' }, open: () => {}, sessionId: 's-ux', useChat: sel => sel(snap) }));
  const collectButtons = (node, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) { node.forEach(n => collectButtons(n, acc)); return acc; }
    if (node.type === 'button') acc.push({ label: node.children.join(''), disabled: Boolean(node.props?.disabled) });
    (node.children || []).forEach(c => collectButtons(c, acc));
    return acc;
  };
  const buttons = collectButtons(uiTree);
  const uiText = JSON.stringify(uiTree);
  assert.ok(uiText.includes('已就绪 1 / 2 句已核实 · 待核实 1 句'), 'keep sentence must default to ready/accepted');
  assert.ok(buttons.some(b => b.label === '一键采纳全部改写（1 句）' && !b.disabled), 'one-click batch accept button must be enabled');
  assert.ok(buttons.some(b => b.label === '复制修订稿（含待核实标记）' && !b.disabled), 'annotated paragraph copy button must NEVER deadlock when unverified sentence exists');
  assert.ok(buttons.some(b => b.label === '仅复制已核实句（1 句）' && !b.disabled), 'verified-only copy button must be enabled for ready sentences');
});
