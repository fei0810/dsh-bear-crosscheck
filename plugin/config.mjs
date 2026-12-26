/**
 * @fileoverview Bear CrossCheck 插件配置与档位解析（轻量化跨宿主版本）。
 *
 * 不在模块顶层 import @deepseek-ai/schemastery，以便 MCP 与离线测试
 * 在无 DSH 宿主的纯 Node 环境下直接加载。
 */
import { splitLocalDirList } from './local-paths.mjs';

export const KEYLESS_PROVIDERS = Object.freeze([
  'openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv', 'openaire',
  'datacite', 'hal', 'clinicaltrials_v2', 'pubchem_chembl', 'ietf',
  'worldbank', 'google_patents', 'mediawiki_seed',
]);

export const STANDARD_PROVIDERS = Object.freeze(['s2_lookup']);

/** 默认优先路由玻尔 CLI（bohr-cli，推荐），同时保留 Exa 与 Parallel 供用户自由选择。 */
export const PAID_PROVIDERS = Object.freeze(['bohr_paid', 'exa_paid', 'parallel_paid']);

export const SELECTABLE_PROVIDERS = Object.freeze([
  ...KEYLESS_PROVIDERS,
  ...STANDARD_PROVIDERS,
  ...PAID_PROVIDERS,
]);

export const TIERS = Object.freeze(['keyless', 'standard', 'paid']);
export const RETRIEVAL_DEPTHS = Object.freeze(['quick', 'standard', 'deep']);
export const BOHR_MODES = Object.freeze(['auto', 'ultra_low', 'low', 'mid', 'high']);
export const BOHR_PREFERENCES = Object.freeze(['auto', 'English', 'Chinese', 'default']);
export const BOHR_PAYMENT_SOURCES = Object.freeze(['auto', 'photon', 'balance']);
export const BOHR_POLICIES = Object.freeze(['gap_or_deep', 'primary']);
export const BOHR_TRANSPORTS = Object.freeze(['http', 'cli']);

export const DEFAULT_CREDENTIAL_REFS = Object.freeze({
  bohrium: 'BEAR_BOHRIUM_ACCESS_KEY',
  exa: 'BEAR_EXA_API_KEYS',
  parallel: 'BEAR_PARALLEL_API_KEYS',
  s2: 'BEAR_S2_API_KEYS',
  ncbi: 'BEAR_NCBI_API_KEY',
  openalex: 'BEAR_OPENALEX_API_KEYS',
  contact_email: 'BEAR_CONTACT_EMAIL',
});

export const DEFAULT_CONFIG = Object.freeze({
  retrieval: Object.freeze({
    tier: 'keyless',
    depth: 'standard',
    enable: Object.freeze([]),
    disable: Object.freeze([]),
    credentials: Object.freeze({
      bohrium: null,
      exa: null,
      parallel: null,
      s2: null,
      ncbi: null,
      openalex: null,
    }),
    contact_email: false,
    local_library: Object.freeze({
      enabled: true,
      dirs: Object.freeze([]),
      attachment_roots: Object.freeze([]),
      zotero_bib: null,
      max_files: 200,
    }),
    paid: Object.freeze({
      budget_cny: 0,
      max_searches_per_run: 40,
    }),
    bohr: Object.freeze({
      mode: 'auto',
      preference: 'auto',
      payment_source: 'auto',
      policy: 'gap_or_deep',
      max_searches_per_run: 6,
      timeout_ms: 180000,
      poll_interval_ms: 2500,
      base_url: 'https://open.bohrium.com',
      transport: 'http',
      bohr_binary: null,
    }),
  }),
  storage: Object.freeze({
    keep_runs: 20,
    state_dir: null,
    workspace_roots: Object.freeze([]),
  }),
  workflow: Object.freeze({
    targeted_reread_experiment: false,
  }),
});

