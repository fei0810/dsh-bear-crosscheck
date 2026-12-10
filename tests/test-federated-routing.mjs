import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compactPubmedQuery,
  federatedSearch,
  isSupplementaryComponentHit,
  planProvidersForMode,
  resetFederatedSearchState,
} from '../src/search/federated-search.mjs';
import { fromEnvConfig, resolveRetrievalPlan, unwrapVolatileConfig, withDefaults } from '../plugin/config.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { summarizeSearch } from '../plugin/qa-presentation.mjs';

test('[路由] planProvidersForMode 将 Bohr 排在首位并保留 Exa/Parallel', () => {
  const plan = planProvidersForMode('biomed', {
    hasBohrKey: true,
    hasExaKey: true,
    hasParallelKey: true,
    hasOpenAlexKey: true,
  });
  assert.equal(plan.primary[0], 'bohr_paid');
  assert.ok(plan.primary.includes('exa_paid') || plan.fallback.includes('exa_paid'));
  assert.ok(plan.fallback.includes('parallel_paid'));

  const exaOnly = planProvidersForMode('biomed', {
    hasBohrKey: false,
    hasExaKey: true,
    hasParallelKey: true,
  });
  assert.equal(exaOnly.primary[0], 'exa_paid');
  assert.ok(exaOnly.primary.includes('parallel_paid'));
});

test('[配置] fromEnvConfig 仅填玻尔 AK 自动开启 paid，且无需 budget_cny', async () => {
  const { config, resolveCredential } = fromEnvConfig({
    BEAR_BOHRIUM_ACCESS_KEY: 'ak-env-demo',
  });
  assert.equal(config.retrieval.tier, 'paid');
  const plan = await resolveRetrievalPlan(config, resolveCredential);
  assert.ok(plan.providers.includes('bohr_paid'));
  assert.equal(plan.providers.includes('exa_paid'), false);
  assert.equal(plan.searchOptions.bohrApiKey, 'ak-env-demo');

  const explicit = withDefaults({ retrieval: { tier: 'paid', paid: { budget_cny: 2 } } });
  const plan2 = await resolveRetrievalPlan(explicit, async ref => (
    ref === 'BEAR_EXA_API_KEYS' ? 'exa-k' : ref === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'ak-k' : undefined
  ));
  assert.ok(plan2.providers.includes('bohr_paid'));
  assert.ok(plan2.providers.includes('exa_paid'));
});

