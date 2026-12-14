#!/usr/bin/env node
/**
 * @fileoverview Bear CrossCheck 包结构、依赖纯净度、行数硬帽、无遗产与 OPSEC 门禁。
 */
import { access, lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LINE_EXEMPT = new Set([
  'src/search/federated-search.mjs',
  'src/search/parallel-mcp.mjs',
]);
const MAX_LINES = 800;

const FORBIDDEN_PATHS = [
  'src/orchestrator',
  'src/delivery',
  'src/audit',
  'src/worker.mjs',
  'src/competition.mjs',
  'src/cli.mjs',
  'plugin/report.mjs',
  'plugin/audit.mjs',
  'plugin/receipt.mjs',
  'plugin/claim-support.mjs',
  'plugin/repair.mjs',
  'plugin/verify-report.mjs',
  'plugin/host-model-bridge.mjs',
  'plugin/worker-client.mjs',
  'plugin/corpus-runtime.mjs',
  'plugin/corpus-service.mjs',
  'plugin/corpus-store.mjs',
  'plugin/decision-judge.mjs',
];

const FORBIDDEN_LEGACY_SYMBOLS = ['bear_report', 'bear_audit', 'bear_result'];

const FORBIDDEN_SECRET_PATTERNS = [
  { name: 'competition_env_source', re: /\/opt\/harness\/competition\.env/ },
  { name: 'npm_auth_token', re: /_authToken\s*=\s*\S+/ },
  { name: 'url_embedded_credentials', re: /https?:\/\/[^/\s:@]+:[^/\s@]+@/ },
  { name: 'openai_sk_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github_pat', re: /\bghp_[A-Za-z0-9]{30,}\b/ },
  { name: 'npm_token', re: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { name: 'slack_token', re: /\bxox[bp]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'firecrawl_key', re: /\bfc-[a-f0-9]{24,}\b/i },
  { name: 'tavily_key', re: /\btvly-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'private_key_block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'personal_email_pii', re: /\b[a-zA-Z0-9._%+-]+@(?:gmail|qq|163|126|outlook|hotmail|dp\.tech|bohrium|icloud|yahoo)\.[a-z]{2,}\b/i },
];

const exists = p => access(p).then(() => true, () => false);

async function walk(dir, predicate = () => true, realRoot = null) {
  const baseRoot = realRoot ?? await realpath(dir);
  const out = [];
  for (const ent of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist') continue;
    const full = join(dir, ent.name);
    const lst = await lstat(full).catch(() => null);
    if (!lst) continue;
    const real = await realpath(full).catch(() => null);
    if (!real || (real !== baseRoot && !real.startsWith(baseRoot + sep))) continue;
    if (ent.isDirectory()) out.push(...await walk(full, predicate, baseRoot));
    else if (predicate(full, ent.name)) out.push(full);
  }
  return out.sort();
}

function extractImports(code) {
  const rels = [];
  const bare = [];
  const patterns = [
    /^[ \t]*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"\n]+)['"]/gm,
    /^[ \t]*import\s*['"]([^'"\n]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      const spec = m[1];
      if (!spec) continue;
      if (spec.startsWith('.')) rels.push(spec);
      else if (!spec.startsWith('node:') && !spec.startsWith('/')) bare.push(spec);
    }
  }
  return { rels, bare };
}

export async function runPackageCheck() {
  const legacyPathHits = [];
  for (const rel of FORBIDDEN_PATHS) {
    if (await exists(join(ROOT, rel))) legacyPathHits.push(rel);
  }

  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  const pkgViolations = [];
  if (JSON.stringify(Object.keys(pkg.dependencies ?? {})) !== JSON.stringify(['pdfjs-dist'])) {
    pkgViolations.push(`dependencies must only contain pdfjs-dist; got ${JSON.stringify(pkg.dependencies)}`);
  }
  for (const peer of Object.keys(pkg.peerDependencies ?? {})) {
    if (pkg.peerDependenciesMeta?.[peer]?.optional !== true) {
      pkgViolations.push(`peerDependenciesMeta[${peer}].optional must be true`);
    }
  }
  for (const bad of ['node_modules', 'tests', 'scripts']) {
    if ((pkg.files ?? []).includes(bad)) pkgViolations.push(`files must not include ${bad}`);
  }
  if (!pkg.bin?.['bear-crosscheck-mcp'] || !await exists(join(ROOT, pkg.bin['bear-crosscheck-mcp']))) {
    pkgViolations.push('bin.bear-crosscheck-mcp entry missing');
  }

  const codeFiles = await walk(ROOT, (_full, name) => name.endsWith('.mjs') || name.endsWith('.js'));
  const lineViolations = [];
  const danglingImports = [];
  const hostLeakViolations = [];
  const legacySymbolHits = [];

  for (const file of codeFiles) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    if (rel.startsWith('tests/') || rel.startsWith('scripts/')) continue;
    const text = await readFile(file, 'utf8');
    const lines = text.split('\n').length;
    if (!LINE_EXEMPT.has(rel) && lines > MAX_LINES) {
      lineViolations.push(`${rel} (${lines}L > ${MAX_LINES})`);
    }
    for (const sym of FORBIDDEN_LEGACY_SYMBOLS) {
      if (text.includes(sym)) legacySymbolHits.push(`${rel} mentions ${sym}`);
    }
    const { rels, bare } = extractImports(text);
    for (const spec of rels) {
      const target = resolve(dirname(file), spec);
      if (!await exists(target)) danglingImports.push(`${rel} -> ${spec}`);
    }
    if (rel !== 'plugin/index.mjs') {
      for (const spec of bare) {
        if (spec.startsWith('@deepseek-ai/')) {
          hostLeakViolations.push(`${rel} imports ${spec}`);
        }
      }
    }
  }

  const shipFiles = await walk(ROOT, (full, name) => {
    const rel = relative(ROOT, full).replace(/\\/g, '/');
    if (rel.startsWith('tests/') || rel === 'scripts/check-package.mjs') return false;
    return /\.(?:mjs|js|json|sh|md|txt|yaml|yml)$/i.test(name);
  });
  const opsecHits = [];
  for (const file of shipFiles) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    const txt = await readFile(file, 'utf8');
    for (const { name, re } of FORBIDDEN_SECRET_PATTERNS) {
      if (re.test(txt)) opsecHits.push(`${rel} matched ${name}`);
    }
  }

  const ok = !legacyPathHits.length
    && !pkgViolations.length
    && !lineViolations.length
    && !danglingImports.length
    && !hostLeakViolations.length
    && !legacySymbolHits.length
    && !opsecHits.length;

  return {
    ok,
    checked_code_files: codeFiles.length,
    checked_ship_files: shipFiles.length,
    legacy_path_hits: legacyPathHits,
    pkg_violations: pkgViolations,
    line_violations: lineViolations,
    dangling_imports: danglingImports,
    host_leak_violations: hostLeakViolations,
    legacy_symbol_hits: legacySymbolHits,
    opsec_hits: opsecHits,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await runPackageCheck();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}
