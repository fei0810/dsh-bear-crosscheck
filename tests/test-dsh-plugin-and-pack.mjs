import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { apply, Config, inject, name } from '../plugin/index.mjs';
import { buildConfigSchema } from '../plugin/config.mjs';
import { acquirePdf } from '../src/search/pdf-acquisition.mjs';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exists = p => access(p).then(() => true, () => false);

test('[DSH 插件] 注册恰好 3 个工具，不带比赛遗产工具，并支持 client/review.js 渲染', async () => {
  assert.equal(name, 'bear');
  assert.deepEqual(inject, ['tools']);
  assert.ok(Config);
  const sNode = (kind, inner) => ({
    kind, inner, isVolatile: false,
    default() { return this; }, description() { return this; }, min() { return this; }, max() { return this; },
    volatile() { this.isVolatile = true; return this; },
  });
  const builtSchema = buildConfigSchema({
    object: f => sNode('object', f), string: () => sNode('string'), boolean: () => sNode('boolean'),
    number: () => sNode('number'), natural: () => sNode('natural'), array: i => sNode('array', i),
    union: a => sNode('union', a), const: v => sNode('const', v),
  });
  const checkNoNestedVolatile = (s, inVol = false, p = '$') => {
    if (!s || typeof s !== 'object') return;
    if (s.isVolatile) assert.equal(inVol, false, `Nested volatile field prohibited at ${p}`);
    if (s.kind === 'object' && s.inner) {
      for (const [k, v] of Object.entries(s.inner)) checkNoNestedVolatile(v, inVol || s.isVolatile, `${p}.${k}`);
    }
  };
  checkNoNestedVolatile(builtSchema);

  const registered = new Map();
  let disposed = false;
  let promptAdded = false;
  const ctx = {
    on() {},
    inject(names, fn) {
      if (names.includes('systemPrompt')) {
        fn({ systemPrompt: { section() { promptAdded = true; } } });
      }
    },
    effect(fn) {
      const cleanup = fn();
      assert.equal(typeof cleanup, 'function');
      cleanup();
      disposed = true;
    },
    get() { return undefined; },
    tools: { register(def) { registered.set(def.name, def); } },
  };
  apply(ctx, {});
  assert.equal(promptAdded, true);
  assert.equal(disposed, true);
  assert.deepEqual([...registered.keys()].sort(), ['bear_read', 'bear_review', 'bear_search']);

  let client;
  let Tail;
  let BundleConfig;
  let registeredTabTitle = '';
  const clientSrc = await readFile(join(ROOT, 'plugin/client/review.js'), 'utf8');
  assert.ok(clientSrc.includes('--dsw-alias-card-fill'), 'client CSS must use DSH card fill token');
  assert.ok(clientSrc.includes('--dsw-alias-label-primary'), 'client CSS must use DSH label primary token');
  assert.equal(/background\s*:\s*(?:#fff\b|white\b)/i.test(clientSrc), false, 'client CSS must not hardcode light-only #fff/white background');
  let hookIdx = 0;
  const hookStates = [];
  const effectCbs = [];
  const react = {
    useMemo: fn => fn(),
    useState: init => {
      const idx = hookIdx++;
      if (!(idx in hookStates)) hookStates[idx] = typeof init === 'function' ? init() : init;
      return [hookStates[idx], v => { hookStates[idx] = typeof v === 'function' ? v(hookStates[idx]) : v; }];
    },
    useEffect: fn => { effectCbs.push(fn); },
    useCallback: fn => fn,
    createElement: (type, props, ...children) => ({ type, props, children }),
  };
  vm.runInNewContext(clientSrc, {
    URL,
    document: { createElement: () => ({ set innerHTML(v) { this.value = v === '&#174;' ? '®' : v; } }) },
    window: { __ModuleLoader__: { load: mod => { client = mod.factory(() => react); } } },
  });
  const fakeCredSets = [];
  const fakeMutates = [];
  const injectDepsSeen = [];
  const fakeRemote = {
    credentials: {
      describe: async () => ({
        ok: true,
        value: { BEAR_BOHRIUM_ACCESS_KEY: { configured: true, source: 'user-env', writable: true } },
      }),
      set: async (ref, val) => { fakeCredSets.push([ref, val]); return { ok: true, value: undefined }; },
      unset: async () => ({ ok: true, value: undefined }),
    },
    $on: () => () => {},
  };
  const fakeConfigForms = {
    get: ns => ({
      getSnapshot: () => ({ status: 'ready', writable: true, revision: 3, value: { retrieval: { tier: 'keyless', depth: 'standard', bohr: { mode: 'mid', policy: 'gap_or_deep', preference: 'auto', payment_source: 'auto' } } } }),
      subscribe: () => () => {},
      mutate: async (ops, rev) => { fakeMutates.push({ ns, ops, rev }); return true; },
    }),
  };
  client.apply({
    effect: fn => fn(),
    inject: (deps, fn) => {
      injectDepsSeen.push(deps);
      return fn({
        configForms: fakeConfigForms,
        remote: fakeRemote,
        effect: fn2 => fn2(),
        slots: {
          inject: (_name, fn2) => fn2(),
          register: (slot, component) => {
            if (slot.name === 'plugins.bundle.config' && slot.key === 'dsh-bear-crosscheck') BundleConfig = component;
          },
        },
      });
    },
    sidebarRightTabs: { register(tab) { registeredTabTitle = tab.title(); } },
    sidebarRight: { openTab() {} },
    slots: {
      inject: (_name, fn) => fn(),
      register: (slot, component) => { if (slot.id === 'crosscheck-review') Tail = component; },
    },
  });
  assert.equal(registeredTabTitle, '原文对照');
  assert.equal(typeof BundleConfig, 'function');
  assert.deepEqual([...injectDepsSeen[0]], ['configForms', 'remote', 'remote.credentials']);

  const searchText = JSON.stringify({
    results: [
      { title: 'REVERT &#174; method', doi: '10.1000/revert', year: 2024, venue: 'PLOS One', claim_scope: 'abstract' },
      { title: 'Supplemental Information 3: GAPDH', doi: '10.7717/peerj.8568/supp-11', citable: false, claim_scope: 'metadata_only' },
      { title: 'Linear Range Protocol v1', doi: '10.17504/protocols.io.g78bzrw', year: 2017, claim_scope: 'abstract', study_signals: { study_type: 'protocol' } },
    ],
  });
  const nestedCall = { name: 'run_code', subCalls: [{ kind: 'tool-result', name: 'bear_search', content: [{ type: 'text', text: searchText }] }] };
  const el = Tail({
    turn: { turn: 1 },
    open() {},
    sessionId: 's1',
    useChat: select => select({ locations: { getTurn: () => ['n1'] }, nodes: new Map([['n1', { kind: 'tool-call', data: { root: nestedCall } }]]) }),
  });
  assert.equal(el.props.papers.length, 2, 'non-citable supplement must be excluded from candidate drawer');
  assert.equal(el.props.papers[0].url, 'https://doi.org/10.1000/revert');
  assert.equal(el.props.papers[1].studyType, 'protocol');
  const renderedPapers = el.type(el.props);
  assert.ok(JSON.stringify(renderedPapers).includes('实验方案'));

  // Verify BundleConfig unwraps Typert { ok: true, value } credential envelope and displays 已配置 · 来源 user-env
  hookIdx = 0;
  hookStates.length = 0;
  effectCbs.length = 0;
  const cfgOuter1 = BundleConfig({ view: 'page' });
  if (typeof cfgOuter1.type === 'function') cfgOuter1.type(cfgOuter1.props);
  for (const fn of effectCbs.splice(0)) fn();
  await new Promise(r => setTimeout(r, 10));
  hookIdx = 0;
  const cfgOuter = BundleConfig({ view: 'page' });
  const cfgTree = typeof cfgOuter.type === 'function' ? cfgOuter.type(cfgOuter.props) : cfgOuter;
  const cfgJson = JSON.stringify(cfgTree);
  assert.ok(cfgJson.includes('BEAR_BOHRIUM_ACCESS_KEY'));
  assert.ok(cfgJson.includes('已配置 · 来源：桌面凭据'), 'must unwrap Typert { ok: true, value } envelope');
  assert.equal(cfgJson.includes('BEAR_BOHRIUM_ACCESS_KEY · 状态未知'), false);
  const textParts = [];
  const collectText = node => {
    if (typeof node === 'string') { textParts.push(node); return; }
    if (Array.isArray(node)) { node.forEach(collectText); return; }
    if (!node || typeof node !== 'object' || node.type === 'style') return;
    if (node.props?.placeholder) textParts.push(node.props.placeholder);
    collectText(node.children);
  };
  collectText(cfgTree);
  const cfgVisibleText = textParts.join('\n');
  assert.ok(cfgVisibleText.includes('检索与密钥设置'));
  assert.ok(cfgVisibleText.includes('保存设置'));
  assert.ok(cfgVisibleText.includes('公开学术库（免密钥，默认）'));
  assert.ok(cfgVisibleText.includes('玻尔 AccessKey（推荐，填入后自动开启进阶检索）'));
  assert.ok(cfgVisibleText.includes('本地 PDF / Zotero 文献库（可选，免联网精读）'));
  assert.ok(cfgVisibleText.includes('Firecrawl API Key'));
  for (const bannedUi of ['检索档位 (tier)', 'ultra_low', 'gap_or_deep', '来源 user-env', 'budget_cny', '消费上限', '强推', 'SciMaster AccessKey', '同源']) {
    assert.equal(cfgVisibleText.includes(bannedUi), false, `BundleConfig visible text must not contain "${bannedUi}"`);
  }
  const zhMeta = JSON.parse(await readFile(join(ROOT, 'locale/zh.json'), 'utf8'));
  const enMeta = JSON.parse(await readFile(join(ROOT, 'locale/en.json'), 'utf8'));
  assert.equal(zhMeta.meta?.title, '有据可查 · 论文查证与科研问答');
  assert.equal(enMeta.meta?.title, 'Bear CrossCheck · Paper Verification & Research Q&A');
  const pkgJson = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  assert.ok(String(pkgJson.repository?.url || '').includes('fei0810/dsh-bear-crosscheck'));
  assert.equal(pkgJson.engines?.dsh, '>=0.2.3-alpha.2 <0.4.0 || ^0.4.0-alpha.1');
  assert.equal(pkgJson.bin?.['bear-crosscheck-mcp'], 'bin/bear-crosscheck-mcp.mjs');
  const lockJson = JSON.parse(await readFile(join(ROOT, 'package-lock.json'), 'utf8'));
  const lockRoot = lockJson.packages?.[''] ?? {};
  assert.equal(lockRoot.engines?.dsh, pkgJson.engines?.dsh);
  assert.equal(lockRoot.bin?.['bear-crosscheck-mcp'], pkgJson.bin?.['bear-crosscheck-mcp']);
  for (const [peer, range] of Object.entries(pkgJson.peerDependencies ?? {})) {
    if (peer.startsWith('@deepseek-ai/dsh-')) {
      assert.equal(range, '>=0.2.1-rc.5 <0.4.0 || ^0.4.0-alpha.1', `${peer} must support DSH 0.2/0.3/0.4`);
    }
    assert.equal(lockRoot.peerDependencies?.[peer], range, `lockfile peer ${peer} must match package.json`);
  }
  const parseSemver = v => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
    if (!m) return null;
    return { maj: Number(m[1]), min: Number(m[2]), pat: Number(m[3]), pre: m[4] ? m[4].split('.') : null };
  };
  const cmpPre = (a, b) => {
    if (!a && !b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] === undefined) return -1;
      if (b[i] === undefined) return 1;
      const na = /^\d+$/.test(a[i]), nb = /^\d+$/.test(b[i]);
      if (na && nb) { if (Number(a[i]) !== Number(b[i])) return Number(a[i]) - Number(b[i]); }
      else if (na !== nb) return na ? -1 : 1;
      else if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
  };
  const cmpSemver = (a, b) => (a.maj - b.maj) || (a.min - b.min) || (a.pat - b.pat) || cmpPre(a.pre, b.pre);
  const satisfiesDsh = v => {
    const s = parseSemver(v);
    if (!s) return false;
    const legacy = (!s.pre || (s.maj === 0 && s.min === 2 && s.pat === 3))
      && cmpSemver(s, parseSemver('0.2.3-alpha.2')) >= 0
      && cmpSemver(s, parseSemver('0.4.0-0')) < 0;
    const v04 = s.maj === 0 && s.min === 4 && cmpSemver(s, parseSemver('0.4.0-alpha.1')) >= 0;
    return legacy || v04;
  };
  for (const okVer of ['0.2.3-alpha.2', '0.3.4', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0']) {
    assert.equal(satisfiesDsh(okVer), true, `engines.dsh must match ${okVer}`);
  }
  for (const badVer of ['0.2.2', '0.4.0-alpha.0', '0.5.0-alpha.1', '0.5.0']) {
    assert.equal(satisfiesDsh(badVer), false, `engines.dsh must reject ${badVer}`);
  }
  const iconSvg = await readFile(join(ROOT, 'plugin/icon.svg'), 'utf8');
  assert.equal(iconSvg.includes('#3b2a1e'), false, 'plugin/icon.svg must use redesigned icon, not legacy brown placeholder');
  const patchYml = await readFile(join(ROOT, 'plugin/cordis.patch.yml'), 'utf8');
  assert.ok(patchYml.includes('- id: bear-crosscheck'), 'cordis.patch.yml must register host row');
  assert.ok(patchYml.includes("name: 'dsh-bear-crosscheck'"), 'cordis.patch.yml must reference dsh-bear-crosscheck');
  assert.ok(patchYml.includes('- id: preset-bear-crosscheck'), 'cordis.patch.yml must register preset row');
  assert.ok(patchYml.includes("name: '@deepseek-ai/dsh-agent-preset'"), 'cordis.patch.yml must instantiate dsh-agent-preset');
  assert.ok(patchYml.includes('name: 有据可查 · 论文查证'), 'cordis.patch.yml must expose preset display name');
  assert.equal(patchYml.includes('@deepseek-ai/dsh-tool-office'), false, 'cordis.patch.yml must not reference removed dsh-tool-office');
  const readmeText = await readFile(join(ROOT, 'README.md'), 'utf8');
  const detailText = await readFile(join(ROOT, 'docs/DETAIL.md'), 'utf8');
  assert.ok(readmeText.includes('@熊言熊语') && readmeText.includes('kaopu_bear'), 'README must include developer credit and WeChat');
  assert.ok(detailText.includes('@熊言熊语') && detailText.includes('kaopu_bear'), 'DETAIL.md must include developer credit and WeChat');
  for (const rel of ['locale/zh.json', 'locale/en.json', 'README.md', 'docs/DETAIL.md', 'plugin/config.mjs', 'docs/DEVELOPMENT.md', 'plugin/CONFIG.md', 'plugin/client/review.js', 'package.json', 'skills/bear-crosscheck/SKILL.md']) {
    const text = await readFile(join(ROOT, rel), 'utf8');
    if (['locale/zh.json', 'README.md', 'docs/DETAIL.md', 'plugin/config.mjs'].includes(rel)) {
      assert.ok(text.includes('推荐'), `${rel} should use restrained 推荐 wording`);
    }
    for (const banned of ['强推', '强推荐', '各种', 'SciMaster', 'scimaster', '同源', 'search-paper', '双壳', '重新出发', '联邦学术检索', '引感', 'CiteSense', 'citesense']) {
      assert.equal(text.includes(banned), false, `${rel} must not contain "${banned}"`);
    }
  }
  const visit = (node, fn) => {
    if (!node || typeof node !== 'object') return;
    fn(node);
    if (Array.isArray(node.children)) node.children.forEach(c => visit(c, fn));
    if (Array.isArray(node)) node.forEach(c => visit(c, fn));
  };
  let foundAkInput = false;
  visit(cfgTree, n => {
    if (n.type === 'input' && n.props?.type === 'password' && !foundAkInput) {
      foundAkInput = true;
      assert.equal(typeof n.props.onChange, 'function');
    }
  });
  assert.equal(foundAkInput, true);
});

test('[打包与无 DSH 独立运行] npm pack 产物无比赛遗产且可在仅含 pdfjs-dist 环境下加载 MCP', async () => {
  const work = await mkdtemp(join(tmpdir(), 'crosscheck-pack-'));
  try {
    const { stdout: packOut } = await execFileAsync('npm', ['pack', '--pack-destination', work, '--json'], { cwd: ROOT });
    const packed = JSON.parse(packOut);
    const tgzPath = join(work, packed[0].filename);
    const extractDir = join(work, 'unpacked');
    await execFileAsync('mkdir', ['-p', extractDir]);
    await execFileAsync('tar', ['-xzf', tgzPath, '-C', extractDir]);

    const pkgDir = join(extractDir, 'package');
    for (const expected of [
      'bin/bear-crosscheck-mcp.mjs',
      'mcp/server.mjs',
      'skills/bear-crosscheck/SKILL.md',
      'plugin/index.mjs',
      'plugin/cordis.patch.yml',
      'plugin/core-runtime.mjs',
      'plugin/client/review.js',
      'src/search/bohr-search.mjs',
      'locale/zh.json',
      'docs/DETAIL.md',
    ]) {
      assert.ok(await exists(join(pkgDir, expected)), `tarball must include ${expected}`);
    }
    for (const forbidden of [
      'node_modules',
      'src/search/scimaster-search.mjs',
      'src/orchestrator',
      'src/delivery',
      'src/audit',
      'src/worker.mjs',
      'plugin/report.mjs',
      'plugin/audit.mjs',
    ]) {
      assert.equal(await exists(join(pkgDir, forbidden)), false, `tarball must NOT include ${forbidden}`);
    }

    // Symlink ONLY pdfjs-dist (without any @deepseek-ai/* package) to prove pure MCP independence.
    await execFileAsync('mkdir', ['-p', join(pkgDir, 'node_modules')]);
    await symlink(join(ROOT, 'node_modules', 'pdfjs-dist'), join(pkgDir, 'node_modules', 'pdfjs-dist'));

    const mcpUrl = pathToFileURL(join(pkgDir, 'mcp/server.mjs')).href;
    const runtimeUrl = pathToFileURL(join(pkgDir, 'plugin/core-runtime.mjs')).href;
    const { stdout: checkOut } = await execFileAsync(process.execPath, [
      '--input-type=module', '-e',
      `const m = await import(${JSON.stringify(mcpUrl)}); const r = await import(${JSON.stringify(runtimeUrl)}); console.log(JSON.stringify({ mcp: typeof m.createMcpServer, rt: typeof r.createCrossCheckRuntime }));`,
    ]);
    assert.deepEqual(JSON.parse(checkOut), { mcp: 'function', rt: 'function' });

    const skillMd = await readFile(join(ROOT, 'skills/bear-crosscheck/SKILL.md'), 'utf8');
    assert.match(skillMd, /^user-invocable:\s*false$/m, 'bundled SKILL.md must declare user-invocable: false');

    // Verify acquirePdf works inside macOS /var tmpdir without throwing symlink false positive
    const pdfDir = join(work, 'pdf-dl');
    await assert.rejects(
      acquirePdf('https://127.0.0.1/bad', join(work, 'unused')),
      /unsafe or non-public/i,
    );
    const badDirLink = join(work, 'link-dir');
    await symlink(extractDir, badDirLink);
    await assert.rejects(
      acquirePdf('https://example.com/a.pdf', badDirLink, undefined, 1024, {
        request: async () => { throw new Error('NETWORK_MUST_NOT_RUN'); },
      }),
      /symlinked PDF acquisition directory/i,
    );
    void pdfDir;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

function validateSchemaStrict(value, schema, path = 'value', errors = []) {
  if (!schema || typeof schema !== 'object') return errors;
  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.some(branch => validateSchemaStrict(value, branch, path, []).length === 0);
    if (!matched) errors.push(`${path}: matched none of oneOf branches (got ${value === null ? 'null' : typeof value})`);
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum`);
    return errors;
  }
  if (schema.type === 'null') {
    if (value !== null) errors.push(`${path}: expected null`);
    return errors;
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`);
    return errors;
  }
  if (schema.type === 'integer') {
    if (!Number.isInteger(value)) errors.push(`${path}: expected integer`);
    return errors;
  }
  if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected number`);
    return errors;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string`);
    return errors;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) { errors.push(`${path}: expected array`); return errors; }
    if (schema.items) {
      value.forEach((el, i) => validateSchemaStrict(el, schema.items, `${path}[${i}]`, errors));
    }
    return errors;
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${path}: expected object`);
      return errors;
    }
    for (const req of schema.required ?? []) {
      if (!Object.hasOwn(value, req) || value[req] === undefined) {
        errors.push(`${path}.${req}: missing required property`);
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (Object.hasOwn(props, k)) {
        validateSchemaStrict(v, props[k], `${path}.${k}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${k}: undeclared property (additionalProperties: false)`);
      }
    }
    return errors;
  }
  return errors;
}

test('[DSH 0.4 严格 output.schema] bear_search / bear_read / bear_review 返回值零未声明字段', async () => {
  const { TOOL_CONTRACTS } = await import('../plugin/contracts.mjs');
  const { runSearch } = await import('../plugin/search.mjs');
  const { runRead } = await import('../plugin/read.mjs');

  // 1. bear_search with local_corpus (indexed_count) + error_detail
  const localOnlyRes = await runSearch({
    args: { query: 'cancer health economics', scope: 'local', limit: 5 },
    plan: { providers: ['openalex'], depth: 'standard', searchOptions: {} },
    localSearch: async () => ({
      status: 'completed',
      successful: true,
      indexed_count: 12,
      candidates: [{
        document: {
          source_id: 'zot_1',
          doc_id: 'zot_1',
          metadata: { title: 'Cancer health economics study', year: 2024, doi: '10.1000/test-econ' },
        },
        score: 0.9,
        matched_fields: ['title'],
      }],
    }),
  });
  const hybridRes = await runSearch({
    args: { query: 'cancer health economics', scope: 'hybrid', limit: 5 },
    plan: { providers: ['openalex'], depth: 'standard', searchOptions: {} },
    localSearch: async () => ({
      status: 'completed',
      successful: true,
      indexed_count: 12,
      candidates: [],
    }),
    federatedSearch: async () => ({
      status: 'completed',
      transport_status: 'completed',
      query: 'cancer health economics',
      effective_mode: 'biomed',
      results: [{ title: 'External paper', doi: '10.1000/ext', citable: true, sources_matched: ['openalex'] }],
      providers_queried: ['openalex'],
      diagnostics: [{
        provider: 'openalex',
        status: 'failed',
        query: 'cancer health economics',
        hit_count: 0,
        relevant_count: 0,
        successful: false,
        error_detail: 'HTTP 503',
        indexed_count: 0,
      }],
    }),
  });
  assert.deepEqual(validateSchemaStrict(localOnlyRes, TOOL_CONTRACTS.bear_search.output.schema), []);
  assert.deepEqual(validateSchemaStrict(hybridRes, TOOL_CONTRACTS.bear_search.output.schema), []);

  // 2. bear_read with page_verified: false & supplementary_hint
  const readRes = await runRead({
    args: { doc_id: 'loc_1', query: 'table s1' },
    corpus: {
      read: async () => ({
        ok: true,
        status: 'ready',
        page_verified: false,
        supplementary_hint: 'Companion Table S1 available.',
        source: { source_id: 'loc_1', doc_id: 'loc_1', title: 'Main paper', origin: 'local_project', read_scope: 'full_text' },
        passages: [{ passage_id: 'p1', text: 'Sample text for testing strict output schema.', start: 0, end: 43 }],
        anchors: [],
        candidates: [],
        next: null,
        cache: { hit: false, source_verified_by: null, parser: 'pdfjs', artifact_sha256: null },
        degradations: [],
      }),
    },
  });
  assert.deepEqual(validateSchemaStrict(readRes, TOOL_CONTRACTS.bear_read.output.schema), []);

  // 3. bear_review output schema allows flexible review payloads
  assert.deepEqual(validateSchemaStrict({ ok: true, format: 'crosscheck.review.v1', items: [] }, TOOL_CONTRACTS.bear_review.output.schema), []);

  // 4. review.js no longer hard-caps displayed turn paper count at 12
  const reviewJs = await readFile(join(ROOT, 'plugin/client/review.js'), 'utf8');
  assert.ok(reviewJs.includes('totalPapers: allPapers.length'), 'review.js must preserve real deduplicated paper count');
  assert.ok(reviewJs.includes("展开其余 "), 'review.js must allow expanding beyond the first 12 papers');
  assert.equal(reviewJs.includes('最多列出 12 篇'), false, 'review.js must not show legacy 12-paper cap copy');
});
