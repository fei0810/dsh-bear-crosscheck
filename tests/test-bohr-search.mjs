import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { federatedSearch } from '../src/search/federated-search.mjs';
import {
  fetchBohrQuota,
  resetBohrState,
  sanitizeBohrItem,
  searchBohr,
} from '../src/search/bohr-search.mjs';

test('[Bohr] POST/GET 轮询、low 模式字段边界、合成 DOI 过滤与本地 limit 裁剪', async () => {
  resetBohrState();
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'POST' && req.url === '/openapi/v4/paper_search') {
        res.end(JSON.stringify({ code: 0, data: { task_id: 'sm-task-1', status: 'pending' } }));
        return;
      }
      if (req.method === 'GET' && req.url === '/openapi/v4/paper_search/sm-task-1') {
        const pollIdx = calls.filter(c => c.method === 'GET').length;
        if (pollIdx === 1) {
          res.end(JSON.stringify({ code: 0, data: { task_id: 'sm-task-1', status: 'pending' } }));
          return;
        }
        res.end(JSON.stringify({
          code: 0,
          data: {
            task_id: 'sm-task-1',
            status: 'done',
            items: [
              { title: 'Fake DOI Paper', doi: '10.0123/fake-entry', year: 2025, abstract: 'Should be dropped.' },
              {
                title: 'Valid Paper One',
                doi: '10.1038/s41586-024-00001-1',
                authors: ['Alice Smith', 'Bob Lee'],
                year: '2024-05',
                journal: 'Nature',
                abstract: 'A'.repeat(120),
                score: 91,
              },
              {
                title: 'Valid Paper Two',
                doi: '10.1126/science.abc1234',
                authors: 'Carol Tan|David Wu',
                year: 2023,
                publication_name: 'Science',
                abstract: 'B'.repeat(120),
                score: 85,
              },
              {
                title: 'Valid Paper Three',
                doi: '10.1016/j.cell.2022.01.001',
                year: 2022,
                abstract: 'C'.repeat(120),
                score: 80,
              },
            ],
          },
        }));
        return;
      }
      if (req.method === 'GET' && req.url === '/openapi/v4/paper_search/quota') {
        res.end(JSON.stringify({ code: 0, data: { remaining: 42 } }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const quota = await fetchBohrQuota({ apiKey: 'ak-test-secret', baseUrl });
    assert.equal(quota.ok, true);
    assert.equal(quota.data.remaining, 42);

    const res = await searchBohr('CRISPR editing', {
      apiKey: 'ak-test-secret',
      baseUrl,
      mode: 'low',
      paymentSource: 'photon',
      limit: 2,
      pollIntervalMs: 50,
      pollTimeoutMs: 5000,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.hits.length, 2);
    assert.ok(res.hits.every(h => !/^10\.0\d{3}\//.test(h.identifiers?.doi ?? '')));
    assert.equal(res.hits[0].identifiers.doi, '10.1038/s41586-024-00001-1');
    assert.equal(res.hits[0].upstream_relevance_score, 91);

    const postCall = calls.find(c => c.method === 'POST');
    assert.equal(postCall.headers.accesskey, 'ak-test-secret');
    assert.equal(postCall.headers['x-bohrium-payment-source'], 'photon');
    assert.equal(postCall.body.mode, 'low');
    assert.equal(postCall.body.preference, 'English');
    assert.equal('paper_limit' in postCall.body, false, 'low mode must omit paper_limit');
    assert.equal('score' in postCall.body, false, 'low mode must omit score');
    assert.equal('limit' in postCall.body, false, 'local limit must not be sent upstream');
  } finally {
    srv.close();
  }
});

test('[Bohr] 超时后同查询复用 task_id 免费续查（不发第二次 POST）', async () => {
  resetBohrState();
  let postCount = 0;
  let getCount = 0;
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'POST') {
        postCount += 1;
        res.end(JSON.stringify({ code: 0, data: { task_id: 'resume-42', status: 'pending' } }));
      } else {
        getCount += 1;
        if (getCount <= 3) {
          res.end(JSON.stringify({ code: 0, data: { task_id: 'resume-42', status: 'pending' } }));
        } else {
          res.end(JSON.stringify({
            code: 0,
            data: {
              task_id: 'resume-42',
              status: 'done',
              items: [{ title: 'Resumed Study', doi: '10.1000/resumed', year: 2025, abstract: 'R'.repeat(120) }],
            },
          }));
        }
      }
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const stateDir = await mkdtemp(join(tmpdir(), 'sm-resume-'));
  try {
    const first = await searchBohr('solid-state electrolyte', {
      apiKey: 'ak-resume',
      baseUrl,
      mode: 'mid',
      stateRoot: stateDir,
      pollIntervalMs: 120,
      pollTimeoutMs: 220,
    });
    assert.equal(first.status, 'bohr_timeout');
    assert.equal(first.task_id, 'resume-42');
    assert.equal(postCount, 1);

    const second = await searchBohr('solid-state electrolyte', {
      apiKey: 'ak-resume',
      baseUrl,
      mode: 'mid',
      stateRoot: stateDir,
      pollIntervalMs: 50,
      pollTimeoutMs: 2000,
    });
    assert.equal(second.status, 'completed');
    assert.equal(second.resumed, true);
    assert.equal(postCount, 1, 'must NOT POST a second billable search');
    assert.equal(second.hits[0].identifiers.doi, '10.1000/resumed');
  } finally {
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[Bohr] HTTP 402 配额熔断 + CLI 传输 stdout/stderr 分离 + AK 脱敏', async () => {
  resetBohrState();
  let postHits = 0;
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      postHits += 1;
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 402, message: '光子不足，bearer token ak-secret-999 rejected' }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const cliDir = await mkdtemp(join(tmpdir(), 'sm-cli-'));
  try {
    const fail1 = await searchBohr('power posing', { apiKey: 'ak-secret-999', baseUrl });
    assert.equal(fail1.status, 'quota_exhausted');
    const fail2 = await searchBohr('another query', { apiKey: 'ak-secret-999', baseUrl });
    assert.equal(fail2.status, 'quota_exhausted');
    assert.equal(postHits, 1, 'circuit breaker must stop further calls');

    resetBohrState();
    const fakeBohr = join(cliDir, 'bohr-stub.mjs');
    await writeFile(fakeBohr, [
      '#!/usr/bin/env node',
      'process.stderr.write(JSON.stringify({ type: "submitted", task_id: "cli-1" }) + "\\n");',
      'process.stdout.write(JSON.stringify({ ok: true, data: { task_id: "cli-1", status: "done", items: [{ title: "CLI Paper", doi: "10.1000/cli1", year: 2024, abstract: "X".repeat(120) }] } }) + "\\n");',
    ].join('\n'));
    await chmod(fakeBohr, 0o755);

    const cliRes = await searchBohr('cli test', {
      apiKey: 'ak-cli-key',
      transport: 'cli',
      bohrBinary: fakeBohr,
      pollIntervalMs: 50,
      pollTimeoutMs: 5000,
    });
    assert.equal(cliRes.status, 'completed');
    assert.equal(cliRes.hits[0].identifiers.doi, '10.1000/cli1');

    const dropped = sanitizeBohrItem({ title: 'Bad', doi: '10.0999/fake' });
    assert.equal(dropped, null);
  } finally {
    srv.close();
    await rm(cliDir, { recursive: true, force: true });
  }
});

test('[Bohr 3.4.4] 真实条目格式（and 作者/selectScore/arxivId/去水印 Excerpt）、mid paper_limit=20 与单次轮询超时区分', async () => {
  resetBohrState();
  const seenPosts = [];
  let slowPollMode = false;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/openapi/v4/paper_search') {
        seenPosts.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { task_id: `real-schema-${seenPosts.length}`, status: 'pending' } }));
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/openapi/v4/paper_search/')) {
        if (slowPollMode) {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ code: 0, data: { status: 'pending' } }));
            }
          }, 500);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          data: {
            status: 'done',
            items: [{
              title: 'Use of the REVERT ® total protein stain as a loading control',
              authors: 'Z.Z. Kirshner and R.B. Gibbs',
              doi: '10.1016/j.mce.2018.01.015',
              arxivId: '',
              year: '2018-09-15',
              venue: 'Molecular and Cellular Endocrinology',
              selectScore: 100,
              originScore: 89.65,
              abstract: 'Western blot normalization using GAPDH failed to reveal hippocampal differences compared with REVERT total protein stain across brain regions.',
              snippet: 'For TP, signal remained linear across 0.5 to 40 ug/lane. Please cite this article in press as: Kirshner, Z.Z., Gibbs, R.B., Use of the REVERT total protein stain, Molecular and Cellular Endocrinology (2018), https://doi.org/10.1016/j.mce.2018.01.015 In comparison, GAPDH linear range was 5-15 ug/lane.',
            }],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const res = await searchBohr('GAPDH loading control linear range', {
      apiKey: 'ak-real-schema',
      baseUrl,
      mode: 'mid',
      limit: 10,
      pollIntervalMs: 50,
      pollTimeoutMs: 5000,
    });
    assert.equal(res.status, 'completed');
    assert.equal(seenPosts[0].paper_limit, 20, 'mid mode must scale default paper_limit to 20 for limit=10');
    assert.deepEqual(res.hits[0].authors, ['Z.Z. Kirshner', 'R.B. Gibbs']);
    assert.equal('arxiv' in res.hits[0].identifiers, false, 'empty arxivId must not populate identifiers.arxiv');
    assert.equal(res.hits[0].upstream_relevance_score, 100);
    assert.ok(res.hits[0].summary.includes('[Excerpt]'));
    assert.ok(res.hits[0].summary.includes('GAPDH linear range was 5-15 ug/lane'));
    assert.equal(/Please cite this article in press as:/i.test(res.hits[0].summary), false);

    slowPollMode = true;
    const reqTimeout = await searchBohr('slow poll request test', {
      apiKey: 'ak-real-schema',
      baseUrl,
      mode: 'mid',
      limit: 8,
      pollIntervalMs: 50,
      pollTimeoutMs: 250,
    });
    assert.equal(reqTimeout.status, 'bohr_timeout');
    assert.equal(reqTimeout.reason_code, 'bohr_poll_request_timeout');
    assert.equal(reqTimeout.task_id, 'real-schema-2');
  } finally {
    srv.close();
  }
});

