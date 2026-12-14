import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { auditManuscriptCitations, parseManuscriptCitations } from '../plugin/manuscript-audit.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { buildPatchPreview, resolveRelatedClues, userSuppliedDraft } from '../plugin/draft-review.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('[P1.1] 解析 .bib/.tex/.md 并批量识别编造 DOI、作者年份不符与预印本正式发表版', async () => {
  const bibDraft = `
@article{eaton2013,
  author = {Eaton, S. L. and Roche, S. L.},
  title = {Total protein analysis as a reliable loading control for quantitative fluorescent Western blotting},
  journal = {PLoS ONE},
  year = {2013},
  doi = {10.1371/journal.pone.0072457}
}
@article{fake2025,
  author = {Doe, J.},
  title = {Hallucinated study},
  year = {2025},
  doi = {10.0123/fabricated-paper}
}
@article{mismatch2020,
  author = {Alpha, A.},
  title = {REVERT total protein stain},
  year = {2010},
  doi = {10.1016/j.mce.2018.01.015}
}
@article{preprint2021,
  author = {Smith, B.},
  title = {Cell normalization benchmark},
  year = {2021},
  eprint = {2101.01234v2},
  archivePrefix = {arXiv}
}`;

  const parsedBib = parseManuscriptCitations(bibDraft);
  assert.equal(parsedBib.length, 4);
  assert.equal(parsedBib[3].arxiv, '2101.01234');

  const texParsed = parseManuscriptCitations(`As shown previously \\cite{eaton2013} and \\cite{undefinedKey}, normalization matters.\n\\bibitem{eaton2013} Eaton et al. (2013). PLoS ONE. doi:10.1371/journal.pone.0072457`);
  assert.equal(texParsed.length, 2);
  assert.equal(texParsed[0].doi, '10.1371/journal.pone.0072457');
  assert.equal(texParsed[1].unresolvedCiteKey, true);

  const mdParsed = parseManuscriptCitations([
    'Line 1 with DOI `10.1371/journal.pone.0072457` and second DOI 10.1016/j.mce.2018.01.015.',
    'Line 2 legacy SICI 10.1002/(SICI)1097-4644(20000101) check.',
    'Line 3 PMID: 29396126 in longer markdown text.',
  ].join('\n'));
  assert.equal(mdParsed.length, 4);
  assert.equal(mdParsed[0].doi, '10.1371/journal.pone.0072457');
  assert.equal(mdParsed[1].doi, '10.1016/j.mce.2018.01.015');
  assert.equal(mdParsed[2].doi, '10.1002/(SICI)1097-4644(20000101)');
  assert.equal(mdParsed[3].pmid, '29396126');

  const fixture = {
    '10.1371/journal.pone.0072457': {
      title: 'Total protein analysis as a reliable loading control for quantitative fluorescent Western blotting',
      authors: ['S. L. Eaton', 'S. L. Roche'],
      year: 2013,
      venue: 'PLoS ONE',
      doi: '10.1371/journal.pone.0072457',
      structured_fields: { is_preprint: false },
    },
    '10.1016/j.mce.2018.01.015': {
      title: 'Use of the REVERT total protein stain as a loading control',
      authors: ['Z. Z. Kirshner', 'R. B. Gibbs'],
      year: 2018,
      venue: 'Molecular and Cellular Endocrinology',
      doi: '10.1016/j.mce.2018.01.015',
    },
    'arxiv:2101.01234': {
      title: 'Cell normalization benchmark',
      authors: ['B. Smith'],
      year: 2022,
      venue: 'Nature Methods',
      doi: '10.1038/s41592-022-00001-x',
      identifiers: { doi: '10.1038/s41592-022-00001-x', arxiv: '2101.01234' },
      structured_fields: { is_preprint: false },
    },
  };

  const res = await auditManuscriptCitations({
    draft: bibDraft,
    lookupPaper: async entry => ({
      hit: fixture[entry.doi?.toLowerCase()] ?? fixture[entry.arxiv ? `arxiv:${entry.arxiv}` : ''] ?? null,
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.format, 'crosscheck.batch_audit.v1');
  assert.equal(res.source_format, 'bibtex');
  assert.deepEqual(res.summary, {
    total: 4,
    detected_total: 4,
    truncated_entries: 0,
    unprocessed: 0,
    verified: 1,
    issues: 3,
    preprint_superseded: 1,
    fabricated_doi: 1,
    mismatch: 1,
    unverified: 0,
  });
  assert.equal(res.items[0].status, 'verified');
  assert.equal(res.items[1].status, 'fabricated_doi');
  assert.equal(res.items[2].status, 'author_year_mismatch');
  assert.equal(res.items[3].status, 'preprint_superseded');
  assert.ok(res.corrected_bibtex.includes('@article{preprint2021,'));
  assert.ok(res.corrected_bibtex.includes('10.1038/s41592-022-00001-x'));
});

test('[P1 安全/边界/体积] 防 prose 泄密、拒绝对 hits[0] 误判 verified、识别 related_versions、支持取消与 <=7400B 预算', async () => {
  // 1. Privacy: ordinary bullet list + undefined \cite{secretKey} must NEVER query external lookup
  const leakedQueries = [];
  const privDraft = '- Internal plans for unpublished oncology trial.\nAs noted in \\cite{secretKey}, secret hypothesis.';
  const privParsed = parseManuscriptCitations(privDraft, 'latex');
  assert.equal(privParsed.length, 1);
  assert.equal(privParsed[0].unresolvedCiteKey, true);
  const privRes = await auditManuscriptCitations({
    draft: privDraft,
    sourceFormat: 'latex',
    lookupPaper: async entry => { leakedQueries.push(entry); return { hit: null }; },
  });
  assert.equal(leakedQueries.length, 0, 'undefined LaTeX cite key must NOT trigger external lookup');
  assert.equal(privRes.items[0].status, 'unverified');

  // 2. End-to-end runtime.review batch_citations with federatedSearch returning unrelated hits[0] and real Crossref related_versions
  const paidCalls = [];
  const rt = createCrossCheckRuntime({
    rawConfig: {
      retrieval: {
        tier: 'paid',
        credentials: { bohrium: 'BEAR_BOHRIUM_ACCESS_KEY' },
        bohr: { mode: 'auto', policy: 'primary' },
      },
    },
    resolveCredential: async ref => (ref === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'ak-secret' : undefined),
    federatedSearch: async (params, opts) => {
      if (opts.providers?.includes('bohr_paid')) paidCalls.push(params.query);
      if (String(params.query).includes('10.1038/fabricated-99999')) {
        return {
          status: 'completed',
          diagnostics: [{ provider: 'openalex', status: 'completed', query: params.query, hit_count: 1, relevant_count: 0, successful: true }],
          results: [{ title: 'Unrelated Nature Paper', doi: '10.1038/real-unrelated', authors: ['X. Other'], year: 2024, venue: 'Nature', identifiers: { doi: '10.1038/real-unrelated' } }],
        };
      }
      if (String(params.query).includes('10.1101/2023.05.01.539001')) {
        return {
          status: 'completed',
          diagnostics: [{ provider: 'crossref', status: 'completed', query: params.query, hit_count: 1, relevant_count: 1, successful: true }],
          results: [{
            title: 'Published Preprint Study',
            doi: '10.1101/2023.05.01.539001',
            authors: ['A. Writer'],
            year: 2023,
            venue: 'bioRxiv',
            identifiers: { doi: '10.1101/2023.05.01.539001' },
            structured_fields: { is_preprint: true, related_versions: [{ kind: 'is-preprint-of', doi: '10.1016/j.cell.2024.01.001' }] },
          }],
        };
      }
      return { status: 'empty', diagnostics: [{ provider: 'crossref', status: 'empty', query: params.query, hit_count: 0, relevant_count: 0, successful: true }], results: [] };
    },
  });

  const batchOut = await rt.review({
    audit_mode: 'batch_citations',
    source_format: 'markdown',
    draft: '1. https://doi.org/10.1038/fabricated-99999\n2. https://doi.org/10.1101/2023.05.01.539001',
  }, { ownerId: 'owner-a' });
  assert.equal(batchOut.ok, true);
  assert.equal(paidCalls.length, 0, 'batch_citations must use open bibliographic providers only');
  assert.equal(batchOut.items[0].status, 'unverified', 'unrelated hits[0] must NEVER verify fabricated DOI');
  assert.equal(batchOut.items[1].status, 'preprint_superseded');
  assert.equal(batchOut.items[1].canonical.doi, '10.1016/j.cell.2024.01.001');

  // Verify open-source search quota was NOT burned by batch audit
  const searchAfter = await rt.search({ query: 'normal user question', depth: 'standard' }, { ownerId: 'owner-a' });
  assert.equal(paidCalls.length, 1, 'real user bear_search must still have its primary Bohr quota');
  assert.equal(searchAfter.session_context.auto_bohr_remaining_in_turn, 0);

  // 3. Cancellation must fail cleanly
  const ac = new AbortController();
  ac.abort();
  const cancelledOut = await rt.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1371/journal.pone.0072457' }, { signal: ac.signal });
  assert.equal(cancelledOut.ok, false);
  assert.equal(cancelledOut.status, 'cancelled');

  // 4. 28 BibTeX entries + quoted braces + key deduplication + <= 7400B byte budget
  const bigBib = [
    '@inproceedings{smith.2020, title = "Study of {A} } B", author = {Smith, A.}, booktitle = {NeurIPS}, year = {2020}, pages = {1--10}, doi = {10.0001/fake1}}',
    '@article{smith2020, title = {Another Study}, author = {Smith, B.}, year = {2020}, doi = {10.0001/fake2}}',
    ...Array.from({ length: 26 }, (_, i) => `@article{k${i + 3}, title = {Title ${i} ${'word '.repeat(12)}}, author = {Author${i}, X.}, year = {2022}, doi = {10.0001/fake${i + 3}}}`),
  ].join('\n');
  const bigRes = await auditManuscriptCitations({ draft: bigBib, lookupPaper: async () => ({ hit: null }) });
  assert.equal(bigRes.ok, true);
  assert.equal(bigRes.summary.total, 25);
  assert.equal(bigRes.summary.detected_total, 28);
  assert.equal(bigRes.summary.truncated_entries, 3);
  assert.ok(Buffer.byteLength(JSON.stringify(bigRes)) <= 7400, `batch audit exceeded 7400 bytes: ${Buffer.byteLength(JSON.stringify(bigRes))}`);
});

test('[P1.2 & P1.3] 雷达精准过滤 Last-First 作者与无关反方词、生成合法 unified_diff 并在 DSH 拦截非用户稿句', async () => {
  const sessionHits = [
    {
      title: 'Total protein analysis as a reliable loading control for Western blotting',
      authors: ['Eaton, S. L.'],
      year: 2013,
      venue: 'PLoS ONE',
      doi: '10.1371/journal.pone.0072457',
      study_signals: { study_type: 'replication' },
    },
    {
      title: 'Negative electrode materials for lithium-ion batteries',
      authors: ['Lee, J.'],
      year: 2022,
      venue: 'Battery Tech',
      doi: '10.1000/battery-neg',
      summary: 'High oxygen saturation and Gram-negative stability were noted.',
      study_signals: { study_type: 'primary_experimental' },
    },
    {
      title: 'GAPDH poor loading control due to signal saturation in Western blotting',
      authors: ['Kirshner, Z. Z.', 'Gibbs, R. B.'],
      year: 2018,
      venue: 'Molecular and Cellular Endocrinology',
      doi: '10.1016/j.mce.2018.01.015',
      summary: 'GAPDH failed to stay linear above 15 ug/lane due to signal saturation.',
      study_signals: { study_type: 'primary_experimental' },
    },
  ];
  const draft = 'Eaton (2013) examined sleep and GAPDH Western blotting loading control performance.';
  const autoClues = resolveRelatedClues(draft, undefined, sessionHits);
  assert.equal(autoClues.length, 1);
  assert.equal(autoClues[0].doi, '10.1016/j.mce.2018.01.015', 'must skip cited Eaton, S.L. (2013) and off-topic Lee/Negative electrode');

  const explicitClues = resolveRelatedClues(draft, [
    { doi_or_url: '10.9999/not-in-session', kind: 'counter', note: 'fake' },
    { doi_or_url: '10.1016/j.mce.2018.01.015', kind: 'counter', note: '未引用反例：GAPDH 在 15 ug 以上即饱和。' },
  ], sessionHits);
  assert.equal(explicitClues.length, 1);
  assert.equal(explicitClues[0].doi, '10.1016/j.mce.2018.01.015');

  const patch = buildPatchPreview(draft, [{
    original: draft,
    at: 0,
    decision: 'revise',
    revision: 'Eaton (2013) evaluated total protein stain across 1-40 ug.',
  }]);
  assert.equal(patch.changed_sentences, 1);
  assert.ok(patch.unified_diff.startsWith('--- a/draft.txt\n+++ b/draft.txt\n@@ -1,1 +1,1 @@'));
  assert.ok(patch.unified_diff.includes('-' + draft));
  assert.ok(patch.unified_diff.includes('+Eaton (2013) evaluated total protein stain'));

  const rt = createCrossCheckRuntime({ rawConfig: { retrieval: { tier: 'keyless' } } });
  const blocked = rt.review({ audit_mode: 'batch_citations', draft: 'not sent by user' }, {
    sessionMessages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'unrelated prompt' }] }],
  });
  assert.equal(blocked.ok, false);
});