export function buildConfigSchema(Schema) {
  const credRef = label => Schema.string().default(null).description(`${label} 的宿主凭据引用名；留空用默认名`);
  const markVolatile = schema => (typeof schema?.volatile === 'function' ? schema.volatile() : schema);
  return Schema.object({
    retrieval: markVolatile(Schema.object({
      tier: Schema.union(TIERS.map(t => Schema.const(t))).default('keyless')
        .description('keyless 公开学术库（免密钥）；standard 启用免费提速密钥；paid 启用玻尔 CLI（bohr-cli，推荐）或 Exa/Parallel 进阶检索'),
      depth: Schema.union(RETRIEVAL_DEPTHS.map(d => Schema.const(d))).default('standard')
        .description('quick 快速核查；standard 常规检索（默认）；deep 深度扩展检索词与补充源'),
      enable: Schema.array(Schema.union(SELECTABLE_PROVIDERS.map(p => Schema.const(p)))).default([])
        .description('在档位基础上追加的检索源'),
      disable: Schema.array(Schema.union(SELECTABLE_PROVIDERS.map(p => Schema.const(p)))).default([])
        .description('在档位基础上剔除的检索源；优先于 enable'),
      credentials: Schema.object({
        bohrium: credRef('玻尔 AccessKey（推荐，用于启用玻尔 CLI 论文检索）'),
        exa: credRef('Exa'),
        parallel: credRef('Parallel'),
        ncbi: credRef('PubMed NCBI'),
        s2: credRef('Semantic Scholar'),
        openalex: credRef('OpenAlex'),
      }).description('检索密钥引用名'),
      contact_email: Schema.boolean().default(false)
        .description('为真时从宿主凭据读取联系邮箱，用于 Crossref/NCBI 礼貌池'),
      local_library: Schema.object({
        enabled: Schema.boolean().default(true)
          .description('启用本地 PDF / Zotero 文献库检索（配置 dirs 或 zotero_bib 后生效）'),
        dirs: Schema.array(Schema.string()).default([])
          .description('本地论文 PDF 文件夹路径列表（支持 ~/ 开头，自动增量索引）'),
        attachment_roots: Schema.array(Schema.string()).default([])
          .description('额外授权读取的本地附件根目录（如 ~/Zotero/storage；仅允许显式授权目录，不自动扫描）'),
        zotero_bib: Schema.string().default(null)
          .description('可选：Zotero / Better BibTeX 导出的 .bib 文件路径（自动关联题录、DOI 与同目录受控 PDF 附件）'),
        max_files: Schema.natural().min(1).max(2000).default(200)
          .description('本地索引最多收录的 PDF 文件数（1-2000）'),
      }).description('本地 PDF / Zotero 文献库（可选）'),
      paid: Schema.object({
        budget_cny: Schema.number().min(0).default(0)
          .description('Exa / Parallel 单次会话消费上限（元）；玻尔 CLI 使用平台自身额度，不受此项限制'),
        max_searches_per_run: Schema.natural().default(40)
          .description('单次运行 Exa/Parallel 检索次数上限'),
      }).description('Exa/Parallel 预算'),
      bohr: Schema.object({
        mode: Schema.union(BOHR_MODES.map(m => Schema.const(m))).default('auto')
          .description('玻尔 CLI 检索规格：auto（推荐，日常走 low、深度自动升 mid）/ ultra_low / low / mid / high'),
        preference: Schema.union(BOHR_PREFERENCES.map(p => Schema.const(p))).default('auto')
          .description('语言偏好：auto（按查询语言自动选择） / English / Chinese / default'),
        payment_source: Schema.union(BOHR_PAYMENT_SOURCES.map(p => Schema.const(p))).default('auto')
          .description('玻尔扣费顺序：auto（优先抵扣免费额度与光子）/ photon / balance'),
        policy: Schema.union(BOHR_POLICIES.map(p => Schema.const(p))).default('gap_or_deep')
          .description('gap_or_deep 公开库优先、结果不足时补充；primary 每次检索直接启用'),
        max_searches_per_run: Schema.natural().min(1).max(50).default(6)
          .description('单次运行最多提交玻尔 CLI 新任务次数'),
        timeout_ms: Schema.natural().min(200).max(300000).default(180000)
          .description('玻尔 CLI 单次轮询超时（毫秒）'),
        poll_interval_ms: Schema.natural().min(50).max(10000).default(2500)
          .description('玻尔 CLI 状态轮询间隔（毫秒）'),
        base_url: Schema.string().default('https://open.bohrium.com')
          .description('玻尔接口根地址'),
        transport: Schema.union(BOHR_TRANSPORTS.map(t => Schema.const(t))).default('http')
          .description('http 直连玻尔接口（默认）；cli 调用本机 bohr 命令行'),
        bohr_binary: Schema.string().default(null)
          .description('仅 transport=cli 时可选，指定 bohr 可执行文件路径'),
      }).description('玻尔 CLI（bohr-cli）论文检索（推荐）'),
    }).description('检索')),
    storage: Schema.object({
      keep_runs: Schema.natural().min(1).default(20).description('保留缓存文件数'),
      state_dir: Schema.string().default(null).description('证据集合与状态目录；留空用 ~/.bear-crosscheck/state'),
      workspace_roots: Schema.array(Schema.string()).default([]).description('授权 bear_review 直读稿件与写出核验报告的工作区目录'),
    }).description('存储'),
    workflow: Schema.object({
      targeted_reread_experiment: Schema.boolean().default(false)
        .description('实验开关。高风险 bear_read 自动执行至多一次同一来源定向补读，默认关闭'),
    }).description('风险感知工作流实验'),
  });
}

