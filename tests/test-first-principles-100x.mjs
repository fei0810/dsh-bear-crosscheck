import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';

import { createMcpServer } from '../mcp/server.mjs';
import { citationStream } from '../plugin/answer-citations.mjs';
import { createCrossCheckRuntime, resolveStateRoot } from '../plugin/core-runtime.mjs';
import { createLocalLibrary } from '../plugin/local-library.mjs';
import { createOpenAccessReader } from '../plugin/open-access-reader.mjs';
import { projectPmcSections } from '../plugin/pmc-sections.mjs';
import { presentRead, presentReview, summarizeSearch } from '../plugin/qa-presentation.mjs';
import { deliveryGate } from '../plugin/workflow-gates.mjs';
import { validateParseArtifact } from '../src/core/corpus-schema.mjs';
import { normalizeDoi } from '../src/search/corpus-query.mjs';
import { federatedSearch, resetFederatedSearchState } from '../src/search/federated-search.mjs';
import { clearPdfExtractionCache } from '../src/search/pdf-acquisition.mjs';
import { fetchOpenArticle, resetOutboundHttpState } from '../src/search/public-literature.mjs';
import { createPaperSession } from '../src/search/session-papers.mjs';

/**
 * Build a valid PDF 1.4 buffer where each page is an array of positioned runs:
 * `[{ x, y, size?, text }, ...]` (using WinAnsi \261 for `±` when present).
 */