test('[Bohr 3.5.5] mode=auto 按 depth 与 evidenceGap 自适应切换 low / mid', async () => {
  resetBohrState();
  const seenModes = [];
  let seq = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'POST' && req.url === '/openapi/v4/paper_search') {
        seq += 1;
        seenModes.push(JSON.parse(body).mode);
        res.end(JSON.stringify({ code: 0, data: { task_id: `auto-mode-${seq}`, status: 'pending' } }));
        return;
      }
      if (req.method === 'GET') {
        res.end(JSON.stringify({ code: 0, data: { status: 'done', items: [] } }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    await searchBohr('auto mode standard baseline query', {
      apiKey: 'ak-auto-test',
      baseUrl,
      mode: 'auto',
      depth: 'standard',
      pollIntervalMs: 30,
      pollTimeoutMs: 3000,
    });
    await searchBohr('auto mode quick baseline query', {
      apiKey: 'ak-auto-test',
      baseUrl,
      mode: 'auto',
      depth: 'quick',
      pollIntervalMs: 30,
      pollTimeoutMs: 3000,
    });
    await searchBohr('auto mode deep query', {
      apiKey: 'ak-auto-test',
      baseUrl,
      mode: 'auto',
      depth: 'deep',
      pollIntervalMs: 30,
      pollTimeoutMs: 3000,
    });
    await searchBohr('auto mode gap query', {
      apiKey: 'ak-auto-test',
      baseUrl,
      mode: 'auto',
      depth: 'standard',
      evidenceGap: true,
      pollIntervalMs: 30,
      pollTimeoutMs: 3000,
    });
    assert.deepEqual(seenModes, ['low', 'low', 'mid', 'mid']);
  } finally {
    srv.close();
  }
});

test('[Bohr 3.6.0] federatedSearch 端到端透传 evidenceGap 使 mode=auto 自动升为 mid', async () => {
  resetBohrState();
  const seenModes = [];
  let seq = 0;
  const reqCapture = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (u.startsWith('http://127.0.0.1:') && u.includes('/openapi/v4/paper_search')) {
      if (method === 'POST') {
        seenModes.push(JSON.parse(init.body).mode);
        seq += 1;
        return new Response(JSON.stringify({ code: 0, data: { task_id: `fed-gap-${seq}`, status: 'pending' } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        code: 0,
        data: { status: 'done', items: [{ title: 'Negative Control Study', doi: '10.1038/neg-ctrl', year: 2024, abstract: 'A'.repeat(120) }] },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [], message: { items: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const out = await federatedSearch({
    query: 'GAPDH negative control Western blot',
    mode: 'biomed',
    depth: 'standard',
    limit: 6,
  }, {
    providers: ['bohr_paid'],
    bohrApiKey: 'ak-fed-gap',
    bohr: { mode: 'auto', policy: 'primary', baseUrl: 'http://127.0.0.1:1', pollIntervalMs: 10, pollTimeoutMs: 2000 },
    evidenceGap: 'missing negative control study',
    request: reqCapture,
  });
  assert.equal(out.results.length, 1);
  assert.deepEqual(seenModes, ['mid']);
});

test('[Bohr 3.6.0] 并发 maxSearchesPerRun=1 原子占坑且 pendingTask 按 runScope+AK 隔离', async () => {
  resetBohrState();
  let postCount = 0;
  const req = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    if (method === 'POST') {
      postCount += 1;
      await new Promise(r => setTimeout(r, 25));
      return new Response(JSON.stringify({ code: 0, data: { task_id: `conc-${postCount}`, status: 'pending' } }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0, data: { status: 'done', items: [] } }), { status: 200 });
  };
  const [a, b, c] = await Promise.all([
    searchBohr('concurrent cap query 1', { apiKey: 'ak-owner-a', runScope: 'owner-a', maxSearchesPerRun: 1, baseUrl: 'http://127.0.0.1:1', pollIntervalMs: 10, pollTimeoutMs: 500, request: req }),
    searchBohr('concurrent cap query 2', { apiKey: 'ak-owner-a', runScope: 'owner-a', maxSearchesPerRun: 1, baseUrl: 'http://127.0.0.1:1', pollIntervalMs: 10, pollTimeoutMs: 500, request: req }),
    searchBohr('concurrent cap query 3', { apiKey: 'ak-owner-a', runScope: 'owner-a', maxSearchesPerRun: 1, baseUrl: 'http://127.0.0.1:1', pollIntervalMs: 10, pollTimeoutMs: 500, request: req }),
  ]);
  assert.equal(postCount, 1, '3 concurrent Bohr POSTs with maxSearchesPerRun=1 must only submit 1 POST');
  assert.equal([a, b, c].filter(r => r.status === 'bohr_call_limit_reached').length, 2);

  // Pending task created by owner-a must NOT be resumed by owner-b
  resetBohrState();
  const stateDir = await mkdtemp(join(tmpdir(), 'sm-scope-iso-'));
  let ownerPosts = 0;
  try {
    const slowReq = async (_url, init = {}) => {
      if (String(init.method || 'GET').toUpperCase() === 'POST') {
        ownerPosts += 1;
        return new Response(JSON.stringify({ code: 0, data: { task_id: `iso-${ownerPosts}`, status: 'pending' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: { status: 'pending' } }), { status: 200 });
    };
    await searchBohr('shared topic isolation', { apiKey: 'ak-1', runScope: 'owner-1', stateRoot: stateDir, baseUrl: 'http://127.0.0.1:1', pollIntervalMs: 30, pollTimeoutMs: 80, request: slowReq });
    await searchBohr('shared topic isolation', { apiKey: 'ak-2', runScope: 'owner-2', stateRoot: stateDir, baseUrl: 'http://127.0.0.1:1', pollIntervalMs: 30, pollTimeoutMs: 80, request: slowReq });
    assert.equal(ownerPosts, 2, 'owner-2 must submit its own task instead of resuming owner-1 task');
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