export function unwrapVolatileConfig(value) {
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.get === 'function') {
    return unwrapVolatileConfig(value.get());
  }
  if (Array.isArray(value)) return value.map(unwrapVolatileConfig);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = unwrapVolatileConfig(item);
    return out;
  }
  return value;
}

export class BearConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BearConfigError';
    this.code = code;
  }
}

export function withDefaults(config = {}, defaults = DEFAULT_CONFIG) {
  const plain = unwrapVolatileConfig(config);
  const out = {};
  for (const [key, def] of Object.entries(defaults)) {
    const value = plain?.[key];
    if (def && typeof def === 'object' && !Array.isArray(def)) out[key] = withDefaults(value ?? {}, def);
    else out[key] = value === undefined || value === null ? (Array.isArray(def) ? [...def] : def) : value;
  }
  return out;
}

export function credentialRef(config, key) {
  const configured = config.retrieval?.credentials?.[key];
  return typeof configured === 'string' && configured.trim() ? configured.trim() : DEFAULT_CREDENTIAL_REFS[key];
}

export function retrievalAllowSet(retrieval) {
  const tier = retrieval.tier;
  if (!TIERS.includes(tier)) throw new BearConfigError('BEAR_CONFIG_INVALID', `Unknown retrieval tier: ${tier}`);
  if (!RETRIEVAL_DEPTHS.includes(retrieval.depth)) {
    throw new BearConfigError('BEAR_CONFIG_INVALID', `Unknown retrieval depth: ${retrieval.depth}`);
  }
  for (const name of [...retrieval.enable, ...retrieval.disable]) {
    if (!SELECTABLE_PROVIDERS.includes(name)) throw new BearConfigError('BEAR_CONFIG_INVALID', `Unknown retrieval source: ${name}`);
  }
  const base = tier === 'keyless' ? KEYLESS_PROVIDERS
    : tier === 'standard' ? [...KEYLESS_PROVIDERS, ...STANDARD_PROVIDERS]
      : SELECTABLE_PROVIDERS;
  const allow = new Set(base);
  for (const name of retrieval.enable) {
    if (PAID_PROVIDERS.includes(name) && tier !== 'paid') {
      throw new BearConfigError('BEAR_PAID_WITHOUT_TIER', `Source ${name} is advanced/paid; set retrieval.tier to "paid" to enable it`);
    }
    allow.add(name);
  }
  for (const name of retrieval.disable) allow.delete(name);

  // 仅当用户排除了 bohr_paid 且只保留 exa_paid/parallel_paid 时才硬性要求 budget_cny > 0。
  const wantsBudgetedPaid = allow.has('exa_paid') || allow.has('parallel_paid');
  if (tier === 'paid' && !allow.has('bohr_paid') && wantsBudgetedPaid && !(retrieval.paid.budget_cny > 0)) {
    throw new BearConfigError('BEAR_PAID_WITHOUT_BUDGET', 'exa_paid/parallel_paid enabled without positive retrieval.paid.budget_cny');
  }

  const credentialKeys = tier === 'keyless'
    ? []
    : tier === 'standard'
      ? ['s2', 'openalex', 'ncbi']
      : ['bohrium', 's2', 'openalex', 'ncbi', 'exa', 'parallel'];
  return { tier, allow: [...allow], credentialKeys };
}