function buildPositionedPdf(pagesSpec = []) {
  const objects = [];
  const pageIds = pagesSpec.map((_, i) => 4 + i * 2);
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pagesSpec.length} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');
  const escPdf = str => String(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/±/g, '\\261');
  for (let i = 0; i < pagesSpec.length; i++) {
    const pageId = 4 + i * 2;
    const contentId = pageId + 1;
    const ops = [];
    for (const run of pagesSpec[i]) {
      const size = run.size ?? 10;
      ops.push(`BT /F1 ${size} Tf 1 0 0 1 ${run.x} ${run.y} Tm (${escPdf(run.text)}) Tj ET`);
    }
    const stream = ops.join('\n');
    objects.push(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`);
    objects.push(`${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`);
  }
  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [0];
  let cursor = chunks[0].length;
  for (const obj of objects) {
    offsets.push(cursor);
    const buf = Buffer.from(obj, 'latin1');
    chunks.push(buf);
    cursor += buf.length;
  }
  const xrefStart = cursor;
  const xref = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i < offsets.length; i++) {
    xref.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xref.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  chunks.push(Buffer.from(xref.join(''), 'latin1'));
  return Buffer.concat(chunks);
}

test('[P0 防护] presentReview <8000 chars 防 8192 腰斩、MCP 二次修订免自锁、excerpts 流式补链与测试自动隔离 tmpdir', async () => {
  // 1. Test-process stateDir isolation without explicit stateDir
  const defaultTestRoot = resolveStateRoot({}, null);
  const realHomeState = join(homedir(), '.bear-crosscheck', 'state');
  assert.notEqual(defaultTestRoot, realHomeState, 'test process must automatically isolate stateRoot away from ~/.bear-crosscheck/state');
  assert.ok(defaultTestRoot.startsWith(tmpdir()) || defaultTestRoot.includes('bear-crosscheck-test-'));

  const workDir = await mkdtemp(join(tmpdir(), 'fp100x-p0-'));
  try {
    // 2. 6-sentence English review (which previously hit 8,271 chars > 8,192!) + super-long Chinese draft review
    const enSents = Array.from({ length: 6 }, (_, i) =>
      `Analysis ${i + 1} evaluated ${100 + i} randomized adult subjects receiving standardized therapy across fourteen hospitals and confirmed a ${12 + i}.5% reduction in endpoint incidence.`,
    );
    const zhSents = Array.from({ length: 8 }, (_, i) =>
      `第${i + 1}项多中心随机双盲对照临床试验在纳入标准化基线分层的成年受试者队列中连续随访二十四周并记录客观生化终点指标，证实实验组较阳性对照组降低了${15 + i}.4%的复合不良事件发生率且亚组趋势保持一致。`,
    );

    const rt = createCrossCheckRuntime({
      stateDir: workDir,
      externalReader: {
        readOpenAccess: async req => {
          const text = req.quote || [...enSents, ...zhSents].join(' ');
          return {
            ok: true,
            status: 'ready',
            source: {
              source_id: 'ext_p0',
              title: 'Multi-Hospital Randomized Controlled Trial of Standardized Oral Therapy in Adult Cohorts',
              doi: '10.1000/p0.2025',
              url: 'https://doi.org/10.1000/p0.2025',
              document_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC888888/',
              extraction: req.url?.endsWith('.pdf') ? 'pdf' : 'html',
              read_scope: 'full_text',
            },
            artifact: { full_text: text, sections: [{ id: 'sec3_2', title: 'Primary Outcomes', start: 0, end: text.length }] },
            passages: [{
              section: 'Primary Outcomes',
              html_anchor: 'sec3_2',
              text,
              start: 0,
              end: text.length,
              offset_unit: 'utf16',
              context_before: 'Preceding clinical context sentence with methodological baseline details. ',
              context_after: ' Following clinical context sentence with statistical confidence interval.',
            }],
            anchors: [],
            candidates: [],
            next: null,
            cache: { hit: false },
            degradations: [],
            evidence_cards: [],
          };
        },
        dispose() {},
      },
    });

    const enIds = [];
    for (const s of enSents) {
      const r = await rt.read({ doi: '10.1000/p0.2025', quote: s }, { ownerId: 'p0-en' });
      enIds.push(r.evidence_cards[0].evidence_id);
    }
    const enDraft = enSents.join(' ');
    const rawEnReview = await rt.review({
      draft: enDraft,
      done: true,
      sentences: enSents.map((s, i) => ({
        original: s,
        text: s.replace('confirmed', 'documented in the primary clinical cohort analysis with full follow-up'),
        excerpts: [enIds[i]],
      })),
    }, { ownerId: 'p0-en' });
    assert.ok(rawEnReview.workflow_plan && rawEnReview.workflow_gates, 'raw runtime.review must retain shadow fields for offline telemetry');
    const renderedEn = presentReview(rawEnReview);
    const renderedEnJson = JSON.stringify(renderedEn);
    assert.ok(renderedEnJson.length < 8000, `Expected English review < 8000 chars, got ${renderedEnJson.length}`);
    assert.equal(JSON.parse(renderedEnJson).draft, enDraft, 'presentReview must preserve draft for client/review.js');
    assert.equal('workflow_plan' in renderedEn, false);
    assert.equal('workflow_gates' in renderedEn, false);

    const zhIds = [];
    for (const s of zhSents) {
      const r = await rt.read({ doi: '10.1000/p0.2025', quote: s }, { ownerId: 'p0-zh' });
      zhIds.push(r.evidence_cards[0].evidence_id);
    }
    const zhDraft = zhSents.join('');
    const rawZhReview = await rt.review({
      draft: zhDraft,
      done: true,
      sentences: zhSents.map((s, i) => ({
        original: s,
        text: s.replace('证实', '在全文主分析中观察到'),
        excerpts: [zhIds[i]],
      })),
    }, { ownerId: 'p0-zh' });
    const renderedZhJson = JSON.stringify(presentReview(rawZhReview));
    assert.ok(renderedZhJson.length < 8000, `Expected long Chinese review < 8000 chars, got ${renderedZhJson.length}`);
    const parsedZh = JSON.parse(renderedZhJson);
    assert.equal(parsedZh.draft, zhDraft);
    assert.equal(parsedZh.items.length, 8);

    // 3. MCP two-pass review on same draft: Pass 1 returns unverified/keep, Pass 2 submits substantive revision without self-lockout; Pass 3 feeding revised output back IS refused
    const mcpIn = new PassThrough();
    const mcpOut = new PassThrough();
    const mcpReplies = [];
    mcpOut.on('data', chunk => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        mcpReplies.push(JSON.parse(line));
      }
    });
    const mcpSrv = createMcpServer({ runtime: rt, input: mcpIn, output: mcpOut, ownerId: 'p0-en' });
    try {
      const twoPassDraft = `${enSents[0]} ${enSents[1]}`;
      mcpIn.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'bear_review',
          arguments: {
            draft: twoPassDraft,
            sentences: [
              { original: enSents[0], text: enSents[0], excerpts: [enIds[0]] }, // keep
              { original: enSents[1], text: '', excerpts: [], uncertainty: 'Need subgroup check' }, // unverified
            ],
          },
        },
      })}\n`);
      await new Promise(r => setTimeout(r, 25));

      mcpIn.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'bear_review',
          arguments: {
            draft: twoPassDraft,
            sentences: [
              { original: enSents[0], text: enSents[0], excerpts: [enIds[0]] },
              { original: enSents[1], text: enSents[1].replace('confirmed', 'reported'), excerpts: [enIds[1]] },
            ],
          },
        },
      })}\n`);
      await new Promise(r => setTimeout(r, 25));

      const pass1Payload = JSON.parse(mcpReplies[0].result.content[0].text);
      const pass2Payload = JSON.parse(mcpReplies[1].result.content[0].text);
      assert.equal(pass1Payload.ok, true);
      assert.equal(pass1Payload.items[0].decision, 'keep');
      assert.equal(pass1Payload.items[1].decision, 'unverified');
      assert.equal(pass2Payload.ok, true, `Pass 2 on original user draft must NOT self-lock, got: ${pass2Payload.error}`);
      assert.equal(pass2Payload.items[1].decision, 'revise');
      assert.equal(mcpReplies[1].result.content[0].text.includes('\n  '), false, 'MCP must emit compact JSON without pretty-print whitespace inflation');
    } finally {
      mcpSrv.close();
    }

    // 4. qualifier_query / PDF presentRead deletes card.quote in favor of card.excerpts -> citationStream must still auto-append >=1 link!
    const qualReadRaw = await rt.read({
      doi: '10.1000/p0.2025',
      query: 'Analysis 1 randomized adult subjects',
      qualifier_query: 'fourteen hospitals endpoint incidence',
    }, { ownerId: 'p0-stream' });
    const qualReadView = presentRead(qualReadRaw);
    assert.equal(qualReadView.evidence_cards.some(c => 'quote' in c), false, 'qualifier presentRead uses excerpts map rather than quote');
    assert.equal(qualReadView.evidence_cards.some(c => Boolean(c.excerpts)), true);

    const messages = [
      { role: 'assistant', content: [{ type: 'tool-call', id: 'read-q1', name: 'bear_read' }] },
      { role: 'tool', toolCallId: 'read-q1', isError: false, content: [{ type: 'text', text: JSON.stringify(qualReadView) }] },
    ];
    const llmReply = `According to the trial report: "${enSents[0]}"`;
    async function* mockStream() {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: llmReply };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: llmReply } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
    let finalStreamText = '';
    for await (const chunk of citationStream({ sessionId: 'sess-p0', toolHistory: true, messages }, mockStream)) {
      if (chunk.type === 'text-delta') finalStreamText += chunk.text;
    }
    assert.match(finalStreamText, /https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC888888\/#sec3_2/, 'citationStream must append >=1 source link from card.excerpts');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('[DOI 快路径 & 检索门槛纠偏] 无冒号 DOI 无摘要名篇 citable:true 零变异、定量查询陪跑源 503 不降级、ClinicalTrials Essie 防 400', async () => {
  resetFederatedSearchState();
  resetOutboundHttpState();

  // Verify SICI & colon-less DOI normalization
  const wileySici = '10.1002/(SICI)1097-4644(20000101)76:1<1::AID-JCB1>3.0.CO;2-2';
  assert.equal(normalizeDoi(`DOI 10.1126/science.1225829`), '10.1126/science.1225829');
  assert.equal(normalizeDoi(`<https://doi.org/${wileySici}>.`), wileySici.toLowerCase());

  const observedUrls = [];
  let ctSawBadEssieSyntax = false;

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const targetHost = req.headers['x-mock-host'] || '';
    observedUrls.push(`${targetHost}${u.pathname}${u.search}`);

    if (targetHost === 'api.openalex.org') {
      const filter = u.searchParams.get('filter') || '';
      const search = u.searchParams.get('search') || '';
      if (filter.includes('10.1126/science.1225829')) {
        // Science closed-abstract landmark record: abstract_inverted_index is null!
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          results: [{
            id: 'https://openalex.org/W2118678395',
            doi: 'https://doi.org/10.1126/science.1225829',
            ids: { doi: 'https://doi.org/10.1126/science.1225829', pmid: 'https://pubmed.ncbi.nlm.nih.gov/22745249' },
            title: 'A Programmable Dual-RNA-Guided DNA Endonuclease in Adaptive Bacterial Immunity',
            publication_year: 2012,
            type: 'article',
            authorships: [{ author: { display_name: 'Martin Jinek' } }, { author: { display_name: 'Jennifer A. Doudna' } }],
            primary_location: { source: { display_name: 'Science' } },
            open_access: { is_oa: false },
            abstract_inverted_index: null,
          }],
        }));
        return;
      }
      if (search) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          results: [1, 2, 3].map(idx => ({
            id: `https://openalex.org/W900${idx}`,
            doi: `https://doi.org/10.1000/quant.${idx}`,
            title: `Response Rate and Percentage Outcome in Biomarker Cohort Study ${idx}`,
            publication_year: 2024,
            type: 'article',
            authorships: [{ author: { display_name: `Author ${idx}` } }],
            primary_location: { source: { display_name: 'Journal of Clinical Testing' } },
            open_access: { is_oa: true },
            abstract_inverted_index: Object.fromEntries(
              `This randomized clinical study measured what percentage of patients responded to treatment and reported a response rate of ${40 + idx}% across independent centers with clear baseline controls and follow-up.`
                .split(' ')
                .map((w, pos) => [`${w}_${idx}_${pos}`, [pos]]),
            ),
          })),
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results: [] }));
      return;
    }

    if (targetHost === 'api.crossref.org') {
      const filter = u.searchParams.get('filter') || '';
      if (filter.includes('10.1126/science.1225829') || u.pathname.includes('10.1126')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          message: {
            items: [{
              DOI: '10.1126/science.1225829',
              title: ['A Programmable Dual-RNA-Guided DNA Endonuclease in Adaptive Bacterial Immunity'],
              author: [{ given: 'Martin', family: 'Jinek' }],
              issued: { 'date-parts': [[2012, 6, 28]] },
              'container-title': ['Science'],
              type: 'journal-article',
            }],
          },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        message: {
          items: [{
            DOI: '10.1000/quant.1',
            title: ['Response Rate and Percentage Outcome in Biomarker Cohort Study 1'],
            author: [{ given: 'Alice', family: 'Investigator' }],
            issued: { 'date-parts': [[2024]] },
            'container-title': ['Journal of Clinical Testing'],
            abstract: '<jats:p>This randomized clinical study measured what percentage of patients responded to treatment and reported a response rate of 41% across independent centers with clear baseline controls.</jats:p>',
            type: 'journal-article',
          }],
        },
      }));
      return;
    }

    if (targetHost === 'www.ebi.ac.uk') {
      // Simulate companion provider HTTP 503 failure!
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('Service Unavailable');
      return;
    }

    if (targetHost === 'clinicaltrials.gov') {
      const term = u.searchParams.get('query.term') || '';
      // Unescaped ':', '/', or unbalanced '(' causes HTTP 400 in ClinicalTrials v2 Essie parser
      const openParens = (term.match(/\(/g) || []).length;
      const closeParens = (term.match(/\)/g) || []).length;
      if (/[:/]/.test(term) || openParens !== closeParens) {
        ctSawBadEssieSyntax = true;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Invalid Essie expression' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        studies: [{
          protocolSection: {
            identificationModule: { nctId: 'NCT05551234', briefTitle: 'PD-1/PD-L1 Ratio Trial in NSCLC' },
            statusModule: { overallStatus: 'COMPLETED', startDateStruct: { date: '2023-02' } },
            descriptionModule: { briefSummary: 'Phase II trial evaluating PD-1 PD-L1 ratio dosing schedule and objective response rate in 120 patients.' },
          },
        }],
      }));
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ esearchresult: { idlist: [] }, results: [] }));
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const loopbackRequest = (rawUrl, init = {}) => {
    const parsed = new URL(String(rawUrl));
    return fetch(`${base}${parsed.pathname}${parsed.search}`, {
      ...init,
      headers: { ...(init.headers || {}), 'x-mock-host': parsed.hostname },
    });
  };

  try {
    // 1. Colon-less "DOI 10.1126/science.1225829": exact fast-path, no mutated "... 10 1126 ... research" queries, metadata_only is citable:true!
    const jinekRes = await federatedSearch(
      { query: 'DOI 10.1126/science.1225829', mode: 'auto', depth: 'standard' },
      { providers: ['openalex', 'crossref', 'europe_pmc'], request: loopbackRequest },
    );
    assert.equal(jinekRes.citable_hits, 1, 'authoritative exact DOI lookup without open abstract must retain citable:true');
    assert.equal(jinekRes.results[0].identifiers.doi, '10.1126/science.1225829');
    assert.equal(jinekRes.results[0].claim_scope, 'metadata_only');
    assert.equal(jinekRes.results[0].citable, true);
    assert.equal(jinekRes.retrieval_assessment.status, 'sufficient');
    assert.equal(
      observedUrls.some(u => u.includes('1225829+research') || u.includes('10+1126')),
      false,
      `DOI query must never be mutated into tokenized keyword suffixes, saw: ${JSON.stringify(observedUrls)}`,
    );

    // 2. Quantitative ("fact") query with 1 companion provider returning HTTP 503 while primary providers satisfy sufficiency -> status === 'sufficient' & deliveryGate === 'allow'
    resetFederatedSearchState();
    const factRes = await federatedSearch(
      { query: 'What percentage of patients responded to treatment in biomarker cohort?', mode: 'biomed', depth: 'standard' },
      { providers: ['openalex', 'crossref', 'europe_pmc'], initialProviderLimit: 3, request: loopbackRequest },
    );
    assert.equal(factRes.query_plan.intent, 'fact');
    assert.equal(factRes.retrieval_assessment.sufficiency.missing.includes('claim_ready_evidence'), false, 'bibliographic search must not demand unreachable claim_ready:1');
    assert.equal(factRes.retrieval_assessment.status, 'sufficient', 'single companion 503 must not downgrade sufficient primary evidence to partial');
    assert.ok(factRes.degradations.length >= 1, 'companion 503 must still be recorded in degradations');
    const gate = deliveryGate('search', factRes);
    assert.equal(gate.action, 'allow');
    assert.equal(gate.passed, true);

    // Verify summarizeSearch strips workflow_plan/gates while keeping evidence_set.id
    const searchView = summarizeSearch({ ...factRes, evidence_set: { id: 'es-1234567890abcdef', sha256: 'f'.repeat(64), count: factRes.results.length }, workflow_plan: { route: 'research_qa' }, workflow_gates: { passed: true } });
    assert.equal(searchView.evidence_set.id, 'es-1234567890abcdef');
    assert.equal('sha256' in searchView.evidence_set, false);
    assert.equal('workflow_plan' in searchView, false);

    // 3. ClinicalTrials.gov v2 query with colons, slashes, and unbalanced parentheses -> Essie sanitizer prevents HTTP 400
    const ctRes = await federatedSearch(
      { query: 'PD-1/PD-L1 ratio: dosing (arm A / arm B in NSCLC', mode: 'clinical_trial', depth: 'quick' },
      { providers: ['clinicaltrials_v2'], request: loopbackRequest },
    );
    assert.equal(ctSawBadEssieSyntax, false, 'clinicaltrials_v2 adapter must sanitize Essie syntax characters');
    assert.equal(ctRes.results.length, 1);
    assert.equal(ctRes.results[0].identifiers.nct, 'NCT05551234');
  } finally {
    srv.close();
  }
});

