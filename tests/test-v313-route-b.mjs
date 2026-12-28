import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { createLocalLibrary } from '../plugin/local-library.mjs';
import { MAX_LOCAL_TABULAR_BYTES, isSupplementaryFilename, linkRelatedSupplements, parseLocalTabularBytes } from '../plugin/local-supplements.mjs';
import { presentRead } from '../plugin/qa-presentation.mjs';
import { createMcpServer } from '../mcp/server.mjs';

function makeMinimalPdf(text) {
  const escaped = text.replace(/([()\\])/g, '\\$1');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out));
    out += `${obj}\n`;
  }
  const xrefAt = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function sendJsonl(stream, obj) {
  stream.write(`${JSON.stringify(obj)}\n`);
}

function readResponses(stream, count) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const msgs = [];
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} MCP responses (got ${msgs.length})`)), 5000);
    const onData = chunk => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        msgs.push(JSON.parse(line));
        if (msgs.length >= count) {
          clearTimeout(timer);
          stream.off('data', onData);
          resolve(msgs);
        }
      }
    };
    stream.on('data', onData);
  });
}

test('[v3.13 本地补充材料路由] 主 PDF 自动关联同目录 Supplementary PDF 与 .csv/.tsv 附表，并打通 bear_read -> bear_review', async () => {
  const libDir = await mkdtemp(join(tmpdir(), 'v313-supp-lib-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'v313-supp-state-'));
  try {
    assert.equal(isSupplementaryFilename('study2024_Table_S1.csv'), true);
    assert.equal(isSupplementaryFilename('study2024_supp.pdf'), true);
    assert.equal(isSupplementaryFilename('study2024_main.pdf'), false);

    // Main PDF + companion Supplementary PDF + companion CSV table + oversized CSV (must be skipped)
    await writeFile(join(libDir, 'oncology_2025.pdf'), makeMinimalPdf('Phase 3 Oncology Trial DOI: 10.1056/NEJMoa2500111 overall survival improved significantly.'));
    await writeFile(join(libDir, 'oncology_2025_supp.pdf'), makeMinimalPdf('Supplementary Appendix for DOI: 10.1056/NEJMoa2500111 subgroup protocol details.'));
    await writeFile(
      join(libDir, 'oncology_2025_Table_S1.csv'),
      [
        'Subgroup,Patients_n,ORR_pct,P_value',
        'PD-L1 High,128,46.2%,0.004',
        'PD-L1 Low,94,18.1%,0.31',
      ].join('\n'),
    );
    await writeFile(join(libDir, 'huge_ignored.csv'), Buffer.alloc(MAX_LOCAL_TABULAR_BYTES + 1024, 'a'));

    const parsedCsv = parseLocalTabularBytes('Arm,N\n"Drug A, 10mg",42\nPlacebo,41', 'trial.csv');
    assert.equal(parsedCsv.parser.name, 'local-tabular');
    assert.match(parsedCsv.full_text, /Row 1 \| Arm: Drug A, 10mg \| N: 42/);

    const lib = createLocalLibrary({
      getConfig: () => ({ retrieval: { local_library: { enabled: true, dirs: [libDir], max_files: 50 } } }),
      stateRoot: stateDir,
    });
    const byDoi = await lib.findByDoi('10.1056/NEJMoa2500111');
    assert.ok(byDoi, 'findByDoi must locate the paper');
    assert.equal(byDoi.is_supplementary, false, 'findByDoi must prefer main PDF over supplementary PDF');
    assert.equal(byDoi.supplements?.length, 2, 'main PDF must link both Table S1 CSV and supp PDF');

    const rt = createCrossCheckRuntime({
      stateDir,
      rawConfig: { retrieval: { tier: 'keyless', local_library: { enabled: true, dirs: [libDir], max_files: 50 } } },
    });
    const mainRead = await rt.read({ doi: '10.1056/NEJMoa2500111', query: 'Table S1 subgroup ORR' }, { ownerId: 'u-supp' });
    assert.equal(mainRead.ok, true);
    assert.equal(mainRead.source.related_supplements.length, 2);
    assert.ok(mainRead.supplementary_hint.includes('oncology_2025_Table_S1.csv'));

    const presented = presentRead(mainRead);
    assert.equal(presented.source.related_supplements.length, 2);
    assert.ok(presented.supplementary_hint);

    const csvRef = mainRead.source.related_supplements.find(sp => sp.kind === 'csv');
    assert.ok(csvRef?.doc_id);
    const csvRead = await rt.read({ doc_id: csvRef.doc_id, query: 'PD-L1 High ORR' }, { ownerId: 'u-supp' });
    assert.equal(csvRead.ok, true);
    assert.equal(csvRead.source.extraction, 'csv');
    assert.match(csvRead.evidence_cards[0].quote, /PD-L1 High/);
    assert.match(csvRead.evidence_cards[0].quote, /46\.2%/);

    // Ensure oversized CSV was skipped cleanly
    const sr = await lib.search({ query: 'huge_ignored', limit: 10 });
    assert.equal(sr.candidates.length, 0);

    // Verify bear_review binds seamlessly to local CSV evidence card
    const rev = await rt.review({
      draft: 'In the PD-L1 High subgroup (n = 128), ORR was 46.2% (P = 0.004).',
      sentences: [{
        original: 'In the PD-L1 High subgroup (n = 128), ORR was 46.2% (P = 0.004).',
        text: 'In the PD-L1 High subgroup (n = 128), ORR was 46.2% (P = 0.004).',
        excerpts: [csvRead.evidence_cards[0].evidence_id],
      }],
    }, { ownerId: 'u-supp', sessionMessages: null });
    assert.equal(rev.ok, true);
    assert.equal(rev.items[0].decision, 'keep');

    // Pure helper linkage sanity check
    const linked = linkRelatedSupplements([
      { doc_id: 'm1', path: '/p/alpha_trial.pdf', title: 'Alpha Trial', kind: 'pdf', is_supplementary: false, doi: null },
      { doc_id: 's1', path: '/p/alpha_trial_Table_S2.tsv', title: 'Table S2', kind: 'tsv', is_supplementary: true, doi: null },
    ]);
    assert.equal(linked[0].supplements[0].doc_id, 's1');
    assert.equal(linked[1].parent_doc_id, 'm1');
    rt.dispose();
  } finally {
    await rm(libDir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[v3.13 MCP Prompts & 前端持久化] 保持恰好 3 个工具，新增 rebuttal-check 与 novelty-pressure-test，且 review.js 支持 localStorage + workspace_roots', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'v313-mcp-'));
  const rt = createCrossCheckRuntime({ stateDir, rawConfig: { retrieval: { tier: 'keyless' } } });
  const input = new PassThrough();
  const output = new PassThrough();
  const srv = createMcpServer({ runtime: rt, input, output, errorLog: () => {} });
  try {
    const wait = readResponses(output, 4);
    sendJsonl(input, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    sendJsonl(input, { jsonrpc: '2.0', id: 2, method: 'prompts/list' });
    sendJsonl(input, { jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'rebuttal-check', arguments: { reviewer_comment: 'Reviewer cites Smith 2023 claiming no effect.', response_draft: 'Smith 2023 studied low-dose patients only.' } } });
    sendJsonl(input, { jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'novelty-pressure-test', arguments: { claim: 'This is the first study evaluating X in Y.', domain_hint: 'pubmed.ncbi.nlm.nih.gov' } } });
    const [toolsRes, promptsRes, rebRes, novRes] = await wait;

    assert.deepEqual(toolsRes.result.tools.map(t => t.name), ['bear_search', 'bear_read', 'bear_review']);
    const promptNames = promptsRes.result.prompts.map(p => p.name);
    assert.deepEqual(promptNames, ['academic-qa', 'check-manuscript', 'rebuttal-check', 'novelty-pressure-test']);
    assert.match(rebRes.result.messages[0].content.text, /Smith 2023/);
    assert.match(rebRes.result.messages[0].content.text, /bear_review/);
    assert.match(novRes.result.messages[0].content.text, /include_domains/);
    assert.match(novRes.result.messages[0].content.text, /pubmed\.ncbi\.nlm\.nih\.gov/);

    // Static verification of review.js persistence + workspace_roots mutation & line limit
    const reviewSrc = await readFile(new URL('../plugin/client/review.js', import.meta.url), 'utf8');
    assert.ok(reviewSrc.split('\n').length <= 800, 'review.js must stay <= 800 lines');
    assert.match(reviewSrc, /localStorage\.setItem/);
    assert.match(reviewSrc, /path:\s*\['storage',\s*'workspace_roots'\]/);
    assert.match(reviewSrc, /工作区授权目录/);
  } finally {
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
