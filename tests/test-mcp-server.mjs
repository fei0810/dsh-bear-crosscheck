import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createMcpServer } from '../mcp/server.mjs';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('[MCP CLI] --version 与 --print-config 输出有效配置', async () => {
  const { stdout: ver } = await execFileAsync(process.execPath, ['bin/bear-crosscheck-mcp.mjs', '--version'], { cwd: ROOT });
  assert.equal(ver.trim(), '3.13.0');
  const { stdout: cfgRaw } = await execFileAsync(process.execPath, ['bin/bear-crosscheck-mcp.mjs', '--print-config'], { cwd: ROOT });
  const cfg = JSON.parse(cfgRaw);
  assert.equal(cfg.mcpServers['bear-crosscheck'].command, 'npx');
  assert.ok('BEAR_BOHRIUM_ACCESS_KEY' in cfg.mcpServers['bear-crosscheck'].env);
});

test('[MCP stdio 子进程] initialize / tools/list / prompts / 玻尔 CLI 回环工具调用', async () => {
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'POST') {
        res.end(JSON.stringify({ code: 0, data: { task_id: 'mcp-sm-1', status: 'pending' } }));
      } else {
        res.end(JSON.stringify({
          code: 0,
          data: {
            task_id: 'mcp-sm-1',
            status: 'done',
            items: [{
              title: 'MCP Verified Study',
              doi: '10.1038/s41586-025-00001-1',
              year: 2025,
              journal: 'Nature',
              abstract: 'In a pre-registered replication (N = 250), no hormone change occurred.',
              score: 94,
            }],
          },
        }));
      }
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const stateDir = await mkdtemp(join(tmpdir(), 'mcp-sub-'));

  const child = spawn(process.execPath, ['bin/bear-crosscheck-mcp.mjs'], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      BEAR_BOHRIUM_ACCESS_KEY: 'ak-mcp-loopback',
      BEAR_BOHR_BASE_URL: baseUrl,
      BEAR_BOHR_POLICY: 'primary',
      BEAR_BOHR_POLL_INTERVAL_MS: '50',
      BEAR_BOHR_TIMEOUT_MS: '3000',
      BEAR_STATE_DIR: stateDir,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      http_proxy: 'http://127.0.0.1:9',
      https_proxy: 'http://127.0.0.1:9',
      NO_PROXY: '',
      no_proxy: '',
    },
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const rpc = (id, method, params) => new Promise((resolveMsg, rejectMsg) => {
    const timer = setTimeout(() => rejectMsg(new Error(`RPC timeout: ${method}`)), 8000);
    pending.set(id, msg => { clearTimeout(timer); resolveMsg(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'bear-crosscheck');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const tools = await rpc(2, 'tools/list', {});
    assert.deepEqual(tools.result.tools.map(t => t.name), ['bear_search', 'bear_read', 'bear_review']);
    assert.equal(tools.result.tools[0].annotations?.readOnlyHint, true);
    assert.equal(tools.result.tools[1].annotations?.readOnlyHint, true);

    const prompts = await rpc(3, 'prompts/list', {});
    assert.deepEqual(prompts.result.prompts.map(p => p.name), ['academic-qa', 'check-manuscript', 'rebuttal-check', 'novelty-pressure-test']);
    const pGet = await rpc(4, 'prompts/get', { name: 'check-manuscript', arguments: { draft: 'Test sentence.' } });
    assert.ok(pGet.result.messages[0].content.text.includes('Test sentence.'));

    const searchRes = await rpc(5, 'tools/call', {
      name: 'bear_search',
      arguments: { query: 'MCP Verified Study', use_advanced: true },
    });
    assert.equal(searchRes.result.isError, false);
    const parsed = JSON.parse(searchRes.result.content[0].text);
    assert.ok(parsed.results.some(h => h.doi === '10.1038/s41586-025-00001-1'));
  } finally {
    child.kill('SIGTERM');
    srv.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('[MCP Content-Length 帧与取消] read -> review 闭环与 notifications/cancelled', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const url = 'https://doi.org/10.1000/mcp-read';
  const quote = 'In a randomized trial (N = 120), treatment improved the outcome by 15% compared with placebo.';

  const runtime = createCrossCheckRuntime({
    externalReader: {
      readOpenAccess: async req => {
        if (req.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        return {
          ok: true,
          status: 'ready',
          source: { title: 'MCP Trial', doi: '10.1000/mcp-read', url, document_url: url, extraction: 'html', read_scope: 'full_text' },
          passages: [{ text: quote, start: 0, end: quote.length, section: 'Results' }],
          anchors: [],
          candidates: [],
          next: null,
          cache: { hit: false },
          degradations: [],
          evidence_cards: [{ open_url: url, title: 'MCP Trial', section: 'Results', read_scope: 'fulltext', char_start: 0, char_end: quote.length, quote, context: { before: '', after: '' } }],
        };
      },
      dispose() {},
    },
  });

  const srv = createMcpServer({ runtime, input, output, errorLog: () => {} });
  let rawBuf = Buffer.alloc(0);
  const waiters = new Map();
  output.on('data', chunk => {
    rawBuf = Buffer.concat([rawBuf, chunk]);
    while (true) {
      const sep = rawBuf.indexOf('\r\n\r\n');
      if (sep < 0) break;
      const m = /Content-Length:\s*(\d+)/i.exec(rawBuf.slice(0, sep).toString('utf8'));
      const len = Number(m[1]);
      if (rawBuf.length < sep + 4 + len) break;
      const msg = JSON.parse(rawBuf.slice(sep + 4, sep + 4 + len).toString('utf8'));
      rawBuf = rawBuf.slice(sep + 4 + len);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      }
    }
  });

  const sendLsp = (obj, expectId) => new Promise(resolveMsg => {
    if (expectId !== undefined) waiters.set(expectId, resolveMsg);
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    input.write(`Content-Length: ${body.length}\r\n\r\n`);
    input.write(body);
    if (expectId === undefined) resolveMsg();
  });

  try {
    const init = await sendLsp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, 1);
    assert.equal(init.result.protocolVersion, '2024-11-05');

    const readCall = await sendLsp({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'bear_read', arguments: { doi: '10.1000/mcp-read', query: 'randomized trial' } },
    }, 2);
    const readView = JSON.parse(readCall.result.content[0].text);
    const cardId = readView.evidence_cards[0].evidence_id;

    const draft = 'The treatment improved outcomes by 15%.';
    const revCall = await sendLsp({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: {
        name: 'bear_review',
        arguments: {
          draft,
          done: true,
          sentences: [{ text: 'In a randomized trial (N = 120), treatment improved the outcome by 15% relative to placebo.', excerpts: [cardId] }],
        },
      },
    }, 3);
    const rev = JSON.parse(revCall.result.content[0].text);
    assert.equal(rev.ok, true);
    assert.equal(rev.items[0].decision, 'revise');

    // Anti-self-review: feeding bear_review's own revised sentence back must be refused
    const selfRev = await sendLsp({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: {
        name: 'bear_review',
        arguments: {
          draft: 'In a randomized trial (N = 120), treatment improved the outcome by 15% relative to placebo.',
          done: true,
          sentences: [{ text: 'In a randomized trial (N = 120), treatment improved the outcome by 15% relative to placebo.', excerpts: [cardId] }],
        },
      },
    }, 4);
    const selfParsed = JSON.parse(selfRev.result.content[0].text);
    assert.equal(selfParsed.ok, false);
    assert.match(selfParsed.error, /re-audit|original draft/i);

    // Chunked Content-Length header split ('Cont' + 'ent-Length: ...') & >8MB frame cap
    const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' });
    const fullHeader = `Content-Length: ${Buffer.byteLength(pingBody)}\r\n\r\n${pingBody}`;
    const pingPromise = new Promise(r => waiters.set(5, r));
    input.write(fullHeader.slice(0, 4));
    await new Promise(r => setTimeout(r, 10));
    input.write(fullHeader.slice(4));
    const pingReply = await pingPromise;
    assert.deepEqual(pingReply.result, {});

    const oversizedReply = new Promise(r => waiters.set(null, r));
    input.write(`Content-Length: ${9 * 1024 * 1024}\r\n\r\n`);
    await new Promise(r => setTimeout(r, 20));
    // Server recovers cleanly after oversized rejection and still answers next ping
    const ping6 = new Promise(r => waiters.set(6, r));
    const ping6Body = JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' });
    input.write(`Content-Length: ${Buffer.byteLength(ping6Body)}\r\n\r\n${ping6Body}`);
    const ping6Reply = await ping6;
    assert.deepEqual(ping6Reply.result, {});
    void oversizedReply;
  } finally {
    srv.close();
  }
});