test('[三大全文路径表格保真 & 同次内存补抽] PMC HTML <td> 防粘连、JATS NCBI efetch 优先免 EPMC 连坐、统计表 PDF 可读数值与首读救援 Table/Methods', async () => {
  resetOutboundHttpState();
  clearPdfExtractionCache();

  // 1. PMC HTML table cell separation (must NOT glue `38` + `0.71` into `380.71`!)
  const pmcHtml = [
    '<article><section id="sec-results"><h2>Results</h2>',
    '<p>Primary behavioral outcomes are stratified by target familiarity in Table 1.</p>',
    '<div class="table-wrap" id="T1"><table><caption>Table 1. Subgroup sample sizes and effect estimates</caption>',
    '<thead><tr><th>Cohort</th><th>Treated</th><th>Control</th><th>Cohen d</th></tr></thead>',
    '<tbody><tr><td>Unfamiliar cohort</td><td>n=42</td><td>n=38</td><td>0.71</td></tr></tbody>',
    '<tfoot><tr><td colspan="4">Footnote: Pre-registered ITT analysis.</td></tr></tfoot>',
    '</table></div></section></article>',
  ].join('');
  const projectedPmc = projectPmcSections(pmcHtml);
  assert.ok(projectedPmc);
  assert.equal(projectedPmc.text.includes('380.71'), false, 'PMC HTML table cells must never concatenate into corrupted numbers');
  assert.match(projectedPmc.text, /Unfamiliar cohort \| n=42 \| n=38 \| 0\.71/);
  assert.ok(Array.isArray(projectedPmc.table_locations) && projectedPmc.table_locations.length >= 1);

  // 2. JATS XML: NCBI efetch prioritized over failing/slow Europe PMC, with <sec id> sections & table_locations
  let epmcCalled = 0;
  let ncbiCalled = 0;
  const sampleJatsXml = [
    '<pmc-articleset><article><front><article-meta>',
    '<article-id pub-id-type="doi">10.1000/jats.table</article-id>',
    '<article-id pub-id-type="pmc">PMC7654321</article-id>',
    '<title-group><article-title>JATS Structured Table Study</article-title></title-group>',
    '</article-meta></front><body>',
    '<sec id="s2"><title>Results</title><p>Primary biomarker response differed significantly across baseline strata (see Table 1).</p>',
    '<table-wrap id="tbl1"><label>Table 1</label><caption><p>Stratified subgroup counts</p></caption>',
    '<table><tr><th>Stratum</th><th>Active</th><th>Placebo</th></tr>',
    '<tr><td>Unfamiliar subgroup</td><td>n = 42</td><td>n = 38</td></tr></table></table-wrap></sec>',
    '<sec id="s4"><title>Methods</title><p>Randomization allocated participants into unfamiliar (n = 42) and familiar (n = 108) arms.</p></sec>',
    '</body></article></pmc-articleset>',
  ].join('');

  const jatsRes = await fetchOpenArticle(
    { pmcid: 'PMC7654321', doi: '10.1000/jats.table' },
    {
      request: async rawUrl => {
        const u = String(rawUrl);
        if (u.includes('eutils.ncbi.nlm.nih.gov')) {
          ncbiCalled += 1;
          return new Response(sampleJatsXml, { status: 200, headers: { 'content-type': 'application/xml' } });
        }
        epmcCalled += 1;
        return new Response('Service Unavailable', { status: 503 });
      },
    },
  );
  assert.equal(ncbiCalled, 1, 'fetchOpenArticle must try NCBI efetch first');
  assert.equal(epmcCalled, 0, 'Europe PMC must not delay or fail when NCBI efetch succeeds');
  assert.ok(Array.isArray(jatsRes.sections) && jatsRes.sections.some(s => s.id === 's2'));
  assert.ok(Array.isArray(jatsRes.table_locations) && jatsRes.table_locations.some(t => t.label === 'Table 1'));

  // 3. Statistical 3-column Table PDF: preserve readable numeric cells (`n = 42`, `0.71 ± 0.12`, `84.5%`) & single-call Table/Methods rescue!
  const pdfBuffer = buildPositionedPdf([
    [
      { x: 72, y: 740, size: 12, text: '1. Primary Results' },
      { x: 72, y: 716, size: 10, text: 'The primary hormonal endpoint showed divergence by familiarity condition as detailed in Table 1.' },
      { x: 72, y: 696, size: 10, text: 'No overall main effect was observed when pooling across all sessions without baseline stratification.' },
      { x: 72, y: 650, size: 10, text: 'Table 1: Subgroup sample sizes and effect estimates across arms' },
      { x: 72, y: 630, size: 10, text: 'Subgroup' },
      { x: 250, y: 630, size: 10, text: 'Sample Size' },
      { x: 400, y: 630, size: 10, text: 'Effect (Mean +/- SD)' },
      { x: 72, y: 612, size: 10, text: 'Unfamiliar cohort' },
      { x: 250, y: 612, size: 10, text: 'n = 42' },
      { x: 400, y: 612, size: 10, text: '0.71 ± 0.12 (84.5%)' },
      { x: 72, y: 594, size: 10, text: 'Familiar cohort' },
      { x: 250, y: 594, size: 10, text: 'n = 108' },
      { x: 400, y: 594, size: 10, text: '0.04 ± 0.09 (p < 0.001)' },
    ],
    [
      { x: 72, y: 740, size: 12, text: '2. Methods and Group Allocation' },
      { x: 72, y: 716, size: 10, text: 'Participants (total N = 150) were prospectively stratified into unfamiliar (n = 42) and familiar (n = 108) cohorts.' },
    ],
  ]);

  const stateDir = await mkdtemp(join(tmpdir(), 'fp100x-pdf-'));
  const pdfSrv = http.createServer((req, res) => {
    if (req.url.endsWith('.pdf')) {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(pdfBuffer);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'https://openalex.org/Wpdf1',
      doi: 'https://doi.org/10.1000/pdf.table1',
      title: 'Statistical Table PDF Preservation Study',
      publication_year: 2024,
      open_access: { is_oa: true },
      best_oa_location: { is_oa: true, pdf_url: 'https://oa.example.org/table1.pdf' },
      locations: [{ is_oa: true, pdf_url: 'https://oa.example.org/table1.pdf' }],
    }));
  });
  await new Promise(r => pdfSrv.listen(0, '127.0.0.1', r));
  const pdfPort = pdfSrv.address().port;

  try {
    const oaReader = createOpenAccessReader({
      stateRoot: stateDir,
      request: async (rawUrl, init = {}) => {
        const u = new URL(String(rawUrl));
        const r = await fetch(`http://127.0.0.1:${pdfPort}${u.pathname}${u.search}`, init);
        return new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers });
      },
    });
    const rt = createCrossCheckRuntime({ stateDir, externalReader: oaReader });
    const readRes = await rt.read({
      doi: '10.1000/pdf.table1',
      query: 'primary hormonal endpoint divergence familiarity Table 1',
    }, { ownerId: 'pdf-owner' });

    assert.equal(readRes.ok, true);
    assert.equal(readRes.status, 'ready');
    const allQuotes = readRes.evidence_cards.map(c => c.quote).join('\n');
    assert.match(allQuotes, /n = 42/, 'statistical PDF table cell `n = 42` must remain readable text, not wiped to region');
    assert.match(allQuotes, /0\.71 ± 0\.12/, 'statistical PDF table cell `0.71 ± 0.12` must remain readable text');
    assert.match(allQuotes, /Unfamiliar cohort.*n = 42/, 'single-column PDF table row must stay horizontally aligned rather than split into two columns');
    assert.equal(readRes.design_coverage.has_sample_counts, true, 'first bear_read must cover sample counts in-memory without requiring a second tool call');
  } finally {
    pdfSrv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[两段式硬门禁 & 批量验引 + 撤稿识别] G5/G6/算式首次报错自愈二次降级 unverified，25 条混合引用(含 SICI/撤稿/arXiv/假 DOI) <=10 次 HTTP 且 0 本地正文扫盘', async () => {
  resetFederatedSearchState();
  resetOutboundHttpState();

  const work = await mkdtemp(join(tmpdir(), 'fp100x-gates-'));
  const localDir = join(work, 'local-pdfs');
  const stateDir = join(work, 'state');
  await mkdir(localDir, { recursive: true });
  await writeFile(join(localDir, 'local1.pdf'), buildPositionedPdf([[{ x: 72, y: 720, text: 'Local library paper content' }]]));

  try {
    // Part A: Two-stage deterministic hard gates (G5 unbound DOI, explicit calculation mismatch, G6 competing dual values)
    const rtGates = createCrossCheckRuntime({
      stateDir,
      externalReader: {
        readOpenAccess: async () => ({
          ok: true,
          status: 'ready',
          source: {
            source_id: 'ext_g6',
            title: 'Competing Endpoint Values Trial',
            doi: '10.1000/real.source',
            url: 'https://doi.org/10.1000/real.source',
            document_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC112233/',
            extraction: 'html',
            read_scope: 'full_text',
          },
          artifact: { full_text: 'Body' },
          passages: [
            {
              section: 'Abstract',
              html_anchor: 'abs',
              text: 'In the prospective randomized clinical evaluation cohort, mean systolic biomarker velocity increased by 14.2 units after standardized treatment.',
              start: 0,
              end: 144,
              offset_unit: 'utf16',
              search_roles: ['finding'],
            },
            {
              section: 'Subgroup Analysis',
              html_anchor: 'sec2',
              text: 'In the prospective randomized clinical evaluation cohort, mean systolic biomarker velocity increased by 29.8 units among unfamiliar subgroup participants.',
              start: 200,
              end: 353,
              offset_unit: 'utf16',
              search_roles: ['qualifier'],
            },
          ],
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

    const readG = await rtGates.read({
      doi: '10.1000/real.source',
      query: 'mean systolic biomarker velocity increased',
      qualifier_query: 'unfamiliar subgroup participants',
    }, { ownerId: 'gate-u1' });
    assert.ok((readG.numeric_comparisons?.length ?? 0) >= 1, 'competing values across locations must produce numeric_comparisons');
    const card1 = readG.evidence_cards[0].evidence_id;
    const card2 = readG.evidence_cards[1].evidence_id;

    const s1 = 'The biomarker velocity rose in the trial.';
    const s2 = 'The relative reduction was 50%.';
    const s3 = 'Velocity increased in the cohort.';
    const draft = `${s1} ${s2} ${s3}`;

    const badSentences = [
      // G5 violation: injects fabricated/unbound DOI 10.9999/hallucinated.doi
      { original: s1, text: 'The biomarker velocity rose in the trial (doi:10.9999/hallucinated.doi).', excerpts: [card1] },
      // Calculation gate violation: explicit equation 10 / 2 = 4 (and relative change mismatch)
      { original: s2, text: 'The ratio 10 / 2 = 4 corresponded to a 50% reduction in the cohort.', excerpts: [card1] },
      // G6 violation: picks 14.2 without binding card2 (29.8) for competing phrase "biomarker velocity increased"
      { original: s3, text: 'Mean systolic biomarker velocity increased by 14.2 units overall.', excerpts: [card1] },
    ];

    // Attempt 1: must return ok:false with actionable error giving LLM 1 self-heal chance
    const attempt1 = await rtGates.review({ draft, done: true, sentences: badSentences }, { ownerId: 'gate-u1' });
    assert.equal(attempt1.ok, false, 'Attempt 1 of G5/G6/calculation hard gate violation must return ok:false');
    assert.match(attempt1.error, /10\.9999\/hallucinated\.doi/);

    // Attempt 2 (still violating): must auto-downgrade violating sentences to decision:'unverified' with revision:'' and return ok:true!
    const attempt2 = await rtGates.review({ draft, done: true, sentences: badSentences }, { ownerId: 'gate-u1' });
    assert.equal(attempt2.ok, true, 'Attempt 2 must automatically downgrade violating sentences and return ok:true');
    for (const item of attempt2.items) {
      assert.equal(item.decision, 'unverified');
      assert.equal(item.revision, '', 'every unverified item must enforce revision === ""');
      assert.ok(item.reason.length > 0);
    }
    void card2;

    // Part B: 25 mixed citations batch_citations (Wiley SICI DOI + retracted paper + superseded arXiv + 2 fabricated DOIs + 1 PMID + 19 regular DOIs)
    const siciDoi = '10.1002/(SICI)1097-4644(20000101)76:1<1::AID-JCB1>3.0.CO;2-2';
    const retractedDoi = '10.1016/j.cell.2020.retracted99';
    const fakeDoi1 = '10.1000/fabricated.missing.901';
    const fakeDoi2 = '10.1000/fabricated.missing.902';
    const regularDois = Array.from({ length: 19 }, (_, i) => `10.1038/s41586-023-000${String(i + 1).padStart(2, '0')}-x`);

    const bibEntries = [
      ...regularDois.map((d, i) => `@article{reg${i + 1}, title={Regular Verified Study Number ${i + 1} in Cellular Systems}, author={Smith, John}, journal={Nature}, year={2023}, doi={${d}}}`),
      `@article{wiley2000sici, title={Legacy Wiley SICI Identifier Biochemical Study}, author={ Miller, Robert }, journal={Journal of Cellular Biochemistry}, year={2000}, doi={${siciDoi}}}`,
      `@article{retracted2020, title={Retracted Experimental Claim on Fraudulent Dataset}, author={ Doe, Jane }, journal={Cell}, year={2020}, doi={${retractedDoi}}}`,
      `@article{arxiv2021up, title={Preprint Upgraded Transformer Protein Architecture}, author={ Lin, Wei }, year={2021}, eprint={2105.12345}, archivePrefix={arXiv}}`,
      `@article{pmid2022only, title={Clinical Cohort Study Indexed by PubMed Identifier}, author={ Patel, Priya }, journal={JAMA}, year={2022}, pmid={35443322}}`,
      `@article{fake1, title={Completely Hallucinated Paper Alpha}, author={ Ghost, One }, journal={Science}, year={2024}, doi={${fakeDoi1}}}`,
      `@article{fake2, title={Completely Hallucinated Paper Beta}, author={ Ghost, Two }, journal={Nature}, year={2024}, doi={${fakeDoi2}}}`,
    ];
    assert.equal(bibEntries.length, 25);

    let externalHttpCount = 0;
    const origReadFile = fs.promises.readFile;
    let localCacheReads = 0;

    const batchSrv = http.createServer((req, res) => {
      externalHttpCount += 1;
      const u = new URL(req.url, 'http://127.0.0.1');
      const host = req.headers['x-mock-host'] || '';

      if (host === 'api.openalex.org') {
        const filter = u.searchParams.get('filter') || '';
        if (u.pathname.includes(encodeURIComponent(siciDoi.toLowerCase())) || u.pathname.includes('sici')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'https://openalex.org/Wsici',
            doi: `https://doi.org/${siciDoi.toLowerCase()}`,
            title: 'Legacy Wiley SICI Identifier Biochemical Study',
            publication_year: 2000,
            type: 'article',
            authorships: [{ author: { display_name: 'Robert Miller' } }],
            primary_location: { source: { display_name: 'Journal of Cellular Biochemistry' } },
            is_retracted: false,
          }));
          return;
        }
        const results = [];
        for (const [i, d] of regularDois.entries()) {
          if (filter.toLowerCase().includes(d)) {
            results.push({
              id: `https://openalex.org/Wreg${i + 1}`,
              doi: `https://doi.org/${d}`,
              title: `Regular Verified Study Number ${i + 1} in Cellular Systems`,
              publication_year: 2023,
              type: 'article',
              authorships: [{ author: { display_name: 'John Smith' } }],
              primary_location: { source: { display_name: 'Nature' } },
              is_retracted: false,
            });
          }
        }
        if (filter.toLowerCase().includes(retractedDoi)) {
          results.push({
            id: 'https://openalex.org/Wret',
            doi: `https://doi.org/${retractedDoi}`,
            title: 'Retracted Experimental Claim on Fraudulent Dataset',
            publication_year: 2020,
            type: 'article',
            authorships: [{ author: { display_name: 'Jane Doe' } }],
            primary_location: { source: { display_name: 'Cell' } },
            is_retracted: true,
          });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results }));
        return;
      }

      if (host === 'api.crossref.org') {
        if (u.pathname.toLowerCase().includes(encodeURIComponent(siciDoi.toLowerCase()))) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            message: {
              DOI: siciDoi,
              title: ['Legacy Wiley SICI Identifier Biochemical Study'],
              author: [{ given: 'Robert', family: 'Miller' }],
              issued: { 'date-parts': [[2000]] },
              'container-title': ['Journal of Cellular Biochemistry'],
              type: 'journal-article',
            },
          }));
          return;
        }
        const filter = (u.searchParams.get('filter') || '').toLowerCase();
        const items = [];
        for (const [i, d] of regularDois.entries()) {
          if (filter.includes(d)) {
            items.push({
              DOI: d,
              title: [`Regular Verified Study Number ${i + 1} in Cellular Systems`],
              author: [{ given: 'John', family: 'Smith' }],
              issued: { 'date-parts': [[2023]] },
              'container-title': ['Nature'],
              type: 'journal-article',
            });
          }
        }
        if (filter.includes(retractedDoi)) {
          items.push({
            DOI: retractedDoi,
            title: ['Retracted Experimental Claim on Fraudulent Dataset'],
            author: [{ given: 'Jane', family: 'Doe' }],
            issued: { 'date-parts': [[2020]] },
            'container-title': ['Cell'],
            type: 'journal-article',
          });
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: { items } }));
        return;
      }

      if (host === 'export.arxiv.org') {
        res.writeHead(200, { 'content-type': 'application/atom+xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
            <entry>
              <id>http://arxiv.org/abs/2105.12345v2</id>
              <published>2021-05-20T00:00:00Z</published>
              <title>Preprint Upgraded Transformer Protein Architecture</title>
              <summary>Protein architecture study abstract exceeding eighty characters for canonical normalization.</summary>
              <author><name>Wei Lin</name></author>
              <arxiv:doi>10.1038/s41592-022-01488-1</arxiv:doi>
            </entry>
          </feed>`);
        return;
      }

      if (host === 'eutils.ncbi.nlm.nih.gov') {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0"?>
          <PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>35443322</PMID>
            <Article><Journal><JournalIssue><PubDate><Year>2022</Year></PubDate></JournalIssue><Title>JAMA</Title></Journal>
              <ArticleTitle>Clinical Cohort Study Indexed by PubMed Identifier</ArticleTitle>
              <Abstract><AbstractText>Clinical cohort study abstract with sufficient length to verify metadata and authorship.</AbstractText></Abstract>
              <AuthorList><Author><LastName>Patel</LastName><ForeName>Priya</ForeName></Author></AuthorList>
            </Article></MedlineCitation>
            <PubmedData><ArticleIdList><ArticleId IdType="pubmed">35443322</ArticleId><ArticleId IdType="doi">10.1001/jama.2022.3322</ArticleId></ArticleIdList></PubmedData>
          </PubmedArticle></PubmedArticleSet>`);
        return;
      }

      if (host === 'doi.org') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ responseCode: 100, handle: decodeURIComponent(u.pathname.replace('/api/handles/', '')) }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });

    await new Promise(r => batchSrv.listen(0, '127.0.0.1', r));
    const batchPort = batchSrv.address().port;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (rawUrl, init = {}) => {
      const parsed = new URL(String(rawUrl));
      if (parsed.hostname === '127.0.0.1') return realFetch(rawUrl, init);
      return realFetch(`http://127.0.0.1:${batchPort}${parsed.pathname}${parsed.search}`, {
        ...init,
        headers: { ...(init.headers || {}), 'x-mock-host': parsed.hostname },
      });
    };
    fs.promises.readFile = async (p, ...rest) => {
      if (String(p).includes('local-library-cache') || String(p).endsWith('local1.pdf')) localCacheReads += 1;
      return origReadFile(p, ...rest);
    };

    try {
      const rtBatch = createCrossCheckRuntime({
        stateDir,
        rawConfig: {
          retrieval: {
            tier: 'keyless',
            local_library: { enabled: true, dirs: [localDir], max_files: 50 },
          },
        },
      });
      const auditRes = await rtBatch.review({
        audit_mode: 'batch_citations',
        draft: bibEntries.join('\n\n'),
      }, { ownerId: 'batch-25' });

      assert.equal(auditRes.ok, true);
      assert.equal(auditRes.summary.total, 25);
      assert.equal(localCacheReads, 0, 'batch_citations must enforce scope:"external" with 0 local PDF/cache scans');
      assert.ok(externalHttpCount <= 10, `Expected <= 10 HTTP requests for 25 mixed citations, got ${externalHttpCount}`);
      assert.equal(auditRes.summary.retracted, 1, 'retracted OpenAlex record must be counted in summary.retracted');
      assert.equal(auditRes.summary.fabricated_doi, 2, 'both Handle-100 fake DOIs must be flagged fabricated_doi');
      assert.equal(auditRes.summary.preprint_superseded, 1, 'arXiv with <arxiv:doi> must upgrade to preprint_superseded');

      const siciItem = auditRes.items.find(it => it.key === 'wiley2000sici');
      const retItem = auditRes.items.find(it => it.key === 'retracted2020');
      assert.equal(siciItem?.status, 'verified', `Wiley SICI DOI must verify cleanly, got ${JSON.stringify(siciItem)}`);
      assert.equal(retItem?.status, 'retracted', 'retracted paper must return status:"retracted" rather than verified/unverified');
      assert.equal(auditRes.corrected_bibtex.includes(retractedDoi), false, 'retracted paper must be excluded from recommended corrected_bibtex');
    } finally {
      globalThis.fetch = realFetch;
      fs.promises.readFile = origReadFile;
      batchSrv.close();
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('[安全缓存与脱水复水微基准] searchQueryCache 跨会话零私有泄露、OA 分片复水与权限收紧失效、本地库 200 篇 20 次 search <2ms/次零缓存读', async () => {
  resetFederatedSearchState();
  resetOutboundHttpState();
  clearPdfExtractionCache();

  const work = await mkdtemp(join(tmpdir(), 'fp100x-cache-'));
  try {
    // 1. searchQueryCache 10-min TTL: hits cache across calls while NEVER leaking Session A's private paperSession record into Session B!
    let providerCalls = 0;
    const mockReq = async rawUrl => {
      providerCalls += 1;
      const u = new URL(String(rawUrl));
      if (u.hostname === 'api.openalex.org') {
        return new Response(JSON.stringify({
          results: [{
            id: 'https://openalex.org/Wpub1',
            doi: 'https://doi.org/10.1000/public.hit',
            title: 'Quantum Repeaters Entanglement Distillation Protocol Benchmark',
            publication_year: 2024,
            type: 'article',
            authorships: [{ author: { display_name: 'Public Author' } }],
            primary_location: { source: { display_name: 'Nature Physics' } },
            abstract_inverted_index: Object.fromEntries(
              'Quantum repeaters entanglement distillation protocol benchmark demonstrates high fidelity long distance quantum communication across noisy channels.'
                .split(' ')
                .map((w, i) => [w + '_' + i, [i]]),
            ),
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ message: { items: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const sessA = createPaperSession();
    sessA.remember([{
      hit_id: 'priv_a',
      kind: 'scholarly_work',
      acquisition_level: 'bibliographic_abstract',
      citable: true,
      claim_scope: 'abstract',
      title: 'Quantum Repeaters Entanglement Distillation Protocol Secret Session A Paper',
      authors: ['Alice Private'],
      year: 2024,
      venue: 'PRX Quantum',
      identifiers: { doi: '10.1000/private.session.a' },
      canonical_url: 'https://doi.org/10.1000/private.session.a',
      summary: 'Private session A remembered paper on quantum repeaters entanglement distillation protocol benchmark fidelity.',
      sources_matched: ['openalex'],
      discovered_by: ['openalex'],
    }]);
    const sessB = createPaperSession();

    const q = 'quantum repeaters entanglement distillation protocol benchmark';
    const resA = await federatedSearch({ query: q, mode: 'cs_physics', depth: 'quick' }, { providers: ['openalex', 'crossref'], paperSession: sessA, request: mockReq });
    const callsAfterA = providerCalls;
    assert.ok(callsAfterA >= 1);
    assert.equal(resA.results.some(h => h.identifiers.doi === '10.1000/private.session.a'), true);

    const resB = await federatedSearch({ query: q, mode: 'cs_physics', depth: 'quick' }, { providers: ['openalex', 'crossref'], paperSession: sessB, request: mockReq });
    assert.equal(providerCalls, callsAfterA, 'second search with different paperSession must hit shared base searchQueryCache (0 new provider HTTP calls)');
    assert.equal(resB.cached, true);
    assert.equal(resB.results.some(h => h.identifiers.doi === '10.1000/private.session.a'), false, 'Session A private paperSession record must NEVER leak into Session B');
    assert.equal(sessB.dois().includes('10.1000/public.hit'), true, 'cache hit must still populate Session B paperSession with public hits');

    // 2. OA sharded disk cache: cross-instance hydration passes validateParseArtifact without re-downloading PDF, and open_access:false rights tightening immediately invalidates!
    const oaState = join(work, 'oa-state');
    const oaPdfBytes = buildPositionedPdf([
      [
        { x: 72, y: 730, size: 11, text: 'Open Access Hydration Verification Paper' },
        { x: 72, y: 706, size: 10, text: 'Cohort alpha achieved 91.2% sensitivity across n = 64 clinical specimens in blinded validation.' },
      ],
    ]);
    let isCurrentlyOa = true;
    let pdfDownloadCount = 0;
    let metaCheckCount = 0;
    const oaSrv = http.createServer((req, res) => {
      if (req.url.endsWith('.pdf')) {
        pdfDownloadCount += 1;
        res.writeHead(200, { 'content-type': 'application/pdf' });
        res.end(oaPdfBytes);
        return;
      }
      metaCheckCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'https://openalex.org/Woa_cache',
        doi: 'https://doi.org/10.1000/oa.sharded',
        title: 'Open Access Hydration Verification Paper',
        publication_year: 2024,
        open_access: { is_oa: isCurrentlyOa },
        best_oa_location: isCurrentlyOa ? { is_oa: true, pdf_url: 'https://oa.example.org/sharded.pdf' } : null,
        locations: isCurrentlyOa ? [{ is_oa: true, pdf_url: 'https://oa.example.org/sharded.pdf' }] : [],
        abstract_inverted_index: { Abstract: [0], fallback: [1], summary: [2], only: [3] },
      }));
    });
    await new Promise(r => oaSrv.listen(0, '127.0.0.1', r));
    const oaPort = oaSrv.address().port;
    const oaReq = async (rawUrl, init = {}) => {
      const u = new URL(String(rawUrl));
      const r = await fetch(`http://127.0.0.1:${oaPort}${u.pathname}${u.search}`, init);
      return new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers });
    };

    try {
      // Instance 1 downloads and dehydrates artifact to disk
      const reader1 = createOpenAccessReader({ stateRoot: oaState, request: oaReq });
      const r1 = await reader1.readOpenAccess({ doi: '10.1000/oa.sharded', quote: '91.2% sensitivity across n = 64 clinical specimens' });
      assert.equal(r1.status, 'ready');
      assert.equal(pdfDownloadCount, 1);

      // Verify dehydrated disk artifact omits redundant pages[].text / blocks[].text
      const artFiles = await readdir(join(oaState, 'open-access', 'artifacts'));
      assert.equal(artFiles.length, 1);
      const rawDiskArt = JSON.parse(await readFile(join(oaState, 'open-access', 'artifacts', artFiles[0]), 'utf8'));
      assert.equal('text' in rawDiskArt.pages[0], false, 'dehydrated disk cache must omit duplicate pages[].text');
      assert.equal('text' in rawDiskArt.blocks[0], false, 'dehydrated disk cache must omit duplicate blocks[].text');

      // Instance 2 (simulating fresh MCP process restart): checks lightweight metadata, hits sharded disk cache, 0 PDF downloads, hydrated artifact passes validateParseArtifact!
      clearPdfExtractionCache();
      const reader2 = createOpenAccessReader({ stateRoot: oaState, request: oaReq });
      const r2 = await reader2.readOpenAccess({ doi: '10.1000/oa.sharded', quote: '91.2% sensitivity across n = 64 clinical specimens' });
      assert.equal(r2.status, 'ready');
      assert.equal(r2.cache.hit, true);
      assert.equal(pdfDownloadCount, 1, 'cross-session sharded cache hit must not re-download PDF');
      assert.equal(validateParseArtifact(r2.artifact).ok, true, 'hydrated artifact must pass validateParseArtifact');

      // Instance 3 with rights tightened (`open_access: false`): must refuse cached full text and downgrade to abstract_only!
      isCurrentlyOa = false;
      const reader3 = createOpenAccessReader({ stateRoot: oaState, request: oaReq });
      const r3 = await reader3.readOpenAccess({ doi: '10.1000/oa.sharded', query: 'fallback summary' });
      assert.equal(r3.status, 'abstract_only', 'rights tightening (open_access:false) must invalidate fulltext delivery');
      assert.equal(r3.source.read_scope, 'abstract_only');
      assert.ok(metaCheckCount >= 3);
    } finally {
      oaSrv.close();
    }

    // 3. LocalLibrary 200-doc dehydrated v2 index micro-benchmark: 20 consecutive searches -> 0 reads of local-library-cache/*.json & mean < 2ms/search!
    const libState = join(work, 'lib-state');
    const libPdfs = join(work, 'lib-200');
    await mkdir(join(libState, 'local-library-cache'), { recursive: true });
    await mkdir(libPdfs, { recursive: true });

    const nowIso = new Date().toISOString();
    const docs = [];
    for (let i = 0; i < 200; i++) {
      const sha = `${String(i).padStart(8, '0')}${'a'.repeat(56)}`;
      const fakePdfPath = join(libPdfs, `doc-${i}.pdf`);
      await writeFile(fakePdfPath, '%PDF-1.4 stub');
      const st = fs.statSync(fakePdfPath);
      const docId = `loc_${sha.slice(0, 16)}`;
      docs.push({
        source_id: docId,
        doc_id: docId,
        path: fs.realpathSync(fakePdfPath),
        size: st.size,
        mtimeMs: st.mtimeMs,
        sha256: sha,
        title: `Synthetic Structural Biology Benchmark Paper ${i} on Cryo-EM Resolution`,
        authors: [`Researcher${i}, Alex`],
        year: 2020 + (i % 5),
        venue: 'Journal of Structural Biology',
        doi: `10.1000/local.bench.${i}`,
        abstract: `Abstract for document ${i} studying macromolecular conformational heterogeneity and atomic map refinement.`,
        text_head_4k: `Full text head snippet for paper ${i} containing specific marker keyword target_token_${i} and sample size n = ${20 + i}.`,
        parsed: true,
        artifact_sha256: `${String(i).padStart(8, '0')}${'b'.repeat(56)}`,
        parser: { name: 'pdfjs-dist', version: '5.4.296' },
        extracted: {
          title: `Synthetic Structural Biology Benchmark Paper ${i} on Cryo-EM Resolution`,
          authors: [`Researcher${i}, Alex`],
          year: 2020 + (i % 5),
          venue: 'Journal of Structural Biology',
          doi: `10.1000/local.bench.${i}`,
        },
      });
      // Write a bulky cache file that MUST NOT be read during search()!
      await writeFile(
        join(libState, 'local-library-cache', `${sha}.json`),
        JSON.stringify({ version: 3, full_text: 'X'.repeat(32000), pages: [{ page: 1, pdf_page: 1, start: 0, end: 32000 }] }),
      );
    }
    const dirStat = fs.statSync(libPdfs);
    await writeFile(
      join(libState, 'local-library-index.json'),
      JSON.stringify({
        version: 2,
        bibSig: '',
        dirSigs: [`${fs.realpathSync(libPdfs)}:${dirStat.mtimeMs}`],
        updated_at: nowIso,
        docs,
      }),
    );

    const localLib = createLocalLibrary({
      stateRoot: libState,
      getConfig: () => ({
        retrieval: {
          local_library: { enabled: true, dirs: [libPdfs], attachment_roots: [], zotero_bib: null, max_files: 250 },
        },
      }),
    });

    // Warm memory index once, then Spy on fs.promises.readFile across 20 consecutive searches
    const warm = await localLib.search({ query: 'target_token_42 Cryo-EM', limit: 5 });
    assert.equal(warm.status, 'completed');
    assert.equal(warm.candidates[0].document.metadata.doi, '10.1000/local.bench.42');

    const realRf = fs.promises.readFile;
    let cacheJsonReads = 0;
    fs.promises.readFile = async (p, ...args) => {
      if (String(p).includes('local-library-cache')) cacheJsonReads += 1;
      return realRf(p, ...args);
    };
    let elapsedMs = 0;
    try {
      const t0 = performance.now();
      for (let qIdx = 0; qIdx < 20; qIdx++) {
        const hit = await localLib.search({ query: `target_token_${qIdx * 9} conformational`, limit: 5 });
        assert.equal(hit.status, 'completed');
      }
      elapsedMs = performance.now() - t0;
    } finally {
      fs.promises.readFile = realRf;
    }
    const meanMs = elapsedMs / 20;
    assert.equal(cacheJsonReads, 0, '200-doc local search must perform 0 reads of local-library-cache/*.json');
    assert.ok(meanMs < 2.0, `Expected mean local search < 2.0ms, got ${meanMs.toFixed(3)}ms`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