test('[P1 前端] review.js 支持同稿刷新去重、无链接 BibTeX 复制与多卡导出', async () => {
  const clientSrc = await readFile(join(ROOT, 'plugin/client/review.js'), 'utf8');
  let registeredDef;
  const context = {
    window: {
      __ModuleLoader__: { load: def => { registeredDef = def; } },
    },
  };
  vm.runInNewContext(clientSrc, context);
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

  const turn = { id: 't1' };
  const fakeTurnObj = {
    kind: 'tool-call',
    data: {
      root: {
        kind: 'tool-result',
        isError: false,
        name: 'bear_review',
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            format: 'crosscheck.batch_audit.v1',
            id: 'batch1',
            source_format: 'bibtex',
            summary: { total: 1, verified: 1, issues: 0 },
            items: [{ key: 'k1', status: 'verified', reason: '一致', canonical: null, corrected_bibtex: '@article{k1, year={2024}}' }],
            corrected_bibtex: '@article{k1, year={2024}}',
          }),
        }],
        subCalls: [
          {
            kind: 'tool-result',
            isError: false,
            name: 'bear_review',
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                format: 'crosscheck.review.v1',
                id: 'rev1',
                draft: 'Same draft.',
                items: [{ original: 'Same draft.', at: 0, decision: 'keep', reason: '', revision: 'Same draft.', evidence: [] }],
              }),
            }],
          },
          {
            kind: 'tool-result',
            isError: false,
            name: 'bear_review',
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                format: 'crosscheck.review.v1',
                id: 'rev2',
                draft: 'Same draft.',
                done: true,
                items: [{ original: 'Same draft.', at: 0, decision: 'keep', reason: '', revision: 'Same draft.', evidence: [] }],
                related_clues: [{ kind: 'counter', title: 'Updated Counter Paper', year: 2024, venue: 'Nature', url: 'https://doi.org/10.1038/demo', note: 'Opposite result' }],
                deep_review_handoff: 'bear-counter / bear-review',
              }),
            }],
          },
        ],
      },
    },
  };
  const fakeSnapshot = {
    locations: { getTurn: () => ['k1'] },
    nodes: new Map([['k1', fakeTurnObj]]),
  };
  const renderMock = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(renderMock);
    if (typeof node.type === 'function') return renderMock(node.type(node.props));
    return { ...node, children: (node.children || []).map(renderMock) };
  };
  const tree = renderMock(Tail({
    turn: { turn },
    open: () => {},
    sessionId: 's1',
    useChat: select => select(fakeSnapshot),
  }));
  const textOut = JSON.stringify(tree);
  assert.ok(textOut.includes('导出本轮全部核对记录（2 组）'), 'updated sentence card for same draft should replace stale rev1, leaving 2 groups');
  assert.ok(textOut.includes('复制单条 BibTeX'), 'single BibTeX copy button must show even without URL');
  assert.ok(textOut.includes('Updated Counter Paper'), 'latest card clues must replace stale card');
  assert.ok(textOut.includes('bear-counter / bear-review'));
});