export async function resolveRetrievalPlan(config, resolveCredential) {
  const { tier, allow, credentialKeys } = retrievalAllowSet(config.retrieval);
  const keys = {};
  const degradations = [];
  let bohrTrustedHostOnly = false;
  for (const key of credentialKeys) {
    let value = resolveCredential ? await resolveCredential(credentialRef(config, key)) : undefined;
    if (!value && key === 'bohrium' && !config.retrieval?.credentials?.bohrium && resolveCredential) {
      for (const fallbackRef of ['BOHR_ACCESS_KEY', 'BOHRIUM_ACCESS_KEY']) {
        value = await resolveCredential(fallbackRef);
        if (value) {
          bohrTrustedHostOnly = true;
          break;
        }
      }
    }
    if (value) keys[key] = value;
  }
  const allowSet = new Set(allow);
  const explicitEnable = new Set(config.retrieval.enable ?? []);
  const hasActivePaidProvider = Boolean(keys.bohrium && allowSet.has('bohr_paid'))
    || Boolean((config.retrieval.paid.budget_cny > 0) && ((keys.exa && allowSet.has('exa_paid')) || (keys.parallel && allowSet.has('parallel_paid'))));
  const hasActiveStandardCred = Boolean(keys.s2 || keys.openalex || keys.ncbi);
  const shouldReportMissing = provider => explicitEnable.has(provider)
    || (tier === 'paid' && !hasActivePaidProvider && (provider === 'bohr_paid' || (!allowSet.has('bohr_paid') && PAID_PROVIDERS.includes(provider))))
    || (tier === 'standard' && !hasActiveStandardCred && provider === 's2_lookup');
  const dropIfNoKey = (provider, key) => {
    if (allowSet.has(provider) && !keys[key]) {
      allowSet.delete(provider);
      if (shouldReportMissing(provider)) {
        degradations.push({
          capability: `retrieval.${provider}`,
          reason_code: 'credential_missing',
          impact: `${provider} is enabled by tier "${tier}" but credential ${credentialRef(config, key)} is not configured; skipped`,
          retryable: false,
        });
      }
    }
  };
  dropIfNoKey('bohr_paid', 'bohrium');
  dropIfNoKey('exa_paid', 'exa');
  dropIfNoKey('parallel_paid', 'parallel');
  dropIfNoKey('s2_lookup', 's2');

  if (tier === 'paid' && !(config.retrieval.paid.budget_cny > 0)) {
    for (const budgeted of ['exa_paid', 'parallel_paid']) {
      if (allowSet.has(budgeted)) {
        allowSet.delete(budgeted);
        if (explicitEnable.has(budgeted)) {
          degradations.push({
            capability: `retrieval.${budgeted}`,
            reason_code: 'paid_budget_unconfigured',
            impact: `${budgeted} was skipped because retrieval.paid.budget_cny is 0 (bohr-cli uses Bohrium quota independently)`,
            retryable: false,
          });
        }
      }
    }
  }

  let contactEmail = '';
  if (config.retrieval.contact_email && resolveCredential) {
    contactEmail = String((await resolveCredential(credentialRef(config, 'contact_email'))) ?? '').trim();
  }
  if (!contactEmail && config.retrieval.contact_email && process.env.BEAR_CONTACT_EMAIL) {
    contactEmail = String(process.env.BEAR_CONTACT_EMAIL).trim();
  }
  if (contactEmail && !process.env.BEAR_POLITE_CONTACT) {
    process.env.BEAR_POLITE_CONTACT = contactEmail;
  }

  const bh = config.retrieval.bohr ?? DEFAULT_CONFIG.retrieval.bohr;
  return {
    tier,
    depth: config.retrieval.depth,
    providers: [...allowSet],
    degradations,
    paid: {
      budget_cny: config.retrieval.paid.budget_cny,
      max_searches_per_run: config.retrieval.paid.max_searches_per_run,
    },
    contactEmail,
    searchOptions: {
      ...(contactEmail ? { contactEmail } : {}),
      openalexApiKey: keys.openalex ?? '',
      s2ApiKey: keys.s2 ?? '',
      ncbiApiKey: keys.ncbi ?? '',
      bohrApiKey: allowSet.has('bohr_paid') ? keys.bohrium ?? '' : '',
      exaApiKey: allowSet.has('exa_paid') ? keys.exa ?? '' : '',
      parallelApiKey: allowSet.has('parallel_paid') ? keys.parallel ?? '' : '',
      bohr: {
        mode: bh.mode,
        preference: bh.preference,
        paymentSource: bh.payment_source,
        policy: bh.policy,
        maxSearchesPerRun: bh.max_searches_per_run,
        timeoutMs: bh.timeout_ms,
        pollIntervalMs: bh.poll_interval_ms,
        baseUrl: bh.base_url,
        transport: bh.transport,
        bohrBinary: bh.bohr_binary,
        ...(bohrTrustedHostOnly ? { trustedHostOnly: true } : {}),
      },
    },
  };
}

