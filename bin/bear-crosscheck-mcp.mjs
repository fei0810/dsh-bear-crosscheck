#!/usr/bin/env node
/**
 * @fileoverview Bear CrossCheck 跨平台 MCP stdio 启动入口。
 *
 * 自动启用 node:http setGlobalProxyFromEnv() 以兼容科研用户环境代理，
 * 并从环境变量装配开放源 + 玻尔 CLI（bohr-cli，推荐）+ Exa/Parallel 检索配置。
 */
import { execFileSync } from 'node:child_process';
import { createMcpServer, MCP_VERSION } from '../mcp/server.mjs';
import { fromEnvConfig } from '../plugin/config.mjs';
import { createCrossCheckRuntime, resolveStateRoot } from '../plugin/core-runtime.mjs';
import { installEnvProxyFetchFallback } from '../plugin/env-proxy-fetch.mjs';
import { readLocalStatsSummary, runDoctorCheck } from '../plugin/local-stats.mjs';

function ensureLoopbackNoProxy(env = process.env) {
  const required = ['127.0.0.1', 'localhost', '::1'];
  const existing = [...String(env.NO_PROXY ?? ''), ...String(env.no_proxy ?? '')].length
    ? [...String(env.NO_PROXY ?? '').split(','), ...String(env.no_proxy ?? '').split(',')]
    : [];
  const merged = [];
  const seen = new Set();
  for (const item of [...existing, ...required]) {
    const clean = item.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    merged.push(clean);
  }
  const joined = merged.join(',');
  env.NO_PROXY = joined;
  env.no_proxy = joined;
}

function ensureMacSystemProxy() {
  if (process.platform !== 'darwin' || process.env.BEAR_DISABLE_SYSTEM_PROXY === '1') return;
  if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy) return;
  try {
    const raw = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 800 });
    const val = key => {
      const m = new RegExp(`^\\s*${key}\\s*:\\s*([^\\s\\n]+)`, 'm').exec(raw);
      return m ? m[1].trim() : '';
    };
    const isPort = p => /^\d{1,5}$/.test(p) && Number(p) >= 1 && Number(p) <= 65535;
    const isHost = h => Boolean(h) && !/[@/\\\s]/.test(h);
    let configured = false;
    if (val('HTTPSEnable') === '1') {
      const host = val('HTTPSProxy');
      const port = val('HTTPSPort');
      if (isHost(host) && isPort(port)) {
        process.env.HTTPS_PROXY = `http://${host}:${port}`;
        configured = true;
      }
    }
    if (val('HTTPEnable') === '1') {
      const host = val('HTTPProxy');
      const port = val('HTTPPort');
      if (isHost(host) && isPort(port)) {
        process.env.HTTP_PROXY = `http://${host}:${port}`;
        configured = true;
      }
    }
    if (configured) ensureLoopbackNoProxy(process.env);
  } catch {
    /* ignore missing/unreadable system proxy */
  }
}

ensureMacSystemProxy();
ensureLoopbackNoProxy(process.env);

const proxyBackend = installEnvProxyFetchFallback(process.env);

const args = process.argv.slice(2);

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${MCP_VERSION}\n`);
  process.exit(0);
}

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write([
    `bear-crosscheck-mcp v${MCP_VERSION}`,
    '',
    'Usage:',
    '  bear-crosscheck-mcp               Start MCP stdio server (open sources by default)',
    '  bear-crosscheck-mcp --doctor      Run local environment, proxy, workspace & library diagnostics',
    '  bear-crosscheck-mcp --stats       Print privacy-safe local tool invocation & gate counters',
    '  bear-crosscheck-mcp --print-config Print sample Claude Code / Cursor MCP config JSON',
    '  bear-crosscheck-mcp --version      Print version',
    '',
    'Optional environment variables:',
    '  BEAR_BOHRIUM_ACCESS_KEY   Bohrium AccessKey for bohr-cli paper search (recommended)',
    '  BEAR_BOHR_MODE            auto (default) | ultra_low | low | mid | high',
    '  BEAR_BOHR_POLICY          gap_or_deep (default) | primary',
    '  BEAR_EXA_API_KEYS         Optional Exa academic search API key(s)',
    '  BEAR_PARALLEL_API_KEYS    Optional Parallel academic search API key(s)',
    '  BEAR_FIRECRAWL_API_KEY    Optional Firecrawl API key for full-text Markdown extraction',
    '  BEAR_OPENALEX_API_KEYS    Optional free OpenAlex key',
    '  BEAR_NCBI_API_KEY         Optional free NCBI E-utilities key',
    '  BEAR_S2_API_KEYS          Optional free Semantic Scholar key',
    '  BEAR_LOCAL_LIBRARY_DIRS   Local PDF directories (platform-safe delimiter)',
    '  BEAR_LOCAL_ATTACHMENT_ROOTS Extra authorized attachment directories (e.g. Zotero storage)',
    '  BEAR_ZOTERO_BIB           Path to exported Zotero .bib file',
    '  BEAR_ZOTERO_API           Set to 1 to enable Zotero 7+ Local HTTP API (127.0.0.1:23119)',
    '  BEAR_ZOTERO_PORT          Optional Zotero Local HTTP API port (default 23119)',
    '  BEAR_LOCAL_LIBRARY_MAX_FILES  Max local PDFs to index (default 200, range 1-2000)',
    '  BEAR_WORKSPACE_ROOTS      Authorized roots for bear_review file_path / report_path (defaults to safe cwd)',
    '  BEAR_MCP_RESULT_BYTES     Max MCP JSON result bytes (default 28672, range 7400-65536)',
    '  BEAR_TOOL_BUDGET_MS       Time budget in ms for multi-batch review calls (default 50000)',
    '  BEAR_STATS                Set to 0 to disable local privacy-safe counters (default 1)',
    '  BEAR_STATE_DIR            Custom state directory (default ~/.bear-crosscheck/state)',
    '',
  ].join('\n'));
  process.exit(0);
}

if (args.includes('--print-config')) {
  const sample = {
    mcpServers: {
      'bear-crosscheck': {
        command: 'npx',
        args: ['-y', 'dsh-bear-crosscheck'],
        env: {
          BEAR_BOHRIUM_ACCESS_KEY: '<YOUR_BOHRIUM_ACCESS_KEY>',
        },
      },
    },
  };
  process.stdout.write(`${JSON.stringify(sample, null, 2)}\n`);
  process.exit(0);
}

if (args.includes('--doctor')) {
  const { config, resolveCredential } = fromEnvConfig(process.env);
  const stateRoot = resolveStateRoot(config);
  const report = await runDoctorCheck({ config, resolveCredential, stateRoot, version: MCP_VERSION, allowCwdRoot: true, proxyBackend });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.ok ? 0 : 1);
}

if (args.includes('--stats')) {
  const { config } = fromEnvConfig(process.env);
  const stateRoot = resolveStateRoot(config);
  const summary = await readLocalStatsSummary(stateRoot);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  process.exit(0);
}

const { rawConfig, resolveCredential } = fromEnvConfig(process.env);
const runtime = createCrossCheckRuntime({ rawConfig, resolveCredential, allowCwdRoot: true });
const server = createMcpServer({ runtime });

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