test('[P1 Round-3 反例闭环] 姓氏去首名、多ID严验、隐私不漏正文、25条已解析<=7400B、LaTeX/SICI/BibTeX与git apply校验', async () => {
  const { execFileSync } = await import('node:child_process');

  // 1. John Smith (2024) must NOT match John Jones (2024); multi-ID entry must not let PMID overwrite wrong DOI
  const bibIds = `
@article{smithOnly,
  author = {John Smith},
  title = {Pilot assay},
  year = {2024}
}
@article{multiIdMismatch,
  doi = {10.1101/wrong.preprint},
  pmid = {999999},
  title = {Target paper}
}
@inproceedings{prot2024,
  author = {Smith, A.},
  title = {{DNA} repair and {CRISPR} benchmarking},
  booktitle = {ICML},
  year = {2024},
  number = {3},
  publisher = {PMLR},
  doi = {10.1000/prot}
}`;
  const resIds = await auditManuscriptCitations({
    draft: bibIds,
    lookupPaper: async entry => {
      if (entry.key === 'smithOnly') {
        return { hit: { title: 'Pilot assay', authors: ['John Jones'], year: 2024, venue: 'J Test', doi: '10.1000/jones' } };
      }
      if (entry.key === 'multiIdMismatch') {
        return { hit: { title: 'Target paper', authors: ['A. Author'], year: 2024, doi: '10.1000/other', identifiers: { doi: '10.1000/other', pmid: '999999' } } };
      }
      return { hit: { title: 'DNA repair and CRISPR benchmarking', authors: ['A. Smith'], year: 2024, venue: 'ICML', doi: '10.1000/prot' } };
    },
  });
  assert.equal(resIds.items[0].status, 'unverified', 'John Smith must not match John Jones via first name');
  assert.equal(resIds.items[1].status, 'unverified', 'PMID match must not override mismatched preprint DOI');
  assert.equal(resIds.items[2].status, 'verified');
  assert.ok(resIds.items[2].corrected_bibtex.includes('@inproceedings{prot2024,'));
  assert.ok(resIds.items[2].corrected_bibtex.includes('{DNA} repair and {CRISPR} benchmarking'));
  assert.ok(resIds.items[2].corrected_bibtex.includes('number = {3},'));
  assert.ok(resIds.items[2].corrected_bibtex.includes('publisher = {PMLR},'));

  // 2. Markdown prose privacy + CJK punctuation boundary + multi-sentence prose with bare DOI must NOT false title_mismatch
  const seenLookups = [];
  const mdEdge = [
    '1. Smith et al. (2025). Our unpublished pilot cohort has a secret outcome.',
    '详见 10.1371/journal.pone.0072457。后面的未发表中文研究内容不能外发',
    'As shown in our previous experiments (see Section 2.1). A detailed comparison with the published benchmark is shown in 10.1016/j.mce.2018.01.015.',
  ].join('\n');
  const mdOut = await auditManuscriptCitations({
    draft: mdEdge,
    sourceFormat: 'markdown',
    lookupPaper: async entry => {
      seenLookups.push(entry);
      if (entry.doi === '10.1371/journal.pone.0072457') return { hit: { title: 'Total protein analysis', authors: ['Eaton'], year: 2013, doi: '10.1371/journal.pone.0072457' } };
      if (entry.doi === '10.1016/j.mce.2018.01.015') return { hit: { title: 'Use of the REVERT total protein stain', authors: ['Kirshner'], year: 2018, doi: '10.1016/j.mce.2018.01.015' } };
      return { hit: null };
    },
  });
  assert.equal(seenLookups.length, 2, 'ID-less numbered prose line must NOT query external lookup');
  assert.equal(seenLookups[0].doi, '10.1371/journal.pone.0072457', 'Chinese period must terminate DOI cleanly');
  assert.equal(mdOut.items[0].status, 'unverified');
  assert.equal(mdOut.items[1].status, 'verified');
  assert.equal(mdOut.items[2].status, 'verified', 'prose before bare DOI must not infer fake title and cause title_mismatch');

  // 3. Mixed LaTeX inline DOI/PMID outside \bibitem + SICI <> DOI
  const texInline = 'We compare \\cite{k1} and inline doi:10.1002/(SICI)1097-4644(20000101)76:1<1::AID-JCB1>3.0.CO;2-2 plus PMID: 29396126.\n\\bibitem{k1} Eaton (2013). doi:10.1371/journal.pone.0072457';
  const texParsed = parseManuscriptCitations(texInline, 'latex');
  assert.ok(texParsed.some(e => e.doi === '10.1002/(SICI)1097-4644(20000101)76:1<1::AID-JCB1>3.0.CO;2-2'));
  assert.ok(texParsed.some(e => e.pmid === '29396126'));

  // 4. 25 RESOLVED canonical entries must stay <= 7400 bytes
  const resolvedBib25 = Array.from({ length: 25 }, (_, i) =>
    `@article{res${i + 1}, author = {Writer${i}, A.}, title = {Long Benchmark Study Number ${i + 1} Comparing Multiple Conditions}, journal = {Journal of Experimental Benchmarking}, year = {2023}, doi = {10.1000/res-${i + 1}}}`
  ).join('\n');
  const resolvedOut = await auditManuscriptCitations({
    draft: resolvedBib25,
    lookupPaper: async entry => ({
      hit: {
        title: `${entry.title} Extended Subtitle Information`,
        authors: [entry.author, 'Coauthor, B.', 'Third, C.'],
        year: 2023,
        venue: 'Journal of Experimental Benchmarking',
        doi: entry.doi,
      },
    }),
  });
  assert.equal(resolvedOut.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(resolvedOut)) <= 7400, `25 resolved entries exceeded 7400 bytes: ${Buffer.byteLength(JSON.stringify(resolvedOut))}`);

  // 5. Hard batch timeout aborts slow lookups cleanly -> status: 'partial'
  const slowOut = await auditManuscriptCitations({
    draft: '1. doi:10.1000/slow1\n2. doi:10.1000/slow2',
    timeoutMs: 500,
    concurrency: 1,
    lookupPaper: async (_entry, { signal }) => {
      await new Promise((_res, rej) => {
        signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
      });
      return { hit: null };
    },
  });
  assert.equal(slowOut.ok, true);
  assert.equal(slowOut.status, 'partial');

  // 6. Runtime guards: openOnly respects disabled open providers + preprint fallback guards author/year + preserves upgrade in cache
  const openDisabledRt = createCrossCheckRuntime({
    rawConfig: {
      retrieval: {
        tier: 'paid',
        disable: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'openaire', 'datacite', 'hal', 'clinicaltrials_v2', 'pubchem_chembl', 'ietf', 'worldbank', 'google_patents', 'mediawiki_seed'],
        credentials: { bohrium: 'BEAR_BOHRIUM_ACCESS_KEY' },
      },
    },
    resolveCredential: async () => 'ak-x',
    federatedSearch: async () => { throw new Error('must not query any provider when all open sources disabled'); },
  });
  const emptyDisabled = await openDisabledRt.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1000/abc' });
  assert.equal(emptyDisabled.items[0].status, 'unverified');

  const ppState = await mkdtemp(join(tmpdir(), 'p1-pp-'));
  try {
  let ppCalls = 0;
  const ppRt = createCrossCheckRuntime({
    stateDir: ppState,
    rawConfig: { retrieval: { tier: 'keyless' } },
    federatedSearch: async params => {
      ppCalls++;
      if (String(params.query).includes('10.1101/2024.03.04.583000')) {
        return {
          status: 'completed',
          diagnostics: [{ provider: 'crossref', successful: true }],
          results: [{
            title: 'Measuring circadian rhythms in human populations',
            doi: '10.1101/2024.03.04.583000',
            authors: ['John Smith'],
            year: 2024,
            venue: 'bioRxiv',
            summary: 'Circadian rhythm longitudinal measurement across adult participants with repeated salivary biomarkers and actigraphy monitoring.',
            canonical_url: 'https://doi.org/10.1101/2024.03.04.583000',
            citable: true,
            identifiers: { doi: '10.1101/2024.03.04.583000' },
            structured_fields: { is_preprint: true },
          }],
        };
      }
      return {
        status: 'completed',
        diagnostics: [{ provider: 'crossref', successful: true }],
        results: [
          { title: 'Measuring circadian rhythms in human populations', authors: ['Ann Liu'], year: 2002, venue: 'Old Journal', doi: '10.1234/wrong-old', canonical_url: 'https://doi.org/10.1234/wrong-old', citable: true, identifiers: { doi: '10.1234/wrong-old' }, structured_fields: { is_preprint: false } },
          { title: 'Measuring circadian rhythms in human populations', authors: ['John Smith'], year: 2025, venue: 'Nature', doi: '10.1038/right-pub', summary: 'Published peer-reviewed circadian rhythm cohort results with full validation and regression analysis across all human groups.', canonical_url: 'https://doi.org/10.1038/right-pub', citable: true, identifiers: { doi: '10.1038/right-pub' }, structured_fields: { is_preprint: false } },
        ],
      };
    },
  });
  const ppFirst = await ppRt.review({ audit_mode: 'batch_citations', draft: '@article{x, doi={10.1101/2024.03.04.583000}}' }, { ownerId: 'pp1' });
  const callsAfterFirst = ppCalls;
  const ppSecond = await ppRt.review({ audit_mode: 'batch_citations', draft: '@article{x, doi={10.1101/2024.03.04.583000}}' }, { ownerId: 'pp1' });
  assert.equal(ppFirst.items[0].status, 'preprint_superseded');
  assert.equal(ppFirst.items[0].canonical.doi, '10.1038/right-pub', 'must skip wrong-author 2002 hit and match author/year');
  assert.equal(ppSecond.items[0].status, 'preprint_superseded', 'repeat audit must preserve upgraded cache entry');
  assert.equal(ppCalls, callsAfterFirst, 'repeat audit must reuse cache with zero extra federatedSearch calls');
  } finally {
    await rm(ppState, { recursive: true, force: true });
  }

  // 7. Radar Évrard Unicode diacritic & AI vs ML empty topic guard + git apply --numstat check
  const radarHits = [{
    title: 'Comprehensive study by Evrard et al.',
    authors: ['L. Évrard'],
    year: 2021,
    doi: '10.1000/evrard',
    study_signals: { study_type: 'replication' },
  }, {
    title: 'Negative electrode materials for batteries',
    authors: ['J. Doe'],
    year: 2023,
    doi: '10.1000/battery',
    summary: 'poor loading control and signal saturation',
    study_signals: { study_type: 'primary_experimental' },
  }];
  assert.equal(resolveRelatedClues('Evrard (2021) AI vs ML benchmark.', undefined, radarHits).length, 0, 'must exclude Évrard and skip off-topic battery clue');

  const patchRes = buildPatchPreview('Line one.\nLine two.', [{ original: 'Line one.', at: 0, decision: 'revise', revision: 'Line 1.' }]);
  const numstatOut = execFileSync('git', ['apply', '--numstat', '-'], { input: patchRes.unified_diff, encoding: 'utf8' });
  assert.ok(numstatOut.includes('draft.txt'));
});

