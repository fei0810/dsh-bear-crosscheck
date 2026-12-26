/**
 * @fileoverview v3.11.0 三路评审 P0 全闭环回归测试：
 *   1. P0-1: 同篇未绑定卡片数字串台拦截（应答率 12% vs 不良事件 37%）、缺段禁用整节复制、report_path 禁止覆盖原稿、
 *            中途超时 unprocessed 不被 next_offset 跳过、跨批全局唯一 BibTeX 键、末尾撤稿高危条目防裁剪保护；
 *   2. P0-2: MCP 28 KiB 与 DSH 7.4 KiB 载荷解耦、显式 output_format="json" 单块遵守、notifications/progress 与 toolBudgetMs 优雅 partial、
 *            折行/弯引号/纯标题间隙句子容错对齐、无文件工具宿主 section_chunk 原文读取、证据卡异步落盘跨重启恢复；
 *   3. P0-3: 全稿引用索引消除 [1, 26] 跨批伪单引、主 .tex 自动关联 \bibliography 外部 .bib、@inproceedings 原位无损修补、
 *            issues 与 unchecked 拆分 + claim_check_coverage 披露、Author-Year / Pandoc [@key] / 中文正文引英文 SCI 跨语种张冠李戴；
 *   4. P0-4: CLI --doctor 与 --stats 零正文脱敏统计校验。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import http from 'node:http';
import { createMcpServer } from '../mcp/server.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { createReviewLedger } from '../plugin/draft-review.mjs';
import { createEnvProxyFetch } from '../plugin/env-proxy-fetch.mjs';
import { auditManuscriptCitations } from '../plugin/manuscript-audit.mjs';
import { presentReview } from '../plugin/qa-presentation.mjs';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

test('[v3.11 P0-1] 阻断同篇无关卡片数字串台、缺段禁复制整节、禁覆盖原稿、防跳过 unprocessed 与撤稿防裁剪', async () => {
  // 1. Codex Finding #5 reproduction: response rate 12% bound card A + adverse events 37% unbound card B
  const stateDir = await mkdtemp(join(tmpdir(), 'bear-v311-ledger-'));
  const ws = await mkdtemp(join(tmpdir(), 'bear-v311-ws1-'));
  try {
    const ledger = createReviewLedger({ stateRoot: stateDir });
    const paperUrl = 'https://doi.org/10.1000/trial-x';
    const rem = ledger.remember('u1', {
      status: 'ready',
      evidence_cards: [
        { open_url: paperUrl, title: 'Trial X', section: 'Results', read_scope: 'fulltext', char_start: 0, char_end: 42, quote: 'The response rate at week eight was 12%.' },
        { open_url: paperUrl, title: 'Trial X', section: 'Safety', read_scope: 'fulltext', char_start: 120, char_end: 170, quote: 'Serious adverse events were recorded in 37% of patients.' },
      ],
    });
    const cardA = rem.evidence_cards[0].evidence_id;
    const cardB = rem.evidence_cards[1].evidence_id;

    const attempt1 = ledger.finish('u1', {
      draft: 'The response rate at week eight was 37%.',
      sentences: [{ text: 'The response rate at week eight was 37%.', excerpts: [cardA] }],
    });
    assert.equal(attempt1.ok, false, 'must NOT allow 37% from unbound Safety card B to pass on Efficacy card A');
    assert.ok(attempt1.error.includes(cardB), `error should hint unbound candidate card ${cardB}, got: ${attempt1.error}`);

    const attempt2 = ledger.finish('u1', {
      draft: 'The response rate at week eight was 37%.',
      sentences: [{ text: 'The response rate at week eight was 37%.', excerpts: [cardA] }],
    });
    assert.equal(attempt2.ok, true);
    assert.equal(attempt2.items[0].decision, 'unverified', 'second attempt must safely downgrade to unverified');
    assert.equal(attempt2.items[0].revision, '');

    // Verify async ledger persistence survives simulated MCP process restart
    await new Promise(r => setTimeout(r, 90));
    const restartedLedger = createReviewLedger({ stateRoot: stateDir });
    await restartedLedger.ready;
    const afterRestart = restartedLedger.finish('u1', {
      draft: 'The response rate at week eight was 12%.',
      sentences: [{ text: 'The response rate at week eight was 12%.', excerpts: [cardA] }],
    });
    assert.equal(afterRestart.ok, true);
    assert.equal(afterRestart.items[0].decision, 'keep');

    // 2. Codex Finding #9 reproduction: missing chunk 2 of 3 must disable "复制整节已核段落"
    const { Tail, renderMock } = await loadReviewClientTail();
    const c1 = { ok: true, format: 'crosscheck.review.v1', id: 'c1', section_id: 'secA', chunk_index: 1, chunk_total: 3, draft: 'S1.', items: [{ original: 'S1.', at: 0, revision: 'S1.', decision: 'keep', reason: '', evidence: [] }] };
    const c3 = { ok: true, format: 'crosscheck.review.v1', id: 'c3', section_id: 'secA', chunk_index: 3, chunk_total: 3, draft: 'S3.', items: [{ original: 'S3.', at: 0, revision: 'S3.', decision: 'keep', reason: '', evidence: [] }] };
    const snap = {
      locations: { getTurn: () => ['n1', 'n3'] },
      nodes: new Map([
        ['n1', { kind: 'tool-call', data: { root: { kind: 'tool-result', isError: false, name: 'bear_review', content: [{ type: 'text', text: JSON.stringify(c1) }] } } }],
        ['n3', { kind: 'tool-call', data: { root: { kind: 'tool-result', isError: false, name: 'bear_review', content: [{ type: 'text', text: JSON.stringify(c3) }] } } }],
      ]),
    };
    const tree = renderMock(Tail({ turn: { turn: 't-gap' }, open: () => {}, sessionId: 's-gap', useChat: sel => sel(snap) }));
    const buttons = [];
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n.type === 'button') buttons.push({ label: n.children.join(''), disabled: Boolean(n.props?.disabled) });
      (n.children || []).forEach(walk);
    };
    walk(tree);
    assert.ok(JSON.stringify(tree).includes('尚缺第 2 段'), 'UI must explicitly warn about missing chunk 2');
    const copyFullBtn = buttons.find(b => b.label === '复制整节已核段落');
    assert.equal(copyFullBtn?.disabled, true, 'copy full section button MUST be disabled when chunk 2 is missing');

    // 3. Codex Finding #10: report_path === file_path must be refused without overwriting input file!
    const origMd = 'Original manuscript content.\n\n1. doi:10.1038/s41586-021-03819-2\n';
    await writeFile(join(ws, 'paper.md'), origMd, 'utf8');
    const rt = createCrossCheckRuntime({ workspaceRoots: [ws], stateDir });
    const overwriteAttempt = await rt.review(
      { file_path: 'paper.md', report_path: 'paper.md', audit_mode: 'batch_citations' },
      { lookupPaper: async entry => ({ hit: { title: 'AlphaFold', authors: ['Jumper'], year: 2021, venue: 'Nature', doi: entry.doi } }) },
    );
    assert.equal(overwriteAttempt.report_artifacts?.ok, false);
    assert.match(overwriteAttempt.report_artifacts?.error || '', /must not overwrite/i);
    assert.equal(await readFile(join(ws, 'paper.md'), 'utf8'), origMd, 'input manuscript must remain untouched');

    // 4. Codex Finding #8a: mid-batch timeout must advance next_offset only to completed prefix (never skip unprocessed!)
    const bib6 = Array.from({ length: 6 }, (_, i) => `@article{r${i + 1}, author={A}, title={T${i + 1}}, year={2022}, doi={10.1038/test-${i + 1}}}`).join('\n');
    const partialRes = await auditManuscriptCitations({
      draft: bib6,
      concurrency: 1,
      timeoutMs: 520,
      lookupPaper: async entry => {
        if (entry.key === 'r3') await new Promise(r => setTimeout(r, 900));
        return { hit: { title: entry.title, authors: ['A'], year: 2022, venue: 'J', doi: entry.doi } };
      },
    });
    assert.equal(partialRes.status, 'partial');
    assert.equal(partialRes.summary.total, 2, 'only r1 and r2 completed before r3 timed out');
    assert.equal(partialRes.summary.unprocessed, 4);
    assert.equal(partialRes.summary.next_offset, 2, 'next_offset MUST resume at index 2 (r3), never skip to 6!');

    // 5. Codex Finding #8b: retracted item at tail (#40) must survive 7400B trimming ahead of verified items!
    const bib40 = Array.from({ length: 40 }, (_, i) =>
      `@article{k${i + 1}, author={LongAuthorName${i + 1}, Alexander and Collaborator${i + 1}, Beatrice}, title={Comprehensive Multi-Center Investigation Number ${i + 1} on Molecular Signal Transduction Pathways}, journal={Journal of Biological Testing}, year={2023}, doi={10.1038/s41586-023-${String(i + 1).padStart(5, '0')}}}`
    ).join('\n');
    const full40 = await rt.review({
      draft: bib40,
      audit_mode: 'batch_citations',
      audit_all: true,
    }, {
      maxResultBytes: 7400,
      lookupPaper: async entry => ({
        hit: {
          title: entry.title,
          authors: [entry.author],
          year: 2023,
          venue: 'Journal of Biological Testing',
          doi: entry.doi,
          ...(entry.key === 'k40' ? { retracted: true, publication_status: 'retracted', structured_fields: { is_retracted: true } } : {}),
        },
      }),
    });
    const dshView = presentReview(full40, { maxBytes: 7400 });
    assert.ok(Buffer.byteLength(JSON.stringify(dshView)) <= 7400);
    assert.ok(dshView.items.some(it => it.key === 'k40' && it.status === 'retracted'), 'tail retracted item k40 MUST survive 7400B compaction!');
    rt.dispose();
  } finally {
    await rm(stateDir, { recursive: true, force: true });
    await rm(ws, { recursive: true, force: true });
  }
});

test('[v3.11 P0-2 & P0-3] 全稿索引防 [1,26] 伪单引、主 .tex 自动关联外部 .bib 无损保 @inproceedings、MCP 28KB/进度/json契约与跨语种联审', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'bear-v311-ws2-'));
  try {
    // 1. Codex Finding #7 & #8c: 26 same-author same-year entries + multi-cite [1, 26] across batch boundary!
    const refs26 = Array.from({ length: 26 }, (_, i) =>
      `[${i + 1}] Smith J. Clinical Trial Variant ${i + 1} on Viral Clearance. N Engl J Med. 2020;383:${100 + i}. doi:10.1056/nejm-2020-${i + 1}`
    ).join('\n');
    const draft26 = `Prior clinical studies reported divergent outcomes across cohorts [1, 26].\n\nReferences\n${refs26}`;
    const res26 = await createCrossCheckRuntime({ workspaceRoots: [ws] }).review({
      draft: draft26,
      audit_mode: 'batch_citations',
      audit_all: true,
    }, {
      maxResultBytes: 28672,
      lookupPaper: async entry => ({
        hit: {
          title: entry.title,
          authors: ['John Smith'],
          year: 2020,
          venue: 'New England Journal of Medicine',
          doi: entry.doi,
          // Even though [1] has a null abstract, [1, 26] is a multi-citation and MUST NOT false-trigger polarity_conflict!
          summary: entry.key === 'ref_1'
            ? 'CONCLUSIONS: Treatment did not have a lower incidence of mortality than placebo (p = 0.42).'
            : 'Treatment significantly improved viral clearance in outpatients.',
        },
      }),
    });
    assert.equal(res26.items.length, 26, '28KB MCP budget must keep all 26 items without truncation');
    assert.equal(res26.summary.claim_mismatch, undefined, '[1, 26] across 25-item batch boundary must be recognized as multi-citation, 0 false claim_mismatch!');
    assert.equal(res26.summary.claim_check_coverage?.skipped_multi_citation_sentences, 1);
    const bibKeys = [...res26.corrected_bibtex.matchAll(/@article\{([^,\s]+),/g)].map(m => m[1]);
    assert.equal(new Set(bibKeys).size, 26, `All 26 BibTeX keys across batches must be globally unique, got ${new Set(bibKeys).size}`);

    // 2. Main .tex + external \bibliography{refs} + @inproceedings preservation + Chinese cross-lingual claim mismatch
    const mainTex = [
      '\\documentclass{article}',
      '\\begin{document}',
      'Deep residual networks ease optimization \\cite{he2016deep}.',
      '然而多项肿瘤临床试验表明免疫靶向药可显著改善晚期胃癌患者生存预后 \\cite{riess1998astro}.',
      'Unresolved future work \\cite{missing2099}.',
      '\\bibliography{refs}',
      '\\end{document}',
    ].join('\n');
    const refsBib = [
      '@inproceedings{he2016deep,\n  title = {{Deep Residual Learning for Image Recognition}},\n  author = {He, Kaiming and Sun, Jian},\n  booktitle = {CVPR},\n  year = {2016},\n  doi = {10.1109/CVPR.2016.90},\n  url = {https://cvf.org/he2016}\n}',
      '@article{riess1998astro,\n  title = {Observational Evidence from Supernovae for an Accelerating Universe},\n  author = {Riess, Adam G.},\n  journal = {Astron. J.},\n  year = {1998},\n  doi = {10.1086/300499}\n}',
    ].join('\n\n');
    await writeFile(join(ws, 'main.tex'), mainTex, 'utf8');
    await writeFile(join(ws, 'refs.bib'), refsBib, 'utf8');
    await writeFile(join(ws, 'long.md'), Array.from({ length: 10 }, (_, i) => `Sentence number ${i + 1} reports a background observation without numbers.`).join(' '), 'utf8');

    const rt = createCrossCheckRuntime({
      workspaceRoots: [ws],
      federatedSearch: async req => ({
        ok: true,
        status: 'completed',
        transport_status: 'completed',
        query: req.query,
        results: /10\.1109\/cvpr\.2016\.90/i.test(req.query)
          ? [{
              hit_id: 'h1', title: 'Deep Residual Learning for Image Recognition', authors: ['Kaiming He', 'Jian Sun'],
              year: 2016, venue: 'IEEE CVPR', doi: '10.1109/CVPR.2016.90', identifiers: { doi: '10.1109/CVPR.2016.90' },
              canonical_url: 'https://doi.org/10.1109/CVPR.2016.90', publication_status: 'peer_reviewed', citable: true, claim_scope: 'abstract',
              summary: 'We present a residual learning framework to ease the training of deep neural networks for image recognition.',
            }]
          : [{
              hit_id: 'h2', title: 'Observational Evidence from Supernovae for an Accelerating Universe', authors: ['Adam G. Riess'],
              year: 1998, venue: 'The Astronomical Journal', doi: '10.1086/300499', identifiers: { doi: '10.1086/300499' },
              canonical_url: 'https://doi.org/10.1086/300499', publication_status: 'peer_reviewed', citable: true, claim_scope: 'abstract',
              summary: 'High-redshift Type Ia supernovae luminosity distances reveal cosmic acceleration, stellar redshift expansion, and nonzero cosmological constant in extragalactic astrophysics.',
            }],
        providers_queried: ['openalex'],
        diagnostics: [{ provider: 'openalex', status: 'completed', query: req.query, hit_count: 1, relevant_count: 1, successful: true }],
        retrieval_assessment: { status: 'sufficient', query_plan: {}, source_results: [], counts: {}, sufficiency: { sufficient: true, thresholds: {}, missing: [], reasons: [], facet_coverage: [], excluded_hits: [] }, degradations: [] },
        degradations: [],
      }),
    });

    // Test MCP progress notifications, explicit output_format: "json", and section_chunk raw retrieval
    const input = new PassThrough();
    const output = new PassThrough();
    const srv = createMcpServer({ runtime: rt, input, output, errorLog: () => {} });
    const messages = [];
    const waiters = new Map();
    let buf = '';
    output.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        messages.push(msg);
        if (msg.id !== undefined && waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        }
      }
    });
    const callRpc = (id, method, params) => new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`RPC ${id} timeout`)), 6000);
      waiters.set(id, msg => { clearTimeout(t); res(msg); });
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

    const initReply = await callRpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(initReply.result.protocolVersion, '2025-06-18');

    const auditReply = await callRpc(2, 'tools/call', {
      name: 'bear_review',
      _meta: { progressToken: 'prog-1' },
      arguments: {
        file_path: 'main.tex',
        audit_mode: 'batch_citations',
        output_format: 'json',
      },
    });
    assert.equal(auditReply.result.content.length, 1, 'explicit output_format="json" MUST return exactly 1 JSON block without appending Markdown');
    assert.ok(messages.some(m => m.method === 'notifications/progress' && m.params?.progressToken === 'prog-1'), 'must emit notifications/progress');

    const auditPayload = JSON.parse(auditReply.result.content[0].text);
    assert.deepEqual(auditPayload.linked_bib_files, ['refs.bib']);
    assert.equal(auditPayload.summary.verified, 1, 'he2016deep verified');
    assert.equal(auditPayload.summary.claim_mismatch, 1, 'Chinese oncology sentence citing astrophysics paper caught!');
    assert.equal(auditPayload.summary.unverified, 1, 'missing2099 unverified');
    assert.equal(auditPayload.summary.issues, 1, 'summary.issues MUST equal 1 (claim_mismatch only), NOT 2 (must exclude unverified!)');
    assert.equal(auditPayload.summary.unchecked?.unresolved_key, 1);
    assert.ok(auditPayload.corrected_bibtex.includes('@inproceedings{he2016deep,'), '@inproceedings must be preserved');
    assert.ok(auditPayload.corrected_bibtex.includes('url = {https://cvf.org/he2016}'), 'custom url field must be preserved');

    // Pure 3-tool MCP host fetches raw chunk 2 text via file_path + chunk_index without sentences
    const chunkReply = await callRpc(3, 'tools/call', {
      name: 'bear_review',
      arguments: { file_path: 'long.md', chunk_index: 2, output_format: 'json' },
    });
    const chunkData = JSON.parse(chunkReply.result.content[0].text);
    assert.equal(chunkData.ok, true);
    assert.equal(chunkData.format, 'crosscheck.section_chunk.v1');
    assert.equal(chunkData.chunk_index, 2);
    assert.ok(chunkData.draft.includes('Sentence number 9'));

    srv.close();
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test('[v3.11 P0-4] CLI --doctor 与 --stats 输出零正文脱敏统计及环境自检', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'bear-v311-stats-'));
  try {
    const rt = createCrossCheckRuntime({ stateDir });
    rt.review({ draft: 'Sensitive unpublished secret claim 42%.', sentences: [{ text: 'Claim 42%.', excerpts: ['deadbeefdeadbeef'] }] });
    rt.dispose();
    await new Promise(r => setTimeout(r, 100));

    const { stdout: docRaw } = await execFileAsync(process.execPath, ['bin/bear-crosscheck-mcp.mjs', '--doctor'], {
      cwd: ROOT,
      env: { ...process.env, BEAR_STATE_DIR: stateDir },
    });
    const doc = JSON.parse(docRaw);
    assert.equal(doc.ok, true);
    assert.equal(doc.version, '3.11.0');
    assert.equal(doc.workspace.file_path_ready, true);

    const { stdout: statsRaw } = await execFileAsync(process.execPath, ['bin/bear-crosscheck-mcp.mjs', '--stats'], {
      cwd: ROOT,
      env: { ...process.env, BEAR_STATE_DIR: stateDir },
    });
    assert.equal(statsRaw.includes('Sensitive unpublished'), false, 'stats file MUST NEVER contain raw manuscript text');
    const stats = JSON.parse(statsRaw);
    assert.equal(stats.tools['review:sentence']?.failed, 1);
    assert.equal(stats.review_rejections?.unbound_excerpt, 1);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[v3.11 P0-4] Node 20/22 HTTP(S)_PROXY fetch 回退垫片支持代理转发、NO_PROXY 直连与死代理瞬时熔断', async () => {
  const seenProxyTargets = [];
  const proxySrv = http.createServer((req, res) => {
    seenProxyTargets.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ proxied: true, url: req.url, host: req.headers.host }));
  });
  const localSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ direct: true }));
  });
  await new Promise(r => proxySrv.listen(0, '127.0.0.1', r));
  await new Promise(r => localSrv.listen(0, '127.0.0.1', r));
  try {
    const proxyUrl = `http://127.0.0.1:${proxySrv.address().port}`;
    const localUrl = `http://127.0.0.1:${localSrv.address().port}/ping`;
    const pFetch = createEnvProxyFetch({
      env: { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: '127.0.0.1,localhost,.bypass.example' },
    });

    const extRes = await pFetch('http://scholar.example.org/api?q=1');
    const extJson = await extRes.json();
    assert.equal(extJson.proxied, true);
    assert.equal(seenProxyTargets[0], 'http://scholar.example.org/api?q=1');

    const directRes = await pFetch(localUrl);
    const directJson = await directRes.json();
    assert.equal(directJson.direct, true);
    assert.equal(seenProxyTargets.length, 1);

    const deadFetch = createEnvProxyFetch({
      env: { HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' },
    });
    const t0 = performance.now();
    await assert.rejects(() => deadFetch('https://api.openalex.org/works'), /fetch failed/i);
    assert.ok(performance.now() - t0 < 1500, 'Dead proxy must reject rapidly without hitting real internet');
  } finally {
    proxySrv.close();
    localSrv.close();
  }
});