test('[检索触发] evidence_gap、use_advanced 与中文跨语种语义匹配不再被死锁拦截', async () => {
  resetFederatedSearchState();
  let bohrPosts = 0;
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      if (req.url.startsWith('/openapi/v4/paper_search')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.method === 'POST') {
          bohrPosts += 1;
          res.end(JSON.stringify({ code: 0, data: { task_id: `sm-${bohrPosts}`, status: 'pending' } }));
        } else {
          res.end(JSON.stringify({
            code: 0,
            data: {
              task_id: `sm-${bohrPosts}`,
              status: 'done',
              items: [{
                title: 'Bayesian meta-analysis of expansive posture on felt power',
                doi: '10.1080/23743603.2017.1326760',
                year: 2017,
                journal: 'CRiSP',
                abstract: 'Meta-analysis of six pre-registered studies; restricted to participants unfamiliar with the effect.',
                score: 88,
              }],
            },
          }));
        }
        return;
      }
      if (req.url.startsWith('/works')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          results: [{
            id: 'https://openalex.org/W1',
            doi: 'https://doi.org/10.1177/0956797610383437',
            title: 'Power Posing: Brief Nonverbal Displays Affect Neuroendocrine Levels',
            publication_year: 2010,
            abstract_inverted_index: { Brief: [0], expansive: [1], posture: [2], changed: [3], testosterone: [4], and: [5], cortisol: [6], in: [7], '42': [8], participants: [9], across: [10], two: [11], minutes: [12], of: [13], posing: [14], in: [15], a: [16], laboratory: [17], setting: [18] },
          }, {
            id: 'https://openalex.org/W2',
            doi: 'https://doi.org/10.1177/0956797614553946',
            title: 'Assessing the Robustness of Power Posing: No Effect on Hormones',
            publication_year: 2015,
            abstract_inverted_index: { In: [0], a: [1], 'N=200': [2], pre: [3], registered: [4], replication: [5], expansive: [6], posture: [7], had: [8], no: [9], effect: [10], on: [11], testosterone: [12], or: [13], cortisol: [14], levels: [15], in: [16], blinded: [17], subjects: [18] },
          }],
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { items: [] } }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const stateDir = await mkdtemp(join(tmpdir(), 'fed-route-'));
  const customFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(baseUrl)) return fetch(url, init);
    if (u.includes('api.openalex.org')) return fetch(u.replace('https://api.openalex.org', baseUrl), init);
    return new Response(JSON.stringify({ message: { items: [] }, resultList: { result: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    // 1) Even if open sources return hits, evidence_gap must trigger bohr_paid
    const r1 = await federatedSearch(
      { query: 'power posing testosterone cortisol replication', mode: 'auto', depth: 'quick', limit: 10 },
      {
        providers: ['openalex', 'bohr_paid'],
        paidFallback: true,
        evidenceGap: 'missing Bayesian meta-analysis',
        bohrApiKey: 'ak-route',
        bohr: { baseUrl, pollIntervalMs: 30, pollTimeoutMs: 3000 },
        stateRoot: stateDir,
        request: customFetch,
        cache: false,
      },
    );
    assert.ok(r1.providers_queried.includes('bohr_paid'), 'evidence_gap must trigger bohr_paid');
    assert.ok(r1.results.some(h => h.identifiers.doi === '10.1080/23743603.2017.1326760'));

    // 2) Chinese query with use_advanced=true: English Bohr hit must survive hitRelevance via bohr_semantic_match
    resetFederatedSearchState();
    const runtime = createCrossCheckRuntime({
      rawConfig: {
        retrieval: {
          tier: 'paid',
          bohr: { base_url: baseUrl, poll_interval_ms: 30, timeout_ms: 3000 },
        },
      },
      resolveCredential: async ref => (ref === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'ak-zh' : undefined),
      stateDir,
      federatedSearch: (params, opts) => federatedSearch(params, { ...opts, request: customFetch, cache: false }),
      routing: { planProvidersForMode, inferSearchMode: () => 'auto' },
    });
    const r2 = await runtime.search({
      query: '扩张姿势能否稳定改变睾酮和皮质醇？',
      use_advanced: true,
    }, { ownerId: 'test-zh' });
    assert.ok(r2.providers_queried.includes('bohr_paid'));
    assert.ok(r2.results.some(h => h.identifiers.doi === '10.1080/23743603.2017.1326760'), 'cross-lingual Bohr hit must not be dropped by lexical filter');
  } finally {
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[排序与原查询] bohr_paid 始终接收自然语言原查询且不被前序开放源命中挤出 limit', async () => {
  resetFederatedSearchState();
  let seenBohrQuery = '';
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/openapi/v4/paper_search' && req.method === 'POST') {
        seenBohrQuery = JSON.parse(raw).query;
        res.end(JSON.stringify({ code: 0, data: { task_id: 'rank-1', status: 'pending' } }));
        return;
      }
      if (req.url === '/openapi/v4/paper_search/rank-1') {
        res.end(JSON.stringify({
          code: 0,
          data: {
            task_id: 'rank-1',
            status: 'done',
            items: [{
              title: 'Confronting false discoveries in single-cell differential expression',
              doi: '10.1038/s41467-021-25960-2',
              year: 2021,
              journal: 'Nature Communications',
              abstract: 'Pseudoreplication methods inflate false positives in multi-subject single-cell RNA-seq differential expression.',
              score: 95,
            }],
          },
        }));
        return;
      }
      if (req.url.startsWith('/works')) {
        const results = Array.from({ length: 8 }, (_, idx) => ({
          id: `https://openalex.org/W-filler-${idx}`,
          doi: `https://doi.org/10.1000/filler.${idx}`,
          title: `Single-cell expression study ${idx} on pseudoreplication`,
          publication_year: 2020,
          abstract_inverted_index: { Single: [0], cell: [1], expression: [2], study: [3], with: [4], pseudoreplication: [5], and: [6], differential: [7], expression: [8], testing: [9], across: [10], cohorts: [11], of: [12], many: [13], cells: [14] },
        }));
        res.end(JSON.stringify({ results }));
        return;
      }
      res.end(JSON.stringify({ message: { items: [] } }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const stateDir = await mkdtemp(join(tmpdir(), 'fed-rank-'));
  const customFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(baseUrl)) return fetch(url, init);
    if (u.includes('api.openalex.org')) return fetch(u.replace('https://api.openalex.org', baseUrl), init);
    return new Response(JSON.stringify({ message: { items: [] }, resultList: { result: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const rawQuery = '多供者单细胞转录组差异表达 假重复 pseudoreplication';
    const res = await federatedSearch(
      { query: rawQuery, mode: 'auto', depth: 'standard', limit: 5, use_advanced: true },
      {
        providers: ['openalex', 'bohr_paid'],
        paidFallback: true,
        bohrApiKey: 'ak-rank',
        bohr: { baseUrl, pollIntervalMs: 30, pollTimeoutMs: 3000 },
        stateRoot: stateDir,
        request: customFetch,
        cache: false,
      },
    );
    assert.equal(seenBohrQuery, rawQuery, 'bohr_paid must receive exact original natural-language query');
    assert.equal(res.results.length, 5);
    assert.equal(res.results[0].identifiers.doi, '10.1038/s41467-021-25960-2');
  } finally {
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[过滤与热更新] 剔除 Crossref 补图 component 与 eLife 子图，并支持 volatile 配置热切换至 paid', async () => {
  assert.equal(isSupplementaryComponentHit({ doi: '10.7717/peerj.8568/supp-11', title: 'Supplemental Information 3: GAPDH', type: 'component' }), true);
  assert.equal(isSupplementaryComponentHit({ doi: '10.7554/elife.24560.011', title: 'Figure 3—figure supplement 1. J-protein levels' }), true);
  assert.equal(isSupplementaryComponentHit({ doi: '10.1016/j.mce.2018.01.015', title: 'Use of REVERT total protein stain', type: 'journal-article' }), false);

  resetFederatedSearchState();
  const stateDir = await mkdtemp(join(tmpdir(), 'fed-supp-'));
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url.startsWith('/works')) {
        res.end(JSON.stringify({
          message: {
            items: [
              { DOI: '10.7717/peerj.8568/supp-11', type: 'component', title: ['Supplemental Information 3: Original image of GAPDH western blot'] },
              { DOI: '10.7554/elife.24560.011', type: 'component', title: ['Figure 3—figure supplement 1. J-protein levels'] },
              {
                DOI: '10.1016/j.mce.2018.01.015',
                type: 'journal-article',
                title: ['Use of the REVERT total protein stain over housekeeping proteins in brain homogenates'],
                author: [{ given: 'Z Z', family: 'Kirshner' }],
                issued: { 'date-parts': [[2018]] },
                'container-title': ['Molecular and cellular endocrinology'],
                abstract: 'GAPDH linear range was 5-15 ug compared to 0.5-40 ug for total protein in rat brain homogenates.',
              },
            ],
          },
        }));
        return;
      }
      if (req.url === '/openapi/v4/paper_search' && req.method === 'POST') {
        res.end(JSON.stringify({ code: 0, data: { task_id: 'sm-hot-1', status: 'pending' } }));
        return;
      }
      if (req.url === '/openapi/v4/paper_search/sm-hot-1') {
        res.end(JSON.stringify({
          code: 0,
          data: {
            task_id: 'sm-hot-1',
            status: 'done',
            items: [{ title: 'Bohr Hot Reloaded Paper', doi: '10.1038/s41586-026-00001-1', year: 2026, abstract: 'Hot reload succeeded across brain homogenate loading controls.' }],
          },
        }));
        return;
      }
      res.end(JSON.stringify({ results: [], resultList: { result: [] } }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const customFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(baseUrl)) return fetch(url, init);
    if (u.includes('api.crossref.org')) return fetch(u.replace('https://api.crossref.org', baseUrl), init);
    return new Response(JSON.stringify({ results: [], resultList: { result: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const res = await federatedSearch(
      { query: 'GAPDH total protein brain homogenates', mode: 'biomed', depth: 'quick', limit: 8 },
      { providers: ['crossref'], stateRoot: stateDir, request: customFetch, cache: false },
    );
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].identifiers.doi, '10.1016/j.mce.2018.01.015');

    // Volatile ref simulation (matches DSH Cordis loader/volatile-update)
    let retrievalState = { tier: 'keyless', depth: 'quick', bohr: { base_url: baseUrl, poll_interval_ms: 20, timeout_ms: 3000, policy: 'primary' } };
    const volatileRawConfig = { retrieval: { get: () => retrievalState } };
    assert.equal(unwrapVolatileConfig(volatileRawConfig).retrieval.tier, 'keyless');

    const runtime = createCrossCheckRuntime({
      rawConfig: volatileRawConfig,
      resolveCredential: async ref => (ref === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'ak-hot' : undefined),
      stateDir,
      federatedSearch: (params, opts) => federatedSearch(params, { ...opts, providers: opts.providers.filter(p => p === 'bohr_paid'), request: customFetch, cache: false }),
      routing: { planProvidersForMode, inferSearchMode: () => 'auto' },
    });
    assert.equal(runtime.config.retrieval.tier, 'keyless');
    const rBefore = await runtime.search({ query: 'brain homogenates' }, { ownerId: 'hot' });
    assert.equal(rBefore.providers_queried.includes('bohr_paid'), false);

    // Mutate volatile ref without recreating runtime
    retrievalState = { ...retrievalState, tier: 'paid' };
    assert.equal(runtime.config.retrieval.tier, 'paid');
    const rAfter = await runtime.search({ query: 'brain homogenates', use_advanced: true }, { ownerId: 'hot' });
    assert.equal(rAfter.providers_queried.includes('bohr_paid'), true);
    assert.ok(rAfter.results.some(h => h.identifiers.doi === '10.1038/s41586-026-00001-1'));
  } finally {
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[免密钥精度与熔断恢复] PubMed 长词回退、Methods 噪音过滤与 OpenAlex 熔断 TTL 恢复', async () => {
  const longQuery = 'GAPDH loading control western blot linear range saturation total protein normalization';
  const relaxed = compactPubmedQuery(longQuery);
  assert.equal(relaxed, 'GAPDH loading control western blot');

  resetFederatedSearchState();
  const stateDir = await mkdtemp(join(tmpdir(), 'fed-keyless-'));
  const esearchTerms = [];
  let openAlexCalls = 0;
  const customFetch = async url => {
    const u = String(url);
    if (u.includes('eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi')) {
      const term = new URL(u).searchParams.get('term') || '';
      esearchTerms.push(term);
      const idlist = term === relaxed ? ['29396126'] : [];
      return new Response(JSON.stringify({ esearchresult: { idlist } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi')) {
      const xml = `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>29396126</PMID><Article><Journal><Title>Mol Cell Endocrinol</Title><JournalIssue><PubDate><Year>2018</Year></PubDate></JournalIssue></Journal><ArticleTitle>Use of the REVERT total protein stain as a loading control demonstrates significant benefits over housekeeping proteins when analyzing brain homogenates by Western blot</ArticleTitle><Abstract><AbstractText>Standard methods typically use GAPDH as a loading control in Western blot analysis. Here REVERT total protein stain was linear from 0.5-40 ug whereas GAPDH was linear from 5-15 ug.</AbstractText></Abstract></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="doi">10.1016/j.mce.2018.01.015</ArticleId></ArticleIdList></PubmedData></PubmedArticle></PubmedArticleSet>`;
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (u.includes('www.ebi.ac.uk/europepmc')) {
      return new Response(JSON.stringify({
        resultList: {
          result: [{
            id: '4000001',
            source: 'MED',
            doi: '10.3389/fneph.2026.1789437',
            pubYear: '2026',
            journalTitle: 'Frontiers in Nephrology',
            title: 'Ketohexokinase, the principal fructose-metabolising enzyme is downregulated in chronic kidney disease',
            abstractText: 'Ketohexokinase activity decreased in kidney tissue of rodents with chronic kidney disease. Samples were analyzed by Western blot using total protein normalization and control tissues.',
          }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.openalex.org/works') && u.includes('search=')) {
      openAlexCalls += 1;
      if (openAlexCalls === 1) {
        return new Response(JSON.stringify({ error: 'rate limit' }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const res = await federatedSearch(
      { query: longQuery, mode: 'biomed', depth: 'quick', limit: 8 },
      { providers: ['ncbi_eutils', 'europe_pmc'], stateRoot: stateDir, request: customFetch, cache: false },
    );
    assert.ok(esearchTerms.includes(longQuery) && esearchTerms.includes(relaxed), 'PubMed must retry with compact query on empty strict-AND');
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].identifiers.doi, '10.1016/j.mce.2018.01.015', 'Kirshner & Gibbs 2018 must survive and kidney noise must be dropped');

    const oa1 = await federatedSearch(
      { query: 'GAPDH western blot', mode: 'biomed', depth: 'quick', limit: 4 },
      { providers: ['openalex'], openalexApiKey: '', stateRoot: stateDir, request: customFetch, cache: false },
    );
    assert.equal(oa1.diagnostics[0].status, 'openalex_circuit_quota_open');
    assert.equal(oa1.diagnostics[1].status, 'circuit_quota_open');

    // Simulate TTL expiry and verify circuit recovers automatically
    const realNow = Date.now;
    Date.now = () => realNow() + 46000;
    try {
      const oa2 = await federatedSearch(
        { query: 'GAPDH western blot recovery', mode: 'biomed', depth: 'quick', limit: 4 },
        { providers: ['openalex'], openalexApiKey: '', stateRoot: stateDir, request: customFetch, cache: false },
      );
      assert.ok(openAlexCalls >= 2, 'openalex circuit_quota_open must expire after keyless TTL');
      assert.equal(oa2.diagnostics[0].status, 'completed');
    } finally {
      Date.now = realNow;
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[3.4.4 熔断/诊断/PTC 字段] 两次 bohr_poll_timeout 不触发冷却熔断、diagnostics 透传 task_id、paid 无噪降级且保留 PTC 顶层字段', async () => {
  // 1) Verify resolveRetrievalPlan does not emit spurious credential_missing when Bohr AK is configured in paid tier
  const paidOkCfg = withDefaults({ retrieval: { tier: 'paid' } });
  const okPlan = await resolveRetrievalPlan(paidOkCfg, async ref => (ref === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'ak-ok' : undefined));
  assert.ok(okPlan.providers.includes('bohr_paid'));
  assert.equal(okPlan.degradations.length, 0, 'configured bohr_paid must suppress spurious optional credential_missing degradations');

  const paidEmptyCfg = withDefaults({ retrieval: { tier: 'paid' } });
  const emptyPlan = await resolveRetrievalPlan(paidEmptyCfg, async () => undefined);
  assert.ok(emptyPlan.degradations.some(d => d.capability === 'retrieval.bohr_paid' && d.reason_code === 'credential_missing'));

  // 2) Two consecutive bohr_poll_timeout results must NOT trip circuit_transient_cooldown on the 3rd search
  resetFederatedSearchState();
  let smSeq = 0;
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/openapi/v4/paper_search' && req.method === 'POST') {
        smSeq += 1;
        res.end(JSON.stringify({ code: 0, data: { task_id: `poll-to-${smSeq}`, status: 'pending' } }));
        return;
      }
      if (req.url.startsWith('/openapi/v4/paper_search/')) {
        const id = req.url.split('/').pop();
        if (id === 'poll-to-1' || id === 'poll-to-2') {
          res.end(JSON.stringify({ code: 0, data: { task_id: id, status: 'pending' } }));
          return;
        }
        res.end(JSON.stringify({
          code: 0,
          data: {
            task_id: id,
            status: 'done',
            items: [{
              title: 'Total protein stain outperforms GAPDH in brain homogenates',
              authors: 'Z.Z. Kirshner and R.B. Gibbs',
              doi: '10.1016/j.mce.2018.01.015',
              year: 2018,
              venue: 'Molecular and Cellular Endocrinology',
              abstract: 'REVERT total protein stain had linear range 0.5-40 ug/lane vs GAPDH 5-15 ug/lane across brain homogenates.',
              selectScore: 100,
            }],
          },
        }));
        return;
      }
      res.end(JSON.stringify({ results: [], message: { items: [] } }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const stateDir = await mkdtemp(join(tmpdir(), 'fed-sm-cooldown-'));
  try {
    for (let i = 1; i <= 2; i++) {
      const toRes = await federatedSearch(
        { query: `gapdh brain homogenate timeout ${i}`, mode: 'biomed', depth: 'quick', limit: 6 },
        {
          providers: ['bohr_paid'],
          bohrApiKey: 'ak-no-cooldown',
          bohr: { baseUrl, policy: 'primary', pollIntervalMs: 120, timeoutMs: 220 },
          stateRoot: stateDir,
          cache: false,
        },
      );
      const smDiag = toRes.diagnostics.find(d => d.provider === 'bohr_paid');
      assert.equal(smDiag.status, 'bohr_timeout');
      assert.equal(smDiag.reason_code, 'bohr_poll_timeout');
      assert.equal(smDiag.task_id, `poll-to-${i}`);
    }

    const runtime = createCrossCheckRuntime({
      rawConfig: {
        retrieval: {
          tier: 'paid',
          bohr: { base_url: baseUrl, policy: 'primary', poll_interval_ms: 40, timeout_ms: 2000 },
        },
      },
      resolveCredential: async ref => (ref === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'ak-no-cooldown' : undefined),
      stateDir,
      federatedSearch: (params, opts) => federatedSearch(params, { ...opts, providers: ['bohr_paid'], cache: false }),
      routing: { planProvidersForMode, inferSearchMode: () => 'biomed' },
    });
    const r3 = await runtime.search({ query: 'gapdh total protein third search' }, { ownerId: 'ptc-check' });
    const smDiag3 = r3.diagnostics.find(d => d.provider === 'bohr_paid');
    assert.equal(smDiag3.status, 'completed', '3rd search must NOT hit circuit_transient_cooldown');
    assert.equal(smDiag3.task_id, 'poll-to-3');
    assert.equal(r3.degradations.some(d => d.reason_code === 'credential_missing'), false);
    assert.equal(r3.results[0].doi, '10.1016/j.mce.2018.01.015');
    assert.equal(r3.results[0].first_author, 'Z.Z. Kirshner');
    assert.deepEqual(r3.results[0].read_with, { doi: '10.1016/j.mce.2018.01.015' });
    assert.ok(r3.results[0].study_signals?.evidence_tier);

    const rendered = summarizeSearch(r3);
    const renderedSmDiag = rendered.diagnostics.find(d => d.provider === 'bohr_paid');
    assert.equal(renderedSmDiag.task_id, 'poll-to-3');
  } finally {
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[3.4.6 同轮自动额度跨批次共享] policy=primary 与 gap_or_deep 回退在同轮共用 1 次自动 Bohr 额度，显式进阶与下一轮放行', async () => {
  resetFederatedSearchState();
  let bohrPosts = 0;
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/openapi/v4/paper_search' && req.method === 'POST') {
        bohrPosts += 1;
        res.end(JSON.stringify({ code: 0, data: { task_id: `burst-${bohrPosts}`, status: 'pending' } }));
        return;
      }
      if (req.url.startsWith('/openapi/v4/paper_search/')) {
        const id = req.url.split('/').pop();
        res.end(JSON.stringify({
          code: 0,
          data: {
            task_id: id,
            status: 'done',
            items: [{
              title: 'Use of the REVERT total protein stain as a loading control in brain homogenates',
              doi: '10.1016/j.mce.2018.01.015',
              year: 2018,
              venue: 'Mol Cell Endocrinol',
              abstract: 'REVERT total protein stain linear range 0.5-40 ug/lane vs GAPDH 5-15 ug/lane across brain homogenates.',
              selectScore: 100,
            }],
          },
        }));
        return;
      }
      if (req.url.startsWith('/works')) {
        const q = String(new URL(req.url, 'http://localhost').searchParams.get('query') || '');
        if (q.includes('unmatched-zero-hits')) {
          res.end(JSON.stringify({ message: { items: [] } }));
          return;
        }
        res.end(JSON.stringify({
          message: {
            items: [{
              DOI: '10.1371/journal.pone.0072457',
              title: ['Total Protein Analysis as a Reliable Loading Control for Quantitative Fluorescent Western Blotting'],
              author: [{ given: 'S.', family: 'Eaton' }],
              published: { 'date-parts': [[2013]] },
              'container-title': ['PLOS ONE'],
              abstract: 'Total protein analysis as a loading control for western blot quantification across dilution series.',
            }],
          },
        }));
        return;
      }
      res.end(JSON.stringify({ results: [], message: { items: [] } }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const stateDir = await mkdtemp(join(tmpdir(), 'fed-burst-345-'));
  const customFetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(baseUrl)) return fetch(url, init);
    if (u.includes('api.crossref.org/works')) return fetch(`${baseUrl}/works`, init);
    return new Response(JSON.stringify({ results: [], esearchresult: { idlist: [] }, resultList: { result: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: 'Turn 1 question' }] }];
    const agent = { id: 'burst-agent', session: { deriveMessages: () => msgs } };
    const runtime = createCrossCheckRuntime({
      rawConfig: {
        retrieval: {
          tier: 'paid',
          bohr: { base_url: baseUrl, policy: 'primary', poll_interval_ms: 30, timeout_ms: 2000 },
        },
      },
      resolveCredential: async ref => (ref === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'ak-burst' : undefined),
      stateDir,
      federatedSearch: (params, opts) => federatedSearch(params, {
        ...opts,
        providers: opts.providers.filter(p => p === 'bohr_paid' || p === 'crossref'),
        request: customFetch,
        cache: false,
      }),
      routing: { planProvidersForMode, inferSearchMode: () => 'biomed' },
    });

    const [p1, p2, p3] = await Promise.all([
      runtime.search({ query: 'gapdh loading control western blot', limit: 6 }, { ownerId: 'burst-agent', callId: 'call1:ptc:1', agent }),
      runtime.search({ query: 'housekeeping protein hypoxia variation', limit: 6 }, { ownerId: 'burst-agent', callId: 'call1:ptc:2', agent }),
      runtime.search({ query: 'stain-free total protein western blot', limit: 6 }, { ownerId: 'burst-agent', callId: 'call1:ptc:3', agent }),
    ]);
    assert.equal(bohrPosts, 1, 'same-turn Promise.all burst must run Bohr on first sub-call only');
    assert.equal(p1.providers_queried.includes('bohr_paid'), true);
    assert.equal(p1.session_context.auto_bohr_remaining_in_turn, 0);
    assert.equal(p2.providers_queried.includes('bohr_paid'), false);
    assert.equal(p3.providers_queried.includes('bohr_paid'), false);

    // Later run_code batch in the SAME turn with 0 open hits must STILL respect the 1-per-turn auto cap
    const laterBatchZeroOpen = await runtime.search(
      { query: 'unmatched-zero-hits later batch gap fallback check', limit: 6 },
      { ownerId: 'burst-agent', callId: 'call_batch2:ptc:1', agent },
    );
    assert.equal(laterBatchZeroOpen.providers_queried.includes('bohr_paid'), false, 'later batch in same turn must not trigger gap_or_deep automatic Bohr fallback');
    assert.equal(bohrPosts, 1);

    // Explicit use_advanced=true in the same turn bypasses the automatic cap
    const adv = await runtime.search(
      { query: 'explicit counter-evidence query', limit: 6, use_advanced: true },
      { ownerId: 'burst-agent', callId: 'call2', agent },
    );
    assert.equal(adv.providers_queried.includes('bohr_paid'), true);
    assert.equal(bohrPosts, 2);

    // Next user turn resets the per-turn limiter
    msgs.push({ role: 'user', content: [{ type: 'text', text: 'Turn 2 question' }] });
    const t2 = await runtime.search({ query: 'turn 2 western blot query', limit: 6 }, { ownerId: 'burst-agent', callId: 'call3:ptc:1', agent });
    assert.equal(t2.providers_queried.includes('bohr_paid'), true);
    assert.equal(t2.session_context.known_citable_dois >= 1, true);
    assert.equal(bohrPosts, 3);
  } finally {
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