test('[P1 Round-4 复核反例全闭环]', async () => {
  const { execFileSync } = await import('node:child_process');
  const { writeFile } = await import('node:fs/promises');
  const { PassThrough } = await import('node:stream');
  const { createMcpServer } = await import('../mcp/server.mjs');
  const { surnameTokens } = await import('../plugin/manuscript-audit.mjs');

  // 1. P0-1: Native federatedSearch + globalThis.fetch stub -> 0 requests when all open disabled, Crossref-only when only crossref enabled
  const origFetch = globalThis.fetch;
  const fetchedUrls = [];
  const stateP0 = await mkdtemp(join(tmpdir(), 'p1-r4-p0-'));
  try {
    globalThis.fetch = async url => {
      fetchedUrls.push(String(url));
      if (String(url).includes('api.crossref.org/works/')) {
        return new Response(JSON.stringify({
          message: {
            DOI: '10.1000/only-cr',
            title: ['Crossref Only Record Without Abstract'],
            author: [{ given: 'Jane', family: 'Doe' }],
            issued: { 'date-parts': [[2024]] },
            'container-title': ['Journal X'],
            type: 'journal-article',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (String(url).includes('api.crossref.org/works')) {
        return new Response(JSON.stringify({
          message: {
            items: [{
              DOI: '10.1000/only-cr',
              title: ['Crossref Only Record Without Abstract'],
              author: [{ given: 'Jane', family: 'Doe' }],
              issued: { 'date-parts': [[2024]] },
              'container-title': ['Journal X'],
              type: 'journal-article',
            }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected external URL queried: ${url}`);
    };
    const allOpenOff = createCrossCheckRuntime({
      stateDir: stateP0,
      rawConfig: {
        retrieval: {
          tier: 'keyless',
          disable: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'openaire', 'datacite', 'hal', 'clinicaltrials_v2', 'pubchem_chembl', 'ietf', 'worldbank', 'google_patents', 'mediawiki_seed'],
        },
      },
    });
    const offRes = await allOpenOff.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1000/check' });
    assert.equal(offRes.items[0].status, 'unverified');
    assert.equal(fetchedUrls.length, 0, 'all open disabled must make zero HTTP calls even on native runtime');

    const crOnly = createCrossCheckRuntime({
      stateDir: stateP0,
      rawConfig: {
        retrieval: {
          tier: 'keyless',
          disable: ['openalex', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'openaire', 'datacite', 'hal', 'clinicaltrials_v2', 'pubchem_chembl', 'ietf', 'worldbank', 'google_patents', 'mediawiki_seed'],
        },
      },
    });
    const crRes = await crOnly.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1000/only-cr' });
    assert.equal(crRes.items[0].status, 'verified');
    assert.ok(fetchedUrls.length > 0 && fetchedUrls.every(u => u.includes('api.crossref.org')), `crossref-only must not hit OpenAlex/EuropePMC: ${JSON.stringify(fetchedUrls)}`);

    // P1-1 Handle API 404 + responseCode 100 -> fabricated_doi; 404 + 1 -> unverified; 500 -> unverified
    fetchedUrls.length = 0;
    let handleMode = 'code100';
    globalThis.fetch = async url => {
      fetchedUrls.push(String(url));
      if (String(url).includes('api.crossref.org')) return new Response('{}', { status: 404 });
      if (String(url).includes('doi.org/api/handles/')) {
        if (handleMode === 'code100') return new Response(JSON.stringify({ responseCode: 100 }), { status: 404 });
        if (handleMode === 'code1') return new Response(JSON.stringify({ responseCode: 1 }), { status: 200 });
        return new Response('err', { status: 500 });
      }
      throw new Error(`unexpected URL: ${url}`);
    };
    const hFab = await crOnly.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1000/no-such-doi-100' }, { ownerId: 'h1' });
    assert.equal(hFab.items[0].status, 'fabricated_doi', 'DOI Handle API HTTP 404 + responseCode 100 must yield fabricated_doi');
    handleMode = 'code1';
    const hUnv1 = await crOnly.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1000/valid-handle-1' }, { ownerId: 'h2' });
    assert.equal(hUnv1.items[0].status, 'unverified');
    handleMode = 'err500';
    const hUnv5 = await crOnly.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1000/handle-500' }, { ownerId: 'h3' });
    assert.equal(hUnv5.items[0].status, 'unverified');
  } finally {
    globalThis.fetch = origFetch;
    await rm(stateP0, { recursive: true, force: true });
  }

  // 2. P0-2: LaTeX undefined cite keys & footnotes must never leak into external lookup
  const texSecret = [
    '\\cite{10.1000/privateKey}',
    'Confirmed here 10.1000/ref\\cite{secretKey} and elsewhere 10.1000/ref\\footnote{PrivateOutcome}.',
  ].join('\n');
  const texQueries = [];
  const texPrivacyOut = await auditManuscriptCitations({
    draft: texSecret,
    sourceFormat: 'latex',
    lookupPaper: async entry => {
      texQueries.push(entry);
      return { hit: { title: 'Clean Reference Paper', authors: ['Jane Doe'], year: 2024, doi: '10.1000/ref', venue: 'Nature' } };
    },
  });
  assert.deepEqual(texQueries.map(e => e.doi), ['10.1000/ref'], 'must query only sanitized 10.1000/ref and leak zero cite keys/footnotes');
  assert.ok(texPrivacyOut.items.every(i => i.status === 'verified' || i.status === 'unverified'));

  // 3. P1-1 multi-ID verification & Crossref doi+pmid coexistence + P1-2 "Smith et al." surname
  assert.deepEqual(surnameTokens('Smith et al.'), ['smith']);
  const multiCheck = await auditManuscriptCitations({
    draft: [
      '@article{badPrePmid, doi = {10.1101/wrong.preprint}, pmid = {999999}}',
      '@article{badArxivWithDoi, doi = {10.1000/real-doi}, eprint = {2401.99999}, archivePrefix = {arXiv}}',
      '@article{realDoiPmid, author = {John Smith}, doi = {10.1000/real-doi}, pmid = {123456}, year = {2024}}',
    ].join('\n'),
    lookupPaper: async entry => {
      if (entry.key === 'badPrePmid') {
        return { hit: { title: 'Target', authors: ['A. Author'], year: 2024, venue: 'Nature', doi: '10.1038/other', identifiers: { doi: '10.1038/other', pmid: '999999' } } };
      }
      return { hit: { title: 'Circadian Study', authors: ['John Smith'], year: 2024, venue: 'Nature', doi: '10.1000/real-doi' } };
    },
  });
  assert.equal(multiCheck.items[0].status, 'unverified', 'bad preprint DOI + matching PMID must NOT claim preprint_superseded');
  assert.equal(multiCheck.items[1].status, 'unverified', 'valid DOI + missing/mismatched arXiv on hit must stay unverified');
  assert.equal(multiCheck.items[2].status, 'verified', 'real DOI + PMID against Crossref hit lacking pmid must verify cleanly');
  const smithEtAlOut = await auditManuscriptCitations({
    draft: '1. Smith et al. (2024). doi:10.1000/real-doi',
    lookupPaper: async () => ({ hit: { title: 'Circadian Study', authors: ['John Smith'], year: 2024, venue: 'Nature', doi: '10.1000/real-doi' } }),
  });
  assert.equal(smithEtAlOut.items[0].status, 'verified', 'Smith et al. must match author John Smith');

  // 4. P1-3: preprint upgrade rejects missing authors/year + pre-cached citable preprint still upgrades on rt.review + empty-venue related_versions clears year
  const ppEdgeState = await mkdtemp(join(tmpdir(), 'p1-r4-pp-'));
  try {
    let ppSearchCount = 0;
    const ppEdgeRt = createCrossCheckRuntime({
      stateDir: ppEdgeState,
      rawConfig: { retrieval: { tier: 'keyless' } },
      federatedSearch: async params => {
        ppSearchCount++;
        if (String(params.query).includes('10.1101/2024.01.01.111111') || String(params.query).includes('Precached')) {
          if (params.exact_title) {
            return {
              status: 'completed',
              diagnostics: [{ provider: 'crossref', successful: true }],
              results: [
                { title: 'Precached preprint topic', venue: 'Journal NoMeta', doi: '10.1038/no-author-no-year', citable: true, identifiers: { doi: '10.1038/no-author-no-year' }, structured_fields: { is_preprint: false } },
                { title: 'Precached preprint topic', authors: ['John Smith'], year: 2025, venue: 'Science', doi: '10.1126/valid-pub', summary: 'Published Science validation cohort with complete demographic baseline and primary outcome tables across randomized participants.', citable: true, identifiers: { doi: '10.1126/valid-pub' }, structured_fields: { is_preprint: false } },
              ],
            };
          }
          return {
            status: 'completed',
            diagnostics: [{ provider: 'crossref', successful: true }],
            results: [{
              title: 'Precached preprint topic',
              doi: '10.1101/2024.01.01.111111',
              authors: ['John Smith'],
              year: 2024,
              venue: 'bioRxiv',
              summary: 'Initial bioRxiv preprint describing precached circadian topic, longitudinal experimental methodology, cohort allocation, and baseline biomarkers in detail.',
              citable: true,
              canonical_url: 'https://doi.org/10.1101/2024.01.01.111111',
              identifiers: { doi: '10.1101/2024.01.01.111111' },
              structured_fields: { is_preprint: true },
            }],
          };
        }
        return {
          status: 'completed',
          diagnostics: [{ provider: 'crossref', successful: true }],
          results: [{
            title: 'Only Missing Meta Candidate',
            doi: '10.1101/2024.02.02.222222',
            authors: ['Alice Lee'],
            year: 2024,
            venue: 'bioRxiv',
            citable: true,
            canonical_url: 'https://doi.org/10.1101/2024.02.02.222222',
            identifiers: { doi: '10.1101/2024.02.02.222222' },
            structured_fields: { is_preprint: true },
          }],
        };
      },
    });
    await ppEdgeRt.search({ query: '10.1101/2024.01.01.111111', depth: 'quick' }, { ownerId: 'pre' });
    const beforeSecond = ppSearchCount;
    const upgraded = await ppEdgeRt.review({ audit_mode: 'batch_citations', draft: '@article{p, doi={10.1101/2024.01.01.111111}}' }, { ownerId: 'pre' });
    assert.equal(upgraded.items[0].status, 'preprint_superseded');
    assert.equal(upgraded.items[0].canonical.doi, '10.1126/valid-pub', 'must skip author/year-less candidate and upgrade pre-cached preprint');
    const afterUpgrade = ppSearchCount;
    assert.equal(afterUpgrade, beforeSecond + 1, 'should reuse cached preprint hit and run only formal-version search');
    await ppEdgeRt.review({ audit_mode: 'batch_citations', draft: '@article{p, doi={10.1101/2024.01.01.111111}}' }, { ownerId: 'pre' });
    assert.equal(ppSearchCount, afterUpgrade, 'repeat audit must make 0 additional searches');
  } finally {
    await rm(ppEdgeState, { recursive: true, force: true });
  }

  const relEmptyVenue = await auditManuscriptCitations({
    draft: '1. doi:10.1101/2024.09.09.999999',
    lookupPaper: async () => ({
      hit: {
        title: 'Posted Content Preprint',
        authors: ['Jane Doe'],
        year: 2024,
        venue: '',
        doi: '10.1101/2024.09.09.999999',
        structured_fields: { is_preprint: true, related_versions: [{ kind: 'is-preprint-of', doi: '10.1038/final-rel' }] },
      },
    }),
  });
  assert.equal(relEmptyVenue.items[0].status, 'preprint_superseded');
  assert.equal(relEmptyVenue.items[0].canonical.year, null, 'must clear preprint year even when Crossref posted-content venue is empty');

  // 5. P1-4: runtime.review forwards budget signal + hung lookup ignoring signal still times out immediately at timeoutMs
  let observedSignal = null;
  const sigRt = createCrossCheckRuntime({
    rawConfig: { retrieval: { tier: 'keyless' } },
    federatedSearch: async (_params, opts) => {
      observedSignal = opts?.signal ?? null;
      return { status: 'completed', diagnostics: [{ provider: 'crossref', successful: true }], results: [] };
    },
  });
  await sigRt.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1038/s41586-024-00001-1' });
  assert.ok(observedSignal instanceof AbortSignal, 'runtime.review must forward budget AbortSignal into federatedSearch');

  const t0 = Date.now();
  const hungOut = await auditManuscriptCitations({
    draft: '1. doi:10.1000/hung1',
    timeoutMs: 500,
    lookupPaper: () => new Promise(() => {}),
  });
  const elapsed = Date.now() - t0;
  assert.equal(hungOut.status, 'partial');
  assert.ok(elapsed < 750, `hung lookup ignoring signal took ${elapsed}ms (expected < 750ms)`);

  // 6. P1-5: 25 super-long items + omitted_for_size + MCP content[0].text & compact audit JSON must BOTH stay <= 7400 bytes
  const huge25 = Array.from({ length: 25 }, (_, i) =>
    `@article{big${i + 1}, author={Longsurname${i}, A.}, title={Extremely Comprehensive Multi-Center Longitudinal Validation Study Number ${i + 1} Across Diverse Cohorts}, journal={International Journal of Extremely Verbose Experimental Benchmarking}, year={2024}, doi={10.1000/big-study-identifier-${i + 1}}}`
  ).join('\n');
  const mcpRt = {
    search: async () => ({}),
    read: async () => ({}),
    review: async args => auditManuscriptCitations({
      draft: args.draft,
      lookupPaper: async entry => ({
        hit: {
          title: `${entry.title} Extended Canonical Subtitle`,
          authors: [entry.author, 'Second, B.', 'Third, C.'],
          year: 2024,
          venue: 'International Journal of Extremely Verbose Experimental Benchmarking',
          doi: entry.doi,
          url: `https://doi.org/${entry.doi}`,
        },
      }),
    }),
    dispose: () => {},
  };
  const mcpIn = new PassThrough();
  const mcpOut = new PassThrough();
  const chunks = [];
  mcpOut.on('data', c => chunks.push(c.toString('utf8')));
  const srv = createMcpServer({ runtime: mcpRt, input: mcpIn, output: mcpOut });
  mcpIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'bear_review', arguments: { audit_mode: 'batch_citations', draft: huge25 } } })}\n`);
  await new Promise(r => setTimeout(r, 80));
  srv.close();
  const rpcReply = JSON.parse(chunks.join('').trim());
  const replyText = rpcReply.result.content[0].text;
  const parsedReply = JSON.parse(replyText);
  assert.ok(Buffer.byteLength(replyText) <= 7400, `MCP reply text exceeded 7400B: ${Buffer.byteLength(replyText)}`);
  assert.ok(Buffer.byteLength(JSON.stringify(parsedReply)) <= 7400, `compact audit JSON exceeded 7400B: ${Buffer.byteLength(JSON.stringify(parsedReply))}`);

  // 7. P2: buildPatchPreview on multi-line LF and CRLF drafts ending with trailing newline passes real git apply --check
  const patchDir = await mkdtemp(join(tmpdir(), 'p1-r4-patch-'));
  try {
    const trailingDraft = 'Line one.\nLine two.\nLine three.\n';
    await writeFile(join(patchDir, 'draft.txt'), trailingDraft, 'utf8');
    execFileSync('git', ['init', '-q'], { cwd: patchDir });
    const diffRes = buildPatchPreview(trailingDraft, [{ original: 'Line two.', at: 10, decision: 'revise', revision: 'Line two revised.' }]);
    execFileSync('git', ['apply', '--check', '-'], { cwd: patchDir, input: diffRes.unified_diff, encoding: 'utf8' });

    const crlfDraft = 'Line one.\r\nLine two.\r\nLine three.\r\n';
    await writeFile(join(patchDir, 'draft.txt'), crlfDraft, 'utf8');
    const crlfDiff = buildPatchPreview(crlfDraft, [{ original: 'Line two.', at: 11, decision: 'revise', revision: 'Line two revised.' }]);
    execFileSync('git', ['apply', '--check', '-'], { cwd: patchDir, input: crlfDiff.unified_diff, encoding: 'utf8' });
  } finally {
    await rm(patchDir, { recursive: true, force: true });
  }
});

test('[P1 Round-5 边界回归闭环]', async () => {
  // 1. P0.1: enrich_oa: true with only crossref enabled makes 0 OpenAlex/NCBI/S2 calls; crossref+s2_lookup keeps S2 enrichment working
  const origFetch = globalThis.fetch;
  const oaUrls = [];
  const stateOa = await mkdtemp(join(tmpdir(), 'p1-r5-oa-'));
  try {
    globalThis.fetch = async url => {
      const u = String(url);
      oaUrls.push(u);
      if (u.includes('api.crossref.org/works')) {
        return new Response(JSON.stringify({
          message: {
            items: [{
              DOI: '10.1000/cr-no-abs',
              title: ['Crossref Partial Metadata Without Abstract'],
              author: [{ given: 'Jane', family: 'Doe' }],
              'container-title': ['Journal Y'],
              type: 'journal-article',
            }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('api.semanticscholar.org/graph/v1/paper/batch')) {
        return new Response(JSON.stringify([{
          paperId: 's2-1',
          externalIds: { DOI: '10.1000/cr-no-abs' },
          title: 'Crossref Partial Metadata Without Abstract',
          year: 2024,
          venue: 'Journal Y',
          abstract: 'Detailed Semantic Scholar abstract describing randomized controlled validation benchmark outcomes and methodology across cohorts.',
          authors: [{ name: 'Jane Doe' }],
          openAccessPdf: { url: 'https://example.org/paper.pdf' },
        }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const crOnlyRt = createCrossCheckRuntime({
      stateDir: stateOa,
      rawConfig: {
        retrieval: {
          tier: 'standard',
          credentials: { s2: 'BEAR_S2_KEY' },
          disable: ['openalex', 'ncbi_eutils', 'europe_pmc', 's2_lookup', 'arxiv', 'openaire', 'datacite', 'hal', 'clinicaltrials_v2', 'pubchem_chembl', 'ietf', 'worldbank', 'google_patents', 'mediawiki_seed'],
        },
      },
      resolveCredential: async name => (name === 'BEAR_S2_KEY' ? 's2-test-key' : ''),
    });
    await crOnlyRt.search({ query: '10.1000/cr-no-abs', depth: 'quick', enrich_oa: true });
    assert.ok(oaUrls.length > 0 && oaUrls.every(u => u.includes('api.crossref.org')), `enrich_oa with crossref-only leaked to non-allowed hosts: ${JSON.stringify(oaUrls)}`);

    oaUrls.length = 0;
    const crAndS2Rt = createCrossCheckRuntime({
      stateDir: stateOa,
      rawConfig: {
        retrieval: {
          tier: 'standard',
          credentials: { s2: 'BEAR_S2_KEY' },
          disable: ['openalex', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'openaire', 'datacite', 'hal', 'clinicaltrials_v2', 'pubchem_chembl', 'ietf', 'worldbank', 'google_patents', 'mediawiki_seed'],
        },
      },
      resolveCredential: async name => (name === 'BEAR_S2_KEY' ? 's2-test-key' : ''),
    });
    const crS2Res = await crAndS2Rt.search({ query: '10.1000/cr-no-abs', depth: 'quick', enrich_oa: true });
    assert.ok(oaUrls.some(u => u.includes('api.semanticscholar.org/graph/v1/paper/batch')), 's2_lookup must not regress when enabled');
    assert.equal(crS2Res.results[0].year, 2024);
  } finally {
    globalThis.fetch = origFetch;
    await rm(stateOa, { recursive: true, force: true });
  }

  // 2. P0.2: spaced \cite {..}, starred \citet*{..}, and \bibitem inline \cite / \footnote never leak
  const texLeakDraft = [
    '\\cite {10.1000/privateKey}',
    '\\citet*{10.1000/privateKey}',
    '\\bibitem{k1} 10.1000/ref\\cite{10.1000/privateKey}',
    '\\bibitem{k2} Smith et al. (2024). Public Review of Important Scientific Results\\footnote{PrivateOutcome}',
  ].join('\n');
  const outboundQueries = [];
  const leakRt = createCrossCheckRuntime({
    rawConfig: { retrieval: { tier: 'keyless' } },
    federatedSearch: async params => {
      outboundQueries.push(String(params.query));
      return {
        status: 'completed',
        diagnostics: [{ provider: 'crossref', successful: true }],
        results: [{ title: 'Clean Reference', authors: ['Jane Doe'], year: 2024, doi: '10.1000/ref', venue: 'Nature', citable: true, identifiers: { doi: '10.1000/ref' } }],
      };
    },
  });
  await leakRt.review({ audit_mode: 'batch_citations', source_format: 'latex', draft: texLeakDraft });
  assert.ok(!outboundQueries.some(q => /privateKey|PrivateOutcome/i.test(q)), `private LaTeX payload leaked into outbound queries: ${JSON.stringify(outboundQueries)}`);
  assert.deepEqual(outboundQueries.filter(q => q === '10.1000/ref'), ['10.1000/ref']);

  // 3. P1.1: Bad preprint DOI + matching PMID + matching title/author -> unverified; valid DOI + bogus arXiv -> unverified even without venue/preprint_arxiv
  const selfFulfillCheck = await auditManuscriptCitations({
    draft: [
      '@article{badPreWithTitle, author = {A. Author}, title = {Target paper longitudinal evaluation study}, doi = {10.1101/wrong.preprint}, pmid = {999999}}',
      '@article{doiWithBadArxiv, doi = {10.1000/plain-doi}, eprint = {2401.99999}, archivePrefix = {arXiv}}',
      '@article{preprintDoiBadArxiv, doi = {10.1101/2024.03.04.583000}, eprint = {2401.99999}, archivePrefix = {arXiv}}',
    ].join('\n'),
    lookupPaper: async entry => {
      if (entry.key === 'badPreWithTitle') {
        return { hit: { title: 'Target paper longitudinal evaluation study', authors: ['A. Author'], year: 2024, venue: 'Nature', doi: '10.1038/other', identifiers: { doi: '10.1038/other', pmid: '999999' } } };
      }
      if (entry.key === 'doiWithBadArxiv') {
        return { hit: { title: 'Plain DOI Record', authors: ['Jane Doe'], year: 2024, doi: '10.1000/plain-doi' } };
      }
      return { hit: { title: 'Circadian Study', authors: ['John Smith'], year: 2024, venue: 'bioRxiv', doi: '10.1101/2024.03.04.583000', published_doi: '10.1038/right-pub', publication_status: 'peer_reviewed' } };
    },
  });
  assert.equal(selfFulfillCheck.items[0].status, 'unverified');
  assert.equal(selfFulfillCheck.items[1].status, 'unverified');
  assert.equal(selfFulfillCheck.items[2].status, 'unverified');

  // Also test native runtime does NOT inject wantArxiv onto exactHit lacking identifiers.arxiv
  const arxivRt = createCrossCheckRuntime({
    rawConfig: { retrieval: { tier: 'keyless' } },
    federatedSearch: async () => ({
      status: 'completed',
      diagnostics: [{ provider: 'crossref', successful: true }],
      results: [{ title: 'Plain DOI Record', authors: ['Jane Doe'], year: 2024, doi: '10.1000/plain-doi', citable: true, identifiers: { doi: '10.1000/plain-doi' } }],
    }),
  });
  const arxivRuntimeOut = await arxivRt.review({ audit_mode: 'batch_citations', draft: '@article{x, doi={10.1000/plain-doi}, eprint={2401.99999}, archivePrefix={arXiv}}' });
  assert.equal(arxivRuntimeOut.items[0].status, 'unverified', 'runtime must not stamp claimed arXiv onto hit lacking identifiers.arxiv');

  // 4. P1.3: missing authors/year on preprint or candidate rejects unlinked upgrade; related_versions empty venue clears year/venue in BOTH canonical and corrected_bibtex
  const noMetaRt = createCrossCheckRuntime({
    rawConfig: { retrieval: { tier: 'keyless' } },
    federatedSearch: async params => {
      if (String(params.query).includes('10.1101/2024.05.05.555555')) {
        return {
          status: 'completed',
          diagnostics: [{ provider: 'crossref', successful: true }],
          results: [{ title: 'Timeless Preprint Without Meta', doi: '10.1101/2024.05.05.555555', venue: 'bioRxiv', citable: true, identifiers: { doi: '10.1101/2024.05.05.555555' }, structured_fields: { is_preprint: true } }],
        };
      }
      return {
        status: 'completed',
        diagnostics: [{ provider: 'crossref', successful: true }],
        results: [{ title: 'Timeless Preprint Without Meta', venue: 'Nature', doi: '10.1038/no-meta-pub', citable: true, identifiers: { doi: '10.1038/no-meta-pub' }, structured_fields: { is_preprint: false } }],
      };
    },
  });
  const noMetaOut = await noMetaRt.review({ audit_mode: 'batch_citations', draft: '@article{n, doi={10.1101/2024.05.05.555555}}' });
  assert.equal(noMetaOut.items[0].status, 'verified', 'must refuse unlinked title upgrade when authors/year missing');

  const relBibOut = await auditManuscriptCitations({
    draft: '@article{preKnown, journal={bioRxiv}, year={2024}, doi={10.1101/2024.09.09.999999}}',
    lookupPaper: async () => ({
      hit: {
        title: 'Posted Content Preprint',
        authors: ['Jane Doe'],
        year: 2024,
        venue: '',
        doi: '10.1101/2024.09.09.999999',
        structured_fields: { is_preprint: true, related_versions: [{ kind: 'is-preprint-of', doi: '10.1038/known' }] },
      },
    }),
  });
  assert.equal(relBibOut.items[0].status, 'preprint_superseded');
  assert.equal(relBibOut.items[0].canonical.year, null);
  assert.ok(!/journal\s*=\s*\{bioRxiv\}|year\s*=\s*\{2024\}/i.test(relBibOut.items[0].corrected_bibtex), `corrected_bibtex leaked preprint venue/year: ${relBibOut.items[0].corrected_bibtex}`);
});

test('[P1 Round-6 边界回归闭环]', async () => {
  // 1. P0.1: europe_pmc-only (ncbi_eutils disabled) + enrich_oa must NOT hit pmc.ncbi.nlm.nih.gov; S2 enrichment must NOT falsely add 'unpaywall' to sources_matched
  const origFetch = globalThis.fetch;
  const oaTraceUrls = [];
  const stateR6 = await mkdtemp(join(tmpdir(), 'p1-r6-'));
  try {
    globalThis.fetch = async url => {
      const u = String(url);
      oaTraceUrls.push(u);
      if (u.includes('ebi.ac.uk/europepmc/')) {
        return new Response(JSON.stringify({
          resultList: {
            result: [{
              pmid: '29396126',
              doi: '10.1000/epmc-only',
              title: 'Europe PMC Only Paper Without OA URL',
              authorString: 'Jane Doe.',
              pubYear: '2024',
              journalTitle: 'EPMC Journal',
            }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('api.semanticscholar.org/graph/v1/paper/batch')) {
        return new Response(JSON.stringify([{
          paperId: 's2-r6',
          externalIds: { DOI: '10.1000/epmc-only' },
          title: 'Europe PMC Only Paper Without OA URL',
          year: 2024,
          venue: 'EPMC Journal',
          abstract: 'Comprehensive cohort validation with randomized participant arms and complete statistical reporting across primary endpoints.',
          authors: [{ name: 'Jane Doe' }],
          openAccessPdf: { url: 'https://example.org/r6.pdf' },
        }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const epmcOnlyRt = createCrossCheckRuntime({
      stateDir: stateR6,
      rawConfig: {
        retrieval: {
          tier: 'keyless',
          disable: ['openalex', 'crossref', 'ncbi_eutils', 'arxiv', 'openaire', 'datacite', 'hal', 'clinicaltrials_v2', 'pubchem_chembl', 'ietf', 'worldbank', 'google_patents', 'mediawiki_seed'],
        },
      },
    });
    await epmcOnlyRt.search({ query: '10.1000/epmc-only', depth: 'quick', enrich_oa: true });
    assert.ok(!oaTraceUrls.some(u => u.includes('pmc.ncbi.nlm.nih.gov')), `europe_pmc-only must NOT hit NCBI idconv: ${JSON.stringify(oaTraceUrls)}`);

    oaTraceUrls.length = 0;
    const epmcS2Rt = createCrossCheckRuntime({
      stateDir: stateR6,
      rawConfig: {
        retrieval: {
          tier: 'standard',
          credentials: { s2: 'BEAR_S2_KEY' },
          disable: ['openalex', 'crossref', 'ncbi_eutils', 'arxiv', 'openaire', 'datacite', 'hal', 'clinicaltrials_v2', 'pubchem_chembl', 'ietf', 'worldbank', 'google_patents', 'mediawiki_seed'],
        },
      },
      resolveCredential: async n => (n === 'BEAR_S2_KEY' ? 's2-test-key' : ''),
    });
    const s2OnlyRes = await epmcS2Rt.search({ query: '10.1000/epmc-only', depth: 'quick', enrich_oa: true });
    assert.ok(!s2OnlyRes.results[0].sources_matched.includes('unpaywall'), `S2 OA enrichment must not falsely label unpaywall: ${JSON.stringify(s2OnlyRes.results[0].sources_matched)}`);
  } finally {
    globalThis.fetch = origFetch;
    await rm(stateR6, { recursive: true, force: true });
  }

  // 2. P0.2: deeply nested \footnote{\textbf{\emph{...}}} & auto-mode standalone \footnote{DOI} must never leak
  const r6Queries = [];
  const r6LeakRt = createCrossCheckRuntime({
    rawConfig: { retrieval: { tier: 'keyless' } },
    federatedSearch: async params => {
      r6Queries.push(String(params.query));
      return { status: 'completed', diagnostics: [{ provider: 'crossref', successful: true }], results: [] };
    },
  });
  await r6LeakRt.review({
    audit_mode: 'batch_citations',
    source_format: 'latex',
    draft: '\\bibitem{k} Smith et al. (2024). Public Review of Important Scientific Results\\footnote{\\textbf{\\emph{PrivateOutcome}}}',
  });
  await r6LeakRt.review({
    audit_mode: 'batch_citations',
    draft: 'Results\\footnote{10.1000/privateKey}',
  });
  assert.ok(!r6Queries.some(q => /PrivateOutcome|privateKey/i.test(q)), `nested/auto LaTeX footnote leaked into queries: ${JSON.stringify(r6Queries)}`);

  // 3. P1.1: related_versions only accepts explicit has-preprint links for preprint_superseded, rejecting is-translation-of / is-version-of
  const relWhitelist = await auditManuscriptCitations({
    draft: [
      '@article{trans, author = {A. Author}, title = {Target translation study}, doi = {10.1101/wrong.preprint}, pmid = {999999}}',
      '@article{ver, author = {A. Author}, title = {Target versioned study}, doi = {10.1101/wrong.preprint2}, pmid = {888888}}',
      '@article{hasPre, author = {A. Author}, title = {Target preprint study}, doi = {10.1101/real.preprint}, pmid = {777777}}',
    ].join('\n'),
    lookupPaper: async entry => {
      if (entry.key === 'trans') {
        return { hit: { title: 'Target translation study', authors: ['A. Author'], year: 2024, venue: 'Nature', doi: '10.1038/t1', identifiers: { doi: '10.1038/t1', pmid: '999999' }, structured_fields: { related_versions: [{ kind: 'is-translation-of', doi: '10.1101/wrong.preprint' }] } } };
      }
      if (entry.key === 'ver') {
        return { hit: { title: 'Target versioned study', authors: ['A. Author'], year: 2024, venue: 'Nature', doi: '10.1038/v1', identifiers: { doi: '10.1038/v1', pmid: '888888' }, structured_fields: { related_versions: [{ kind: 'is-version-of', doi: '10.1101/wrong.preprint2' }] } } };
      }
      return { hit: { title: 'Target preprint study', authors: ['A. Author'], year: 2024, venue: 'Nature', doi: '10.1038/p1', identifiers: { doi: '10.1038/p1', pmid: '777777' }, structured_fields: { related_versions: [{ kind: 'has-preprint', doi: '10.1101/real.preprint' }] } } };
    },
  });
  assert.equal(relWhitelist.items[0].status, 'unverified', 'is-translation-of must NOT match preprint_superseded');
  assert.equal(relWhitelist.items[1].status, 'unverified', 'is-version-of must NOT match preprint_superseded');
  assert.equal(relWhitelist.items[2].status, 'preprint_superseded', 'has-preprint MUST match preprint_superseded');
});

test('[P1 Round-7 注释与关联过滤闭环]', async () => {
  // 1. P0.2: LaTeX % comments before { and inside nested braces must not leak privateKey / PrivateOutcome
  const r7Queries = [];
  const r7LeakRt = createCrossCheckRuntime({
    rawConfig: { retrieval: { tier: 'keyless' } },
    federatedSearch: async params => {
      r7Queries.push(String(params.query));
      return { status: 'completed', diagnostics: [{ provider: 'crossref', successful: true }], results: [] };
    },
  });
  await r7LeakRt.review({
    audit_mode: 'batch_citations',
    draft: 'Results\\footnote%\n{10.1000/privateKey}',
  });
  await r7LeakRt.review({
    audit_mode: 'batch_citations',
    draft: 'Results\\footnote% \\bibitem{x}\n{10.1000/privateKey}',
  });
  await r7LeakRt.review({
    audit_mode: 'batch_citations',
    draft: '\\url{https://example.org/a%20b}\\footnote%added \\bibitem{x}\n{10.1000/privateKey}',
  });
  await r7LeakRt.review({
    audit_mode: 'batch_citations',
    draft: '\\bibitem{k} 10.1000/public % @article{x, doi={10.1000/privateKey}}',
  });
  await r7LeakRt.review({
    audit_mode: 'batch_citations',
    draft: '\\documentclass{article}\n\\begin{document}\n% 10.1000/privateKey\n\\end{document}',
  });
  await r7LeakRt.review({
    audit_mode: 'batch_citations',
    draft: '% \\documentclass{article}\n% \\begin{document}\n% 10.1000/privateKey\n% \\end{document}',
  });
  await r7LeakRt.review({
    audit_mode: 'batch_citations',
    source_format: 'latex',
    draft: '\\bibitem{k} Smith et al. (2024). Public Review of 50\\% Scientific Results % PrivateOutcome\n\\footnote%\n{\\textbf{%\n}\\emph{PrivateOutcome}}',
  });
  assert.ok(!r7Queries.some(q => /privateKey|PrivateOutcome/i.test(q)), `LaTeX % comment bypassed private command strip: ${JSON.stringify(r7Queries)}`);
  assert.ok(r7Queries.includes('10.1000/public'), 'public DOI before commented @article must still be audited');
  assert.ok(r7Queries.some(q => q.includes('Public Review of 50\\% Scientific Results')), 'escaped \\% must be preserved in LaTeX text');

  // 2. P1.1: Full rt.review() title-fallback preprint lookup rejects is-translation-of / is-version-of candidates, accepts has-preprint
  for (const kind of ['is-translation-of', 'is-version-of', 'has-preprint']) {
    const rt = createCrossCheckRuntime({
      rawConfig: { retrieval: { tier: 'keyless' } },
      federatedSearch: async params => {
        if (String(params.query).includes('10.1101/2024.08.08.888888')) {
          return {
            status: 'completed',
            diagnostics: [{ provider: 'crossref', successful: true }],
            results: [{
              title: 'Circadian Translation Control Bench',
              doi: '10.1101/2024.08.08.888888',
              authors: ['Jane Doe'],
              year: 2024,
              venue: 'bioRxiv',
              citable: true,
              identifiers: { doi: '10.1101/2024.08.08.888888' },
              structured_fields: { is_preprint: true },
            }],
          };
        }
        return {
          status: 'completed',
          diagnostics: [{ provider: 'crossref', successful: true }],
          results: [{
            title: 'Circadian Translation Control Bench',
            authors: ['Jane Doe'],
            year: 2025,
            venue: 'Nature',
            doi: `10.1038/${kind}`,
            citable: true,
            identifiers: { doi: `10.1038/${kind}` },
            structured_fields: { is_preprint: false, related_versions: [{ kind, doi: '10.1101/2024.08.08.888888' }] },
          }],
        };
      },
    });
    const out = await rt.review({ audit_mode: 'batch_citations', draft: '1. doi:10.1101/2024.08.08.888888' });
    if (kind === 'has-preprint') {
      assert.equal(out.items[0].status, 'preprint_superseded');
      assert.equal(out.items[0].canonical.doi, '10.1038/has-preprint');
    } else {
      assert.equal(out.items[0].status, 'verified', `${kind} candidate in title fallback must NOT upgrade preprint DOI`);
      assert.equal(out.items[0].canonical.doi, '10.1101/2024.08.08.888888');
    }
  }
});

test('[v3.7.0] userSuppliedDraft 允许 BibTeX 换行缩进重排且拦截捏造/非用户文本', () => {
  const singleLineBib = '请核对：@article{eaton2013, author={Eaton, S.}, doi={10.1371/journal.pone.0072457}}';
  const prettyPrintedBib = '@article{eaton2013,\n  author = {Eaton, S.},\n  doi = {10.1371/journal.pone.0072457}\n}';
  const userMessages = [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: singleLineBib }],
  }];
  assert.equal(userSuppliedDraft(userMessages, prettyPrintedBib), true);
  assert.equal(userSuppliedDraft(userMessages, '@article{fake2025,\n  doi = {10.9999/fake}\n}'), false);
  assert.equal(userSuppliedDraft([{
    role: 'assistant',
    source: { kind: 'assistant' },
    content: [{ type: 'text', text: prettyPrintedBib }],
  }], prettyPrintedBib), false);
});