/**
 * 从环境变量构建配置与凭据解析器（供 MCP Server 与独立运行脚本使用）。
 * 只要设置了 BEAR_BOHRIUM_ACCESS_KEY / BOHR_ACCESS_KEY 即自动启用 paid + bohr_paid。
 */
export function fromEnvConfig(env = process.env) {
  const bohriumKey = (env.BEAR_BOHRIUM_ACCESS_KEY || env.BOHR_ACCESS_KEY || env.BOHRIUM_ACCESS_KEY || '').trim();
  const exaKey = (env.BEAR_EXA_API_KEYS || env.EXA_API_KEYS || env.EXA_API_KEY || '').trim();
  const parallelKey = (env.BEAR_PARALLEL_API_KEYS || env.PARALLEL_API_KEYS || env.PARALLEL_API_KEY || '').trim();
  const s2Key = (env.BEAR_S2_API_KEYS || env.S2_API_KEYS || env.S2_API_KEY || '').trim();
  const openalexKey = (env.BEAR_OPENALEX_API_KEYS || env.OPENALEX_API_KEYS || env.OPENALEX_API_KEY || '').trim();
  const ncbiKey = (env.BEAR_NCBI_API_KEY || env.NCBI_API_KEY || '').trim();
  const contactEmail = (env.BEAR_CONTACT_EMAIL || env.BEAR_POLITE_CONTACT || '').trim();
  if (contactEmail && env === process.env && !process.env.BEAR_POLITE_CONTACT) {
    process.env.BEAR_POLITE_CONTACT = contactEmail;
  }

  const rawBudget = Number(env.BEAR_PAID_BUDGET_CNY ?? 0);
  const budgetCny = Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : 0;
  const hasPaidCreds = Boolean(bohriumKey || ((exaKey || parallelKey) && budgetCny > 0));
  const hasStandardCreds = Boolean(s2Key || openalexKey || ncbiKey);
  const tier = env.BEAR_RETRIEVAL_TIER && TIERS.includes(env.BEAR_RETRIEVAL_TIER)
    ? env.BEAR_RETRIEVAL_TIER
    : (hasPaidCreds ? 'paid' : hasStandardCreds ? 'standard' : 'keyless');

  const depth = RETRIEVAL_DEPTHS.includes(env.BEAR_RETRIEVAL_DEPTH) ? env.BEAR_RETRIEVAL_DEPTH : 'standard';
  const bhTimeout = Number(env.BEAR_BOHR_TIMEOUT_MS);
  const bhPoll = Number(env.BEAR_BOHR_POLL_INTERVAL_MS);
  const bhMax = Number(env.BEAR_BOHR_MAX_SEARCHES);

  const localDirs = splitLocalDirList(env.BEAR_LOCAL_LIBRARY_DIRS || '');
  const attachmentRoots = splitLocalDirList(env.BEAR_LOCAL_ATTACHMENT_ROOTS || '');
  const zoteroBib = (env.BEAR_ZOTERO_BIB || '').trim() || null;
  const rawLocalMax = Number(env.BEAR_LOCAL_LIBRARY_MAX_FILES);

  const rawConfig = {
    retrieval: {
      tier,
      depth,
      contact_email: Boolean(contactEmail),
      local_library: {
        enabled: env.BEAR_LOCAL_LIBRARY_ENABLED !== '0',
        dirs: localDirs,
        attachment_roots: attachmentRoots,
        zotero_bib: zoteroBib,
        ...(Number.isSafeInteger(rawLocalMax) && rawLocalMax >= 1 && rawLocalMax <= 2000 ? { max_files: rawLocalMax } : {}),
      },
      paid: {
        budget_cny: budgetCny,
        max_searches_per_run: Number.isSafeInteger(Number(env.BEAR_MAX_PAID_SEARCHES_PER_RUN)) ? Number(env.BEAR_MAX_PAID_SEARCHES_PER_RUN) : 40,
      },
      bohr: {
        ...(BOHR_MODES.includes(env.BEAR_BOHR_MODE) ? { mode: env.BEAR_BOHR_MODE } : {}),
        ...(BOHR_PREFERENCES.includes(env.BEAR_BOHR_PREFERENCE) ? { preference: env.BEAR_BOHR_PREFERENCE } : {}),
        ...(BOHR_PAYMENT_SOURCES.includes(env.BEAR_BOHR_PAYMENT_SOURCE) ? { payment_source: env.BEAR_BOHR_PAYMENT_SOURCE } : {}),
        ...(BOHR_POLICIES.includes(env.BEAR_BOHR_POLICY) ? { policy: env.BEAR_BOHR_POLICY } : {}),
        ...(env.BEAR_BOHR_BASE_URL ? { base_url: env.BEAR_BOHR_BASE_URL.trim() } : {}),
        ...(BOHR_TRANSPORTS.includes(env.BEAR_BOHR_TRANSPORT) ? { transport: env.BEAR_BOHR_TRANSPORT } : {}),
        ...(env.BEAR_BOHR_BINARY ? { bohr_binary: env.BEAR_BOHR_BINARY.trim() } : {}),
        ...(Number.isSafeInteger(bhMax) && bhMax >= 1 && bhMax <= 50 ? { max_searches_per_run: bhMax } : {}),
        ...(Number.isFinite(bhTimeout) && bhTimeout >= 200 ? { timeout_ms: bhTimeout } : {}),
        ...(Number.isFinite(bhPoll) && bhPoll >= 50 ? { poll_interval_ms: bhPoll } : {}),
      },
    },
    storage: {
      state_dir: env.BEAR_STATE_DIR?.trim() || null,
      workspace_roots: splitLocalDirList(env.BEAR_WORKSPACE_ROOTS || ''),
    },
  };

  const envMap = {
    [DEFAULT_CREDENTIAL_REFS.bohrium]: bohriumKey,
    [DEFAULT_CREDENTIAL_REFS.exa]: exaKey,
    [DEFAULT_CREDENTIAL_REFS.parallel]: parallelKey,
    [DEFAULT_CREDENTIAL_REFS.s2]: s2Key,
    [DEFAULT_CREDENTIAL_REFS.openalex]: openalexKey,
    [DEFAULT_CREDENTIAL_REFS.ncbi]: ncbiKey,
    [DEFAULT_CREDENTIAL_REFS.contact_email]: contactEmail,
  };
  const resolveCredential = async ref => envMap[ref] || undefined;

  return { rawConfig, config: withDefaults(rawConfig), resolveCredential };
}
