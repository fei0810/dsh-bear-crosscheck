import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KEYLESS_PROVIDERS, fromEnvConfig, resolveRetrievalPlan } from '../plugin/config.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { runDoctorCheck } from '../plugin/local-stats.mjs';
import { createOpenAccessReader } from '../plugin/open-access-reader.mjs';
import { resetExaCircuit, searchExaRich } from '../src/search/exa-search.mjs';
import {
  VERIFIED_PROVIDERS,
  federatedSearch,
  planProvidersForMode,
  resetFederatedSearchState,
} from '../src/search/federated-search.mjs';

test('[架构瘦身] 仅保留 6 个核心开放学术源，且配置 Exa/Parallel 密钥直接激活 paid 档位（无需人民币预算账本）', async () => {
  assert.deepEqual(
    [...KEYLESS_PROVIDERS],
    ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'clinicaltrials_v2'],
  );
  for (const cut of ['worldbank', 'ietf', 'mediawiki_seed', 'google_patents', 'pubchem_chembl', 'openaire', 'hal', 'datacite', 'methodology_anchors', 'parallel_mcp', 'exa_mcp']) {
    assert.equal(KEYLESS_PROVIDERS.includes(cut), false, `${cut} must be removed from KEYLESS_PROVIDERS`);
    assert.equal(VERIFIED_PROVIDERS.includes(cut), false, `${cut} must be removed from VERIFIED_PROVIDERS`);
  }

  // Exa key alone -> tier=paid + exa_paid active
  const exaEnv = fromEnvConfig({ BEAR_EXA_API_KEYS: 'exa-test-only' });
  assert.equal(exaEnv.config.retrieval.tier, 'paid');
  const exaPlan = await resolveRetrievalPlan(exaEnv.config, exaEnv.resolveCredential);
  assert.ok(exaPlan.providers.includes('exa_paid'));
  assert.equal(exaPlan.searchOptions.exaApiKey, 'exa-test-only');

  // Parallel key alone -> tier=paid + parallel_paid active
  const parEnv = fromEnvConfig({ BEAR_PARALLEL_API_KEYS: 'par-test-only' });
  assert.equal(parEnv.config.retrieval.tier, 'paid');
  const parPlan = await resolveRetrievalPlan(parEnv.config, parEnv.resolveCredential);
  assert.ok(parPlan.providers.includes('parallel_paid'));
  assert.equal(parPlan.searchOptions.parallelApiKey, 'par-test-only');

  // Firecrawl key reported in --doctor without forcing paid search tier when no paid search key is set
  const fcEnv = fromEnvConfig({ BEAR_FIRECRAWL_API_KEY: 'fc_dummy_loopback_secret' });
  assert.equal(fcEnv.config.retrieval.tier, 'keyless');
  const stateDir = await mkdtemp(join(tmpdir(), 'fc-doc-'));
  try {
    const doc = await runDoctorCheck({ config: fcEnv.config, resolveCredential: fcEnv.resolveCredential, stateRoot: stateDir, version: '3.12.0' });
    assert.equal(doc.credentials_configured.firecrawl, true);
    assert.equal(doc.credentials_configured.exa, false);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[Exa & Parallel 学术增强] Exa 默认启用 category="publication" 并支持 include_domains / site:pubmed；Parallel 支持 source_policy.include_domains', async () => {
  resetFederatedSearchState();
  const stateDir = await mkdtemp(join(tmpdir(), 'exa-par-acad-'));
  const seenExaBodies = [];
  const seenParallelBodies = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === 'https://api.exa.ai/search') {
      const body = JSON.parse(String(init.body || '{}'));
      seenExaBodies.push(body);
      return new Response(JSON.stringify({
        requestId: 'exa-req-1',
        results: [{
          title: 'GLP-1 Receptor Agonists and Acute Pancreatitis Risk in Type 2 Diabetes: A Nationwide Cohort Study',
          url: 'https://pubmed.ncbi.nlm.nih.gov/38456789/',
          author: 'Sarah Jenkins',
          publishedDate: '2024-06-15T00:00:00.000Z',
          text: 'DOI: 10.1056/NEJMoa2401122. In a propensity-matched cohort of 142,800 adults with type 2 diabetes initiating GLP-1 receptor agonists versus SGLT2 inhibitors, adjusted hazard ratio for acute pancreatitis was 1.04 (95% CI, 0.89 to 1.21; P = 0.62) over 36 months of follow-up.',
          highlights: ['Adjusted hazard ratio for acute pancreatitis was 1.04 (95% CI, 0.89 to 1.21).'],
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.parallel.ai/v1/search') {
      const body = JSON.parse(String(init.body || '{}'));
      seenParallelBodies.push(body);
      return new Response(JSON.stringify({
        search_id: 'par-req-1',
        results: [{
          title: 'Semaglutide and Cardiovascular Outcomes in Obesity without Diabetes',
          url: 'https://www.nejm.org/doi/full/10.1056/NEJMoa2307563',
          publish_date: '2023-11-11',
          excerpts: [
            'Among 17,604 patients with preexisting cardiovascular disease and overweight or obesity but without diabetes, weekly subcutaneous semaglutide 2.4 mg reduced primary cardiovascular endpoint events (6.5% vs 8.0%; hazard ratio 0.80; 95% CI 0.72 to 0.90; P < 0.001).',
          ],
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.crossref.org/works') || u.includes('api.openalex.org/works')) {
      return new Response(JSON.stringify({ message: { items: [] }, results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ resultList: { result: [] }, esearchresult: { idlist: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    // 1. Exa runtime with include_domains: ['pubmed.ncbi.nlm.nih.gov'] (no budget_cny!)
    const exaRt = createCrossCheckRuntime({
      stateDir,
      rawConfig: { retrieval: { tier: 'paid' } },
      resolveCredential: async ref => (ref === 'BEAR_EXA_API_KEYS' ? 'exa-acad-key' : undefined),
      federatedSearch: (params, opts) => federatedSearch(params, { ...opts, request: mockFetch, cache: false }),
      routing: { planProvidersForMode, inferSearchMode: () => 'biomed' },
    });
    const exaOut = await exaRt.search({
      query: 'GLP-1 receptor agonists acute pancreatitis cohort',
      include_domains: ['pubmed.ncbi.nlm.nih.gov'],
      published_from: '2023-01-01',
    }, { ownerId: 'u-exa' });

    assert.equal(seenExaBodies.length, 1);
    assert.equal(seenExaBodies[0].category, 'publication', 'Exa scholarly search must enable official publication category');
    assert.deepEqual(seenExaBodies[0].includeDomains, ['pubmed.ncbi.nlm.nih.gov']);
    assert.equal(seenExaBodies[0].contents.highlights, undefined, 'Exa request must not send redundant highlights: true');
    assert.equal(seenExaBodies[0].contents.text.maxCharacters, 4500);
    assert.equal(seenExaBodies[0].numResults, 8);
    assert.ok(exaOut.providers_queried.includes('exa_paid'));
    assert.equal(exaOut.results[0].identifiers.pmid, '38456789');
    assert.equal(exaOut.results[0].identifiers.doi, '10.1056/nejmoa2401122');
    assert.equal(existsSync(join(stateDir, 'evidence')), false, 'must not create disk evidence/set_*.json files');

    // 1b. Exa limit honors small values without forced floor and never exceeds 10
    resetFederatedSearchState();
    seenExaBodies.length = 0;
    await exaRt.search({
      query: 'GLP-1 receptor agonists acute pancreatitis cohort',
      include_domains: ['pubmed.ncbi.nlm.nih.gov'],
      limit: 3,
    }, { ownerId: 'u-exa-small-limit' });
    assert.equal(seenExaBodies.length, 1);
    assert.equal(seenExaBodies[0].numResults, 3, 'Exa request must honor caller limit=3 without forced floor');
    assert.equal(seenExaBodies[0].contents.highlights, undefined);

    resetFederatedSearchState();
    seenExaBodies.length = 0;
    await exaRt.search({
      query: 'GLP-1 receptor agonists acute pancreatitis cohort',
      include_domains: ['pubmed.ncbi.nlm.nih.gov'],
      limit: 25,
    }, { ownerId: 'u-exa-large-limit' });
    assert.equal(seenExaBodies.length, 1);
    assert.equal(seenExaBodies[0].numResults, 8, 'federatedSearch caps Exa numResults at 8 (<= 10)');
    assert.equal(seenExaBodies[0].contents.highlights, undefined);

    resetExaCircuit();
    try {
      seenExaBodies.length = 0;
      await searchExaRich('GLP-1 trial', { apiKey: 'exa-direct-key', limit: 25, request: mockFetch });
      await searchExaRich('GLP-1 trial', { apiKey: 'exa-direct-key', limit: 2, request: mockFetch });
      assert.equal(seenExaBodies.length, 2);
      assert.equal(seenExaBodies[0].numResults, 10, 'direct searchExaRich must cap numResults at 10');
      assert.equal(seenExaBodies[0].contents.highlights, undefined);
      assert.equal(seenExaBodies[1].numResults, 2, 'direct searchExaRich must honor limit=2 without forced floor');
      assert.equal(seenExaBodies[1].contents.highlights, undefined);
    } finally {
      resetExaCircuit();
    }

    // 2. Exa inline site:pubmed.ncbi.nlm.nih.gov directive in query
    resetFederatedSearchState();
    seenExaBodies.length = 0;
    await exaRt.search({
      query: 'site:pubmed.ncbi.nlm.nih.gov GLP-1 pancreatitis cohort',
    }, { ownerId: 'u-exa-site' });
    assert.equal(seenExaBodies.length, 1);
    assert.deepEqual(seenExaBodies[0].includeDomains, ['pubmed.ncbi.nlm.nih.gov']);
    assert.equal(seenExaBodies[0].query.includes('site:'), false, 'site: directive must be lifted cleanly into includeDomains');

    // 3. Parallel runtime with include_domains & published_from
    resetFederatedSearchState();
    const parRt = createCrossCheckRuntime({
      stateDir,
      rawConfig: { retrieval: { tier: 'paid' } },
      resolveCredential: async ref => (ref === 'BEAR_PARALLEL_API_KEYS' ? 'par-acad-key' : undefined),
      federatedSearch: (params, opts) => federatedSearch(params, { ...opts, request: mockFetch, cache: false }),
      routing: { planProvidersForMode, inferSearchMode: () => 'biomed' },
    });
    const parOut = await parRt.search({
      query: 'semaglutide cardiovascular outcomes obesity without diabetes',
      include_domains: ['nejm.org', 'pubmed.ncbi.nlm.nih.gov'],
      published_from: '2023-01-01',
    }, { ownerId: 'u-par' });

    assert.equal(seenParallelBodies.length, 1);
    assert.deepEqual(
      seenParallelBodies[0].advanced_settings?.source_policy?.include_domains,
      ['nejm.org', 'pubmed.ncbi.nlm.nih.gov'],
    );
    assert.equal(seenParallelBodies[0].advanced_settings?.source_policy?.after_date, '2023-01-01');
    assert.ok(parOut.providers_queried.includes('parallel_paid'));
    assert.equal(parOut.results[0].identifiers.doi, '10.1056/nejmoa2307563');
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[Firecrawl 可选全文抓取] PMC/PDF 零成本优先、Firecrawl /v2/scrape 网页全文提取、付费墙残片拦截与 bear_review 闭环', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'fc-reader-'));
  let firecrawlCalls = 0;
  let firecrawlMode = 'fulltext';

  const articleMarkdown = [
    '# Randomized Trial of Oral GLP-1 Therapy in Obesity',
    '',
    '## Methods',
    'We enrolled 680 adults across 24 clinical sites randomized 1:1 to oral therapy (n = 340) or matching placebo (n = 340) for 68 weeks of double-blind follow-up. Randomization was stratified by baseline BMI and sex, with pre-specified primary endpoint assessment at week 68 under intention-to-treat principles.',
    '',
    '## Results',
    'At week 68, mean body-weight change from baseline was -15.1% in the oral therapy group compared with -2.4% in the placebo group (estimated treatment difference, -12.7 percentage points; 95% CI, -14.2 to -11.2; P < 0.001). In the pre-specified subgroup with baseline BMI >= 35, mean weight reduction was -16.8% versus -2.1% with placebo. Gastrointestinal adverse events were mostly mild-to-moderate nausea during dose escalation.',
    '',
    '## Discussion',
    'These findings demonstrate clinically meaningful weight reduction in non-diabetic adults with obesity when combined with lifestyle counseling over 68 weeks of treatment.',
  ].join('\n');

  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      if (req.url === '/v2/scrape' && req.method === 'POST') {
        firecrawlCalls += 1;
        assert.equal(req.headers.authorization, 'Bearer fc_test_secret_token');
        const body = JSON.parse(raw);
        assert.deepEqual(body.formats, ['markdown']);
        assert.equal(body.onlyMainContent, true);
        res.writeHead(200, { 'content-type': 'application/json' });
        if (firecrawlMode === 'paywall_stub') {
          res.end(JSON.stringify({
            success: true,
            data: {
              markdown: '# Institutional Login Required\n\nPurchase this article or access through your institution to read the full version.',
              metadata: { title: 'Paywalled Teaser', sourceURL: body.url, statusCode: 200 },
            },
          }));
          return;
        }
        res.end(JSON.stringify({
          success: true,
          data: {
            markdown: articleMarkdown,
            metadata: {
              title: 'Randomized Trial of Oral GLP-1 Therapy in Obesity',
              sourceURL: 'https://www.nejm.org/doi/full/10.1056/NEJMoa2499999',
              statusCode: 200,
            },
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const fcBaseUrl = `http://127.0.0.1:${srv.address().port}`;

  const customRequest = async (url, init) => {
    const u = String(url);
    if (u.startsWith(fcBaseUrl)) return fetch(url, init);
    if (u.includes('api.openalex.org/works/https://doi.org/10.1056%2Fnejmoa2499999')) {
      return new Response(JSON.stringify({
        id: 'https://openalex.org/W2499999',
        doi: 'https://doi.org/10.1056/nejmoa2499999',
        title: 'Randomized Trial of Oral GLP-1 Therapy in Obesity',
        publication_year: 2025,
        authorships: [{ author: { display_name: 'Elena Rostova' } }],
        open_access: { is_oa: false },
        locations: [{ is_oa: false, landing_page_url: 'https://www.nejm.org/doi/full/10.1056/NEJMoa2499999', pdf_url: null }],
        abstract_inverted_index: { Oral: [0], therapy: [1], reduced: [2], body: [3], weight: [4], compared: [5], with: [6], placebo: [7], in: [8], adults: [9], with: [10], obesity: [11] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.openalex.org/works/https://doi.org/10.1000%2Fpmc-free')) {
      return new Response(JSON.stringify({
        id: 'https://openalex.org/WPMC1',
        doi: 'https://doi.org/10.1000/pmc-free',
        title: 'Free PMC Indexed Study',
        publication_year: 2024,
        open_access: { is_oa: true },
        ids: { pmcid: 'PMC7654321' },
        locations: [{ is_oa: true, landing_page_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC7654321/' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected request URL: ${u}`);
  };

  try {
    // 1. Without Firecrawl key, closed DOI returns abstract_only (OA_NOT_OPEN_ACCESS) with 0 Firecrawl calls
    const readerNoKey = createOpenAccessReader({
      stateRoot: join(stateDir, 'nokey'),
      firecrawlBaseUrl: fcBaseUrl,
      resolveFirecrawlKey: async () => '',
      request: customRequest,
    });
    const noKeyRes = await readerNoKey.readOpenAccess({ doi: '10.1056/NEJMoa2499999', query: 'body-weight change week 68' });
    assert.equal(noKeyRes.status, 'abstract_only');
    assert.equal(noKeyRes.source.read_scope, 'abstract_only');
    assert.equal(firecrawlCalls, 0);

    // 2. With Firecrawl key, PMC paper STILL uses free JATS XML first (0 Firecrawl calls!)
    const readerWithKey = createOpenAccessReader({
      stateRoot: join(stateDir, 'withkey'),
      firecrawlBaseUrl: fcBaseUrl,
      resolveFirecrawlKey: async () => 'fc_test_secret_token',
      fetchOpenArticle: async () => ({
        text: 'PMC JATS full text body with n = 120 participants showing 42% response rate.',
        sections: [{ id: 'sec-results', title: 'Results', start: 0, end: 76 }],
      }),
      request: customRequest,
    });
    const pmcRes = await readerWithKey.readOpenAccess({ doi: '10.1000/pmc-free', query: 'response rate' });
    assert.equal(pmcRes.status, 'ready');
    assert.equal(pmcRes.source.read_scope, 'full_text');
    assert.equal(firecrawlCalls, 0, 'PMC JATS availability must bypass Firecrawl completely');

    // 3. With Firecrawl key, non-PMC DOI scrapes full-text Markdown via Firecrawl and binds deterministically in bear_review!
    const rt = createCrossCheckRuntime({
      stateDir: join(stateDir, 'rt'),
      externalReader: readerWithKey,
    });
    const fcRead = await rt.read({
      doi: '10.1056/NEJMoa2499999',
      query: 'mean body-weight change week 68',
      qualifier_query: 'subgroup baseline BMI 35',
    }, { ownerId: 'fc-user' });

    assert.equal(firecrawlCalls, 1);
    assert.equal(fcRead.status, 'ready');
    assert.ok(['full_text', 'excerpt'].includes(fcRead.source.read_scope));
    assert.ok(fcRead.evidence_cards.length >= 1);
    assert.ok(fcRead.evidence_cards.some(c => (c.quote || '').includes('-15.1%')));
    assert.equal(fcRead.design_coverage.has_sample_counts, true);

    const cardId = fcRead.evidence_cards.find(c => (c.quote || '').includes('-15.1%')).evidence_id;
    const draft = 'At week 68, oral therapy reduced mean body weight by 18.5% compared with 2.4% with placebo.';
    const rev = await rt.review({
      draft,
      done: true,
      sentences: [{
        original: draft,
        text: 'At week 68, mean body-weight change from baseline was -15.1% in the oral therapy group compared with -2.4% in the placebo group.',
        excerpts: [cardId],
      }],
    }, { ownerId: 'fc-user', sessionMessages: null });
    assert.equal(rev.ok, true);
    assert.equal(rev.items[0].decision, 'revise');

    // 4. Paywall / institutional login stub from Firecrawl must be rejected and fall back to abstract_only
    firecrawlMode = 'paywall_stub';
    const readerStub = createOpenAccessReader({
      stateRoot: join(stateDir, 'stub'),
      firecrawlBaseUrl: fcBaseUrl,
      resolveFirecrawlKey: async () => 'fc_test_secret_token',
      request: customRequest,
    });
    const stubRes = await readerStub.readOpenAccess({ doi: '10.1056/NEJMoa2499999' });
    assert.equal(stubRes.status, 'abstract_only', 'paywall stub must never be promoted to full_text');
    assert.equal(stubRes.degradations[0].reason_code, 'FIRECRAWL_PAYWALL_OR_STUB');
    rt.dispose();
  } finally {
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[真网问题回归] 纯中文检索屏蔽泛词噪音触发玻尔桥接，且 include_domains 仅路由 Exa/Parallel 不误调玻尔', async () => {
  resetFederatedSearchState();
  const stateDir = await mkdtemp(join(tmpdir(), 'v312-live-regress-'));
  let bohrCalls = 0;
  let exaCalls = 0;
  const seenExaBodies = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('open.bohrium.com')) {
      bohrCalls += 1;
      if ((init.method || 'GET').toUpperCase() === 'POST') {
        return new Response(JSON.stringify({ code: 0, data: { task_id: 'bh-cn-1' } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        code: 0,
        data: {
          status: 'done',
          items: [{
            title: 'Ferroptosis in hepatic stellate cells drives attenuation of liver fibrosis',
            doi: '10.1038/s41418-024-01322-5',
            abstract: 'Inhibition of GPX4 triggers ferroptosis in activated hepatic stellate cells and reduces collagen deposition in liver fibrosis models.',
            authors: ['Lin Wei'],
            year: 2024,
            journal: 'Cell Death & Differentiation',
            selectScore: 95,
          }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u === 'https://api.exa.ai/search') {
      exaCalls += 1;
      seenExaBodies.push(JSON.parse(String(init.body || '{}')));
      return new Response(JSON.stringify({
        requestId: 'exa-dom-1',
        results: [{
          title: 'Semaglutide and Cardiovascular Outcomes in Obesity without Diabetes',
          url: 'https://pubmed.ncbi.nlm.nih.gov/37952131/',
          publishedDate: '2023-11-11T00:00:00.000Z',
          text: 'DOI: 10.1056/NEJMoa2307563. Weekly semaglutide 2.4 mg reduced major cardiovascular events (6.5% vs 8.0%; HR 0.80).',
          highlights: ['Weekly semaglutide 2.4 mg reduced major cardiovascular events (HR 0.80).'],
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.crossref.org/works')) {
      return new Response(JSON.stringify({
        message: {
          items: [{
            DOI: '10.1016/j.ijfoodmicro.2026.112209',
            title: ['Antifungal efficacy and mechanism of cell-free supernatant derived from Aspergillus niger'],
            abstract: '<jats:p>This study evaluates the antifungal mechanism of cell-free supernatant against food spoilage fungi.</jats:p>',
            issued: { 'date-parts': [[2026]] },
          }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.openalex.org/works')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ resultList: { result: [] }, esearchresult: { idlist: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    // 1. Chinese query with generic '机制/细胞/研究' must NOT accept food microbiology 'mechanism' noise
    const bohrOnlyRt = createCrossCheckRuntime({
      stateDir: join(stateDir, 'bohr'),
      rawConfig: { retrieval: { tier: 'paid', bohr: { policy: 'gap_or_deep', transport: 'http', poll_interval_ms: 10, timeout_ms: 2000 } } },
      resolveCredential: async ref => (ref === 'BEAR_BOHRIUM_ACCESS_KEY' ? 'bh-test-ak' : undefined),
      federatedSearch: (params, opts) => federatedSearch(params, { ...opts, request: mockFetch, cache: false }),
      routing: { planProvidersForMode, inferSearchMode: () => 'auto' },
    });
    const cnOut = await bohrOnlyRt.search({
      query: '铁死亡调控肝星状细胞活化与肝纤维化机制研究',
      depth: 'standard',
      limit: 6,
    }, { ownerId: 'u-cn-regress' });
    assert.equal(bohrCalls >= 1, true, 'must auto-bridge once to bohr_paid when open sources only return weak mechanism noise');
    assert.ok(cnOut.providers_queried.includes('bohr_paid'));
    assert.equal(cnOut.results[0].identifiers.doi, '10.1038/s41418-024-01322-5');

    // 2. Both Bohr + Exa configured, include_domains specified -> MUST route ONLY to exa_paid (0 Bohr calls!)
    resetFederatedSearchState();
    bohrCalls = 0;
    const bothRt = createCrossCheckRuntime({
      stateDir: join(stateDir, 'both'),
      rawConfig: { retrieval: { tier: 'paid', bohr: { policy: 'gap_or_deep', transport: 'http', poll_interval_ms: 10, timeout_ms: 2000 } } },
      resolveCredential: async ref => {
        if (ref === 'BEAR_BOHRIUM_ACCESS_KEY') return 'bh-test-ak';
        if (ref === 'BEAR_EXA_API_KEYS') return 'exa-test-key';
        return undefined;
      },
      federatedSearch: (params, opts) => federatedSearch(params, { ...opts, request: mockFetch, cache: false }),
      routing: { planProvidersForMode, inferSearchMode: () => 'biomed' },
    });
    const domOut = await bothRt.search({
      query: 'semaglutide cardiovascular outcomes SELECT trial',
      include_domains: ['pubmed.ncbi.nlm.nih.gov'],
      use_advanced: true,
      limit: 6,
    }, { ownerId: 'u-dom-regress' });
    assert.equal(bohrCalls, 0, 'include_domains call must not invoke bohr_paid');
    assert.equal(exaCalls, 1);
    assert.deepEqual(domOut.providers_queried, ['exa_paid']);
    assert.deepEqual(seenExaBodies[0].includeDomains, ['pubmed.ncbi.nlm.nih.gov']);
    assert.equal(domOut.results[0].identifiers.pmid, '37952131');
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
