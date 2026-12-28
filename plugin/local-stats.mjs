/**
 * @fileoverview 本地零正文脱敏调用质量统计（`--stats`）与环境自检（`--doctor`）。
 *
 * 隐私硬约束：仅持久化聚合计数器（工具名、成功/失败计数、错误或门禁原因码、耗时桶），
 * 严禁写入任何检索词、稿件正文、DOI 或用户文件路径；支持 `BEAR_STATS=0` 关闭。
 */
import { access, readFile } from 'node:fs/promises';
import { constants as fsConstants, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { resolveWorkspaceRoots } from './workspace-input.mjs';
import { createZoteroClient } from './zotero-client.mjs';

const STATS_FILE = 'tool-stats.json';

function classifyReviewRejection(errorMsg = '') {
  const s = String(errorMsg);
  if (!s) return 'unknown_error';
  if (/appears in another read card/i.test(s)) return 'same_paper_unbound_number';
  if (/Excerpt not found verbatim/i.test(s)) return 'unbound_excerpt';
  if (/Supply at least one verbatim bear_read excerpt/i.test(s)) return 'missing_excerpt';
  if (/Keep the original sentences in order/i.test(s)) return 'sentence_order_mismatch';
  if (/Include every original sentence/i.test(s)) return 'missing_original_sentence';
  if (/one to eight sentences/i.test(s)) return 'sentence_count_or_length_limit';
  if (/G1_|untraced number/i.test(s)) return 'gate_G1_untraced_number';
  if (/G2_|subgroup/i.test(s)) return 'gate_G2_subgroup_dropped';
  if (/G3_|polarity/i.test(s)) return 'gate_G3_polarity_flip';
  if (/G4_|causal/i.test(s)) return 'gate_G4_causal_upgrade';
  if (/G5_|unverified or unbound identifier/i.test(s)) return 'gate_G5_identifier_mismatch';
  if (/G6_|competing values/i.test(s)) return 'gate_G6_competing_values';
  if (/inconsistent explicit calculation/i.test(s)) return 'gate_calculation_mismatch';
  if (/outside authorized workspace|Refused/i.test(s)) return 'workspace_boundary_refused';
  if (/re-audit a previous bear_review/i.test(s)) return 'self_review_refused';
  return 'other_rejection';
}

export function createLocalStatsRecorder({ stateRoot, enabled = process.env.BEAR_STATS !== '0' } = {}) {
  const filePath = stateRoot ? join(stateRoot, STATS_FILE) : '';
  let mem = null;
  let dirty = false;
  let flushTimer = null;

  const emptyDoc = () => ({
    schema: 'crosscheck.local-stats.v1',
    updated_at: new Date().toISOString(),
    tools: {},
    review_rejections: {},
  });

  function ensureLoadedSync() {
    if (mem) return mem;
    if (!filePath) { mem = emptyDoc(); return mem; }
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'));
      mem = (raw && typeof raw === 'object' && raw.schema === 'crosscheck.local-stats.v1') ? raw : emptyDoc();
    } catch {
      mem = emptyDoc();
    }
    return mem;
  }

  function flushNow() {
    if (!enabled || !filePath || !mem || !dirty) return;
    const tmp = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    try {
      mkdirSync(stateRoot, { recursive: true });
      writeFileSync(tmp, `${JSON.stringify(mem, null, 2)}\n`, 'utf8');
      renameSync(tmp, filePath);
      dirty = false;
    } catch {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  function record({ tool, args = {}, result = {}, elapsedMs = 0 } = {}) {
    if (!enabled || !tool) return;
    const doc = ensureLoadedSync();
    const modeSuffix = tool === 'review' ? `:${args?.audit_mode === 'batch_citations' ? 'batch' : 'sentence'}` : '';
    const key = `${tool}${modeSuffix}`;
    const bucket = doc.tools[key] ?? { calls: 0, ok: 0, failed: 0, partial: 0, total_ms: 0 };
    bucket.calls += 1;
    if (result?.ok === false) {
      bucket.failed += 1;
      if (tool === 'review') {
        const code = classifyReviewRejection(result?.error);
        doc.review_rejections[code] = (doc.review_rejections[code] ?? 0) + 1;
      }
    } else {
      bucket.ok += 1;
      if (result?.status === 'partial') bucket.partial += 1;
    }
    if (Number.isFinite(elapsedMs) && elapsedMs >= 0) bucket.total_ms += Math.round(elapsedMs);
    doc.tools[key] = bucket;
    doc.updated_at = new Date().toISOString();
    dirty = true;
    flushNow();
  }

  return {
    record,
    flush: () => {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      flushNow();
      return Promise.resolve();
    },
  };
}

export async function readLocalStatsSummary(stateRoot) {
  const filePath = join(stateRoot, STATS_FILE);
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return { schema: 'crosscheck.local-stats.v1', updated_at: null, tools: {}, review_rejections: {} };
  }
}

export async function runDoctorCheck({ config, resolveCredential, stateRoot, version, allowCwdRoot = true, proxyBackend = null } = {}) {
  const nodeVersion = process.versions.node;
  const major = Number(nodeVersion.split('.')[0]) || 0;
  const workspaceRoots = await resolveWorkspaceRoots({
    configuredRoots: config?.storage?.workspace_roots ?? [],
    allowCwdRoot,
  });
  const localDirs = config?.retrieval?.local_library?.dirs ?? [];
  const dirChecks = [];
  for (const d of localDirs) {
    const readable = await access(d, fsConstants.R_OK).then(() => true, () => false);
    dirChecks.push({ configured: Boolean(d), readable });
  }
  const creds = {};
  for (const [k, ref] of [['bohrium', 'BEAR_BOHRIUM_ACCESS_KEY'], ['openalex', 'BEAR_OPENALEX_API_KEYS'], ['ncbi', 'BEAR_NCBI_API_KEY'], ['s2', 'BEAR_S2_API_KEYS'], ['exa', 'BEAR_EXA_API_KEYS'], ['parallel', 'BEAR_PARALLEL_API_KEYS'], ['firecrawl', 'BEAR_FIRECRAWL_API_KEY']]) {
    const val = resolveCredential ? await resolveCredential(ref) : undefined;
    creds[k] = Boolean(val);
  }
  return {
    ok: major >= 20,
    version,
    node: { version: nodeVersion, supported: major >= 20 },
    proxy: {
      http_proxy_set: Boolean(process.env.HTTP_PROXY || process.env.http_proxy),
      https_proxy_set: Boolean(process.env.HTTPS_PROXY || process.env.https_proxy),
      loopback_no_proxy_ok: /\b127\.0\.0\.1\b/.test(String(process.env.NO_PROXY || process.env.no_proxy || '')),
      ...(proxyBackend ? { backend: proxyBackend } : {}),
    },
    retrieval_tier: config?.retrieval?.tier ?? 'keyless',
    credentials_configured: creds,
    workspace: {
      authorized_root_count: workspaceRoots.length,
      file_path_ready: workspaceRoots.length > 0,
    },
    local_library: {
      enabled: config?.retrieval?.local_library?.enabled !== false,
      configured_dirs: dirChecks.length,
      readable_dirs: dirChecks.filter(x => x.readable).length,
      zotero_bib_set: Boolean(config?.retrieval?.local_library?.zotero_bib),
      zotero_api: config?.retrieval?.local_library?.zotero_api === true,
      ...(config?.retrieval?.local_library?.zotero_api === true && stateRoot
        ? { zotero_local_api: await createZoteroClient({ stateRoot }).probe({ port: config?.retrieval?.local_library?.zotero_port }) }
        : {}),
    },
    state_root_configured: Boolean(stateRoot),
  };
}
