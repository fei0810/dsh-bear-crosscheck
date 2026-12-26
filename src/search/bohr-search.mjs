import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

export const DEFAULT_BOHR_BASE_URL = 'https://open.bohrium.com';
export const BOHR_MODES = Object.freeze(['auto', 'ultra_low', 'low', 'mid', 'high']);
export const BOHR_PREFERENCES = Object.freeze(['auto', 'English', 'Chinese', 'default']);
export const BOHR_PAYMENT_SOURCES = Object.freeze(['auto', 'photon', 'balance']);

const SYNTHETIC_DOI_RE = /^10\.0\d{3}\//;
const SYNTHETIC_DOI_URL_RE = /^https?:\/\/(?:dx\.)?doi\.org\/10\.0\d{3}\//i;
const QUOTA_ERROR_RE = /\b402\b|insufficient[_\s-]?(?:balance|funds|photon|quota)|payment[_\s-]?required|余额不足|光子不足|额度不足|欠费/i;
const PENDING_TASK_TTL_MS = 30 * 60_000;

let bohrQuotaCircuitOpen = false;
const pendingTaskMemory = new Map();
const postCountsByScope = new Map();

function reserveNewBohrCall(runScope, maxSearchesPerRun) {
  const used = postCountsByScope.get(runScope) ?? 0;
  if (used >= maxSearchesPerRun) return false;
  postCountsByScope.set(runScope, used + 1);
  return true;
}

export function resetBohrState() {
  bohrQuotaCircuitOpen = false;
  pendingTaskMemory.clear();
  postCountsByScope.clear();
}

export function getBohrCircuitState() {
  return {
    quotaOpen: bohrQuotaCircuitOpen,
    pendingTasks: pendingTaskMemory.size,
  };
}

export function redactBohrSecret(value, apiKey) {
  let out = String(value ?? '');
  if (apiKey) out = out.split(apiKey).join('[REDACTED]');
  return out.replace(/(accessKey|Bearer|BOHR_ACCESS_KEY)[=:\s]+[^\s"',}]+/gi, '$1=[REDACTED]');
}

export function normalizeBohrBaseUrl(rawUrl = DEFAULT_BOHR_BASE_URL) {
  const candidate = String(rawUrl || DEFAULT_BOHR_BASE_URL).trim().replace(/\/+$/, '');
  const parsed = new URL(candidate);
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('Bohrium base URL must not contain credentials'), { code: 'BOHR_INVALID_BASE_URL' });
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw Object.assign(new Error('Bohrium base URL must use HTTPS (HTTP allowed only on 127.0.0.1/localhost)'), { code: 'BOHR_INVALID_BASE_URL' });
  }
  return parsed.href.replace(/\/+$/, '');
}

function isTrustedBohriumHost(baseUrl) {
  try {
    const h = new URL(baseUrl).hostname.toLowerCase();
    return h === 'open.bohrium.com' || h === 'bohrium.dp.tech' || h.endsWith('.bohrium.com') || h.endsWith('.dp.tech') || h === '127.0.0.1' || h === 'localhost';
  } catch {
    return false;
  }
}

function buildCliPath(rawPath = process.env.PATH) {
  const baseParts = String(rawPath ?? '').split(delimiter).filter(Boolean);
  if (process.platform === 'win32') return baseParts.join(delimiter);
  const home = homedir();
  const extras = ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.bohr', 'bin'), join(home, '.local', 'bin'), '/usr/bin', '/bin'];
  const merged = [];
  const seen = new Set();
  for (const p of [...baseParts, ...extras]) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    merged.push(p);
  }
  return merged.join(delimiter);
}

async function resolveExecutablePath(binary, pathEnv) {
  const clean = String(binary || 'bohr').trim();
  if (!clean) return null;
  const exts = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  if (clean.includes('/') || clean.includes('\\') || isAbsolute(clean)) {
    try {
      await access(clean, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
      return clean;
    } catch { return null; }
  }
  for (const dir of String(pathEnv ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const cand = join(dir, ext && !clean.toLowerCase().endsWith(ext.toLowerCase()) ? clean + ext : clean);
      try {
        await access(cand, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
        return cand;
      } catch {}
    }
  }
  return null;
}

function isSafeHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function cleanDoiValue(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .replace(/[.,;)\]]+$/, '');
  if (!cleaned || SYNTHETIC_DOI_RE.test(cleaned) || !/^10\.\d{4,9}\/\S+$/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function parseYearInt(raw) {
  if (Number.isSafeInteger(raw) && raw >= 1700 && raw <= 2100) return raw;
  const match = /\b((?:18|19|20)\d{2})\b/.exec(String(raw ?? ''));
  if (!match) return null;
  const year = Number(match[1]);
  return year >= 1700 && year <= 2100 ? year : null;
}

function parseAuthors(item) {
  if (Array.isArray(item?.authors)) {
    return item.authors.map(a => (typeof a === 'string' ? a : a?.name ?? a?.full_name ?? '')).map(s => s.trim()).filter(Boolean);
  }
  if (Array.isArray(item?.authors_list)) {
    return item.authors_list.map(a => String(a ?? '').trim()).filter(Boolean);
  }
  if (typeof item?.authors === 'string') {
    return item.authors.split(/[|,;]\s*|\s+and\s+/i).map(s => s.trim()).filter(Boolean);
  }
  return [];
}

export function sanitizeBohrItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rawDoi = item.doi ?? item.DOI ?? '';
  const hasSyntheticDoi = typeof rawDoi === 'string'
    && SYNTHETIC_DOI_RE.test(rawDoi.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, ''));
  const doi = cleanDoiValue(rawDoi);

  const pickSafeUrl = (...candidates) => {
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const trimmed = candidate.trim();
      if (!trimmed || SYNTHETIC_DOI_URL_RE.test(trimmed)) continue;
      if (isSafeHttpUrl(trimmed)) return trimmed;
    }
    return '';
  };

  const landingUrl = doi ? `https://doi.org/${doi}` : pickSafeUrl(item.url, item.paperUrl, item.link, item.pdf_url, item.open_access_pdf);
  if (hasSyntheticDoi && !landingUrl) return null;

  const title = String(item.title || item.en_title || item.zh_title || '').replace(/\s+/g, ' ').trim();
  if (!title || (!doi && !landingUrl)) return null;

  const baseAbstract = String(item.abstract || item.en_abstract || item.zh_abstract || item.summary || '')
    .replace(/\s+/g, ' ')
    .trim();
  const rawSnippet = String(item.snippet || item.description || '')
    .replace(/Please cite this article in press as:[\s\S]*?https?:\/\/(?:dx\.)?doi\.org\/\S+\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const hasDistinctSnippet = rawSnippet.length >= 60
    && (!baseAbstract || !baseAbstract.toLowerCase().includes(rawSnippet.slice(0, 48).toLowerCase()));
  const summary = (hasDistinctSnippet
    ? (baseAbstract ? `${baseAbstract} [Excerpt] ${rawSnippet}` : rawSnippet)
    : (baseAbstract || rawSnippet)).slice(0, 6500);
  const rawArxiv = String(item.arxiv_id || item.arxivId || item.arxiv || '').trim();
  const rawScore = [item.score, item.selectScore, item.originScore]
    .map(v => (v === null || v === undefined || v === '' ? NaN : Number(v)))
    .find(Number.isFinite);
  const pdfUrl = pickSafeUrl(item.pdf_url, item.open_access_pdf, item.pdfUrl);
  const fulltextUrls = [];
  if (pdfUrl && /^https:/i.test(pdfUrl)) {
    fulltextUrls.push({ format: 'pdf', url: pdfUrl, source: 'bohr_paid' });
  }
  if (landingUrl && /^https:/i.test(landingUrl) && landingUrl !== pdfUrl) {
    fulltextUrls.push({ format: /\.pdf(?:$|[?#])/i.test(landingUrl) ? 'pdf' : 'landing', url: landingUrl, source: 'bohr_paid' });
  }

  return {
    title,
    authors: parseAuthors(item),
    year: parseYearInt(item.year ?? item.publication_date ?? item.cover_date_start),
    venue: String(item.journal || item.venue || item.publication_name || '').trim() || null,
    identifiers: {
      ...(doi ? { doi } : {}),
      ...(item.pmid ? { pmid: String(item.pmid).replace(/^PMID\s*[:：]?\s*/i, '').trim() } : {}),
      ...(item.pmcid ? { pmcid: String(item.pmcid).trim() } : {}),
      ...(rawArxiv ? { arxiv: rawArxiv } : {}),
    },
    canonical_url: landingUrl,
    fulltext_urls: fulltextUrls,
    summary,
    acquisition_level: summary.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
    sources_matched: ['bohr_paid'],
    citable: Boolean(doi || landingUrl),
    ...(Number.isFinite(rawScore) ? {
      relevance_score: rawScore,
      upstream_relevance_score: rawScore,
    } : {}),
  };
}

function resolvePreference(preference, query) {
  if (preference && preference !== 'auto' && ['English', 'Chinese', 'default'].includes(preference)) {
    return preference;
  }
  return /[\u3400-\u9fff]/.test(String(query ?? '')) ? 'default' : 'English';
}

function resolveMode(mode, depth, evidenceGap = false) {
  if (mode && mode !== 'auto' && BOHR_MODES.includes(mode)) return mode;
  return depth === 'deep' || evidenceGap ? 'mid' : 'low';
}

function boundedNumber(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function taskCacheKey({ query, mode, preference, runScope = 'default', apiKeyHash = '' }) {
  return createHash('sha256')
    .update(JSON.stringify({ query: query.trim().toLowerCase(), mode, preference, runScope, apiKeyHash }))
    .digest('hex');
}

async function readPendingTask(stateRoot, key) {
  const now = Date.now();
  const mem = pendingTaskMemory.get(key);
  if (mem) {
    if (now - mem.createdAt < PENDING_TASK_TTL_MS) return mem;
    pendingTaskMemory.delete(key);
  }
  if (!stateRoot) return null;
  try {
    const file = join(stateRoot, 'bohr-tasks.json');
    const doc = JSON.parse(await readFile(file, 'utf8'));
    const row = doc?.[key];
    if (row && now - Number(row.createdAt) < PENDING_TASK_TTL_MS && row.taskId) {
      pendingTaskMemory.set(key, row);
      return row;
    }
  } catch { /* missing or unreadable task ledger */ }
  return null;
}

async function writePendingTask(stateRoot, key, entry) {
  if (entry) pendingTaskMemory.set(key, entry);
  else pendingTaskMemory.delete(key);
  if (!stateRoot) return;
  const file = join(stateRoot, 'bohr-tasks.json');
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    let doc = {};
    try { doc = JSON.parse(await readFile(file, 'utf8')); } catch { doc = {}; }
    const now = Date.now();
    for (const [k, v] of Object.entries(doc)) {
      if (!v || now - Number(v.createdAt) >= PENDING_TASK_TTL_MS) delete doc[k];
    }
    if (entry) doc[key] = entry;
    else delete doc[key];
    const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, file);
  } catch { /* best-effort persistence */ }
}

function parseEnvelope(rawText, apiKey) {
  let payload;
  try {
    payload = JSON.parse(redactBohrSecret(rawText, apiKey));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const ok = payload.ok === true || payload.code === 0;
  const error = payload.error ?? (ok ? null : {
    code: payload.code ? String(payload.code) : undefined,
    message: payload.message ?? payload.msg ?? '',
  });
  return { ok, data: payload.data ?? null, error, raw: payload };
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function httpJson(url, { method = 'GET', headers = {}, body, signal, timeoutMs, request = fetch, apiKey = '' }) {
  const combined = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const res = await request(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: combined,
  });
  const text = await res.text();
  return { httpStatus: res.status, text, envelope: parseEnvelope(text, apiKey) };
}

export async function fetchBohrQuota({ apiKey = '', baseUrl = DEFAULT_BOHR_BASE_URL, request = fetch, signal, timeoutMs = 8000 } = {}) {
  const key = String(apiKey ?? '').trim();
  if (!key) return { ok: false, status: 'bohr_missing_api_key', data: null };
  const root = normalizeBohrBaseUrl(baseUrl);
  try {
    const { httpStatus, envelope } = await httpJson(`${root}/openapi/v4/paper_search/quota`, {
      method: 'GET',
      headers: {
        accessKey: key,
        'x-request-id': randomUUID(),
        'user-agent': 'bear-crosscheck/3.10.0',
      },
      request,
      signal,
      timeoutMs,
      apiKey: key,
    });
    if (httpStatus === 401 || httpStatus === 403) return { ok: false, status: 'auth_failed', http_status: httpStatus, data: null };
    if (httpStatus >= 400 || !envelope?.ok) return { ok: false, status: 'quota_probe_failed', http_status: httpStatus, data: envelope?.data ?? null };
    return { ok: true, status: 'completed', data: envelope.data };
  } catch (error) {
    return {
      ok: false,
      status: error?.name === 'AbortError' || error?.name === 'TimeoutError' ? 'bohr_timeout' : 'bohr_network_error',
      reason: redactBohrSecret(error?.message ?? error, key),
      data: null,
    };
  }
}

async function runCliTransport({
  query, apiKey, mode, preference, limit, paperLimit, score, paymentSource,
  resolvedBinary, cliPath, pollIntervalMs, pollTimeoutMs, signal,
}) {
  const args = [
    'agents', 'scimaster', 'search-paper', 'submit', query,
    '--mode', mode,
    '--preference', preference,
    '--limit', String(limit),
    '--interval', `${Math.max(100, Math.trunc(pollIntervalMs))}ms`,
    '--timeout', `${Math.max(1000, Math.trunc(pollTimeoutMs))}ms`,
    '--wait', '--yes', '-o', 'json',
  ];
  if (mode === 'mid' || mode === 'high') {
    args.push('--paper-limit', String(paperLimit), '--score', String(score));
  }
  if (paymentSource === 'photon' || paymentSource === 'balance') {
    args.push('--payment-source', paymentSource);
  }

  let sandboxRoot;
  try {
    sandboxRoot = await mkdtemp(join(tmpdir(), 'bear-bohr-cli-'));
    const home = join(sandboxRoot, 'home');
    const cfg = join(sandboxRoot, 'config');
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(cfg, { recursive: true, mode: 0o700 });
    const env = {
      PATH: cliPath,
      HOME: home,
      BOHR_CONFIG_DIR: cfg,
      XDG_CONFIG_HOME: cfg,
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      BOHR_ACCESS_KEY: apiKey,
    };
    for (const keepKey of ['SystemRoot', 'PATHEXT', 'TEMP', 'TMP', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'no_proxy', 'https_proxy', 'http_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']) {
      if (process.env[keepKey] !== undefined) env[keepKey] = process.env[keepKey];
    }
    const proc = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(resolvedBinary, args, { env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      const stdout = [];
      const stderr = [];
      let total = 0;
      const cap = 4 * 1024 * 1024;
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        rejectPromise(Object.assign(new Error('Bohrium CLI wait timed out'), { code: 'BOHR_TIMEOUT' }));
      }, pollTimeoutMs + 2000);
      const onAbort = () => {
        clearTimeout(timer);
        try { child.kill('SIGTERM'); } catch {}
        rejectPromise(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', c => { if (total < cap) { stdout.push(c); total += c.length; } });
      child.stderr.on('data', c => { if (total < cap) { stderr.push(c); total += c.length; } });
      child.on('error', err => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); rejectPromise(err); });
      child.on('close', exitCode => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolvePromise({
          exitCode,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        });
      });
    });

    const envelope = parseEnvelope(proc.stdout, apiKey);
    if (!envelope || proc.exitCode !== 0 || !envelope.ok) {
      const msg = redactBohrSecret(`${envelope?.error?.message ?? ''} ${proc.stderr}`.trim(), apiKey);
      if (QUOTA_ERROR_RE.test(`${envelope?.error?.code ?? ''} ${msg}`)) {
        bohrQuotaCircuitOpen = true;
        return { ok: false, status: 'quota_exhausted', reason_code: 'bohr_quota_exhausted', items: [], error: msg };
      }
      return { ok: false, status: 'bohr_cli_failed', reason_code: envelope?.error?.code ?? 'bohr_cli_failed', items: [], error: msg };
    }
    return { ok: true, status: 'completed', items: Array.isArray(envelope.data?.items) ? envelope.data.items : [], taskId: envelope.data?.task_id ?? null };
  } finally {
    if (sandboxRoot) await rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export async function searchBohr(query, options = {}) {
  const cleanQuery = String(query ?? '').trim();
  const apiKey = String(options.apiKey ?? '').trim();
  const baseUrl = normalizeBohrBaseUrl(options.baseUrl ?? DEFAULT_BOHR_BASE_URL);
  const endpoint = `${baseUrl}/openapi/v4/paper_search`;
  if (!cleanQuery) return { provider: 'bohr_paid', status: 'invalid_query', url: endpoint, hits: [] };
  if (!apiKey) return { provider: 'bohr_paid', status: 'bohr_missing_api_key', url: endpoint, hits: [] };
  if (options.trustedHostOnly && options.transport !== 'cli' && !isTrustedBohriumHost(baseUrl)) {
    return {
      provider: 'bohr_paid',
      status: 'untrusted_host',
      reason_code: 'bohr_untrusted_base_url',
      error_detail: 'Refusing to send host-inherited Bohrium credential to non-Bohrium custom base_url',
      url: endpoint,
      hits: [],
    };
  }
  if (bohrQuotaCircuitOpen) {
    return { provider: 'bohr_paid', status: 'quota_exhausted', reason_code: 'bohr_quota_exhausted', url: endpoint, hits: [] };
  }

  const mode = resolveMode(options.mode, options.depth, Boolean(options.evidenceGap));
  const preference = resolvePreference(options.preference, cleanQuery);
  const paymentSource = BOHR_PAYMENT_SOURCES.includes(options.paymentSource) ? options.paymentSource : 'auto';
  const limit = Math.trunc(boundedNumber(options.limit, 12, 1, 50));
  const defaultPaperLimit = Math.min(50, Math.max(20, limit * 2));
  const paperLimit = Math.trunc(boundedNumber(options.paperLimit, defaultPaperLimit, 1, 50));
  const score = boundedNumber(options.score, 70, 0, 100);

  const pollIntervalMs = Math.trunc(boundedNumber(options.pollIntervalMs, 2500, 50, 10000));
  const pollTimeoutMs = Math.trunc(boundedNumber(options.pollTimeoutMs, 180000, 200, 300000));
  const maxSearchesPerRun = Math.trunc(boundedNumber(options.maxSearchesPerRun, 6, 1, 50));
  const runScope = String(options.runScope ?? 'default');
  const request = options.request ?? fetch;
  const stateRoot = options.stateRoot ?? null;

  if (options.transport === 'cli') {
    const cliPath = buildCliPath(process.env.PATH);
    const binaryName = String(options.bohrBinary || 'bohr').trim();
    const resolvedBinary = await resolveExecutablePath(binaryName, cliPath);
    if (!resolvedBinary) {
      return {
        provider: 'bohr_paid',
        status: 'bohr_cli_missing',
        reason_code: 'bohr_binary_not_found',
        error_detail: `未在 PATH 中找到 "${binaryName}" 可执行文件，请改用 transport="http" 或安装 bohr-cli`,
        url: endpoint,
        hits: [],
      };
    }
    if (!reserveNewBohrCall(runScope, maxSearchesPerRun)) {
      return {
        provider: 'bohr_paid',
        status: 'bohr_call_limit_reached',
        reason_code: 'bohr_call_limit_reached',
        url: endpoint,
        hits: [],
      };
    }
    try {
      const cliRes = await runCliTransport({
        query: cleanQuery, apiKey, mode, preference, limit, paperLimit, score, paymentSource,
        resolvedBinary, cliPath, pollIntervalMs, pollTimeoutMs, signal: options.signal,
      });
      if (!cliRes.ok) {
        return {
          provider: 'bohr_paid',
          status: cliRes.status,
          reason_code: cliRes.reason_code,
          ...(cliRes.error ? { error_detail: cliRes.error.slice(0, 300) } : {}),
          url: endpoint,
          hits: [],
        };
      }
      const hits = cliRes.items.map(sanitizeBohrItem).filter(Boolean).slice(0, limit);
      return { provider: 'bohr_paid', status: hits.length ? 'completed' : 'empty', url: endpoint, task_id: cliRes.taskId, hits };
    } catch (error) {
      const msg = redactBohrSecret(error?.message || error?.code || 'cli_error', apiKey);
      return {
        provider: 'bohr_paid',
        status: error?.name === 'AbortError' ? 'aborted' : 'bohr_cli_error',
        reason_code: redactBohrSecret(error?.code || 'cli_error', apiKey).slice(0, 120),
        error_detail: msg.slice(0, 300),
        url: endpoint,
        hits: [],
      };
    }
  }

  const apiKeyHash = createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
  const key = taskCacheKey({ query: cleanQuery, mode, preference, runScope, apiKeyHash });
  const headers = {
    accessKey: apiKey,
    'content-type': 'application/json; charset=utf-8',
    'user-agent': 'bear-crosscheck/3.10.0',
    ...(paymentSource === 'photon' || paymentSource === 'balance' ? { 'X-Bohrium-Payment-Source': paymentSource } : {}),
  };

  let pending = await readPendingTask(stateRoot, key);
  let taskId = pending?.taskId ?? null;
  let resumed = Boolean(taskId);
  let items = null;
  const deadline = Date.now() + pollTimeoutMs;

  try {
    if (!taskId) {
      if (!reserveNewBohrCall(runScope, maxSearchesPerRun)) {
        return {
          provider: 'bohr_paid',
          status: 'bohr_call_limit_reached',
          reason_code: 'bohr_call_limit_reached',
          url: endpoint,
          hits: [],
        };
      }
      const submitBody = {
        query: cleanQuery,
        preference,
        mode,
        ...((mode === 'mid' || mode === 'high') ? { paper_limit: paperLimit, score } : {}),
      };
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return { provider: 'bohr_paid', status: 'bohr_timeout', reason_code: 'bohr_poll_timeout', url: endpoint, hits: [] };
      }
      const subRes = await httpJson(endpoint, {
        method: 'POST',
        headers: { ...headers, 'x-request-id': randomUUID() },
        body: submitBody,
        request,
        signal: options.signal,
        timeoutMs: Math.max(1, Math.min(15000, remainingMs)),
        apiKey,
      });

      if (subRes.httpStatus === 401 || subRes.httpStatus === 403) {
        return { provider: 'bohr_paid', status: 'auth_failed', reason_code: 'bohr_auth_failed', http_status: subRes.httpStatus, url: endpoint, hits: [] };
      }
      const errBlob = `${subRes.envelope?.error?.code ?? ''} ${subRes.envelope?.error?.message ?? ''} ${redactBohrSecret(subRes.text, apiKey)}`;
      if (subRes.httpStatus === 402 || QUOTA_ERROR_RE.test(errBlob)) {
        bohrQuotaCircuitOpen = true;
        return { provider: 'bohr_paid', status: 'quota_exhausted', reason_code: 'bohr_quota_exhausted', http_status: subRes.httpStatus, url: endpoint, hits: [] };
      }
      if (subRes.httpStatus >= 400 || !subRes.envelope?.ok) {
        return { provider: 'bohr_paid', status: 'bohr_submit_failed', reason_code: subRes.envelope?.error?.code || `http_${subRes.httpStatus}`, http_status: subRes.httpStatus, url: endpoint, hits: [] };
      }

      const data = subRes.envelope.data ?? {};
      if (data.status === 'done' && Array.isArray(data.items)) {
        items = data.items;
        taskId = data.task_id ?? null;
      } else {
        taskId = data.task_id ? String(data.task_id) : null;
        if (!taskId) {
          return { provider: 'bohr_paid', status: 'invalid_provider_response', reason_code: 'missing_task_id', url: endpoint, hits: [] };
        }
        await writePendingTask(stateRoot, key, { taskId, createdAt: Date.now() });
      }
    }

    while (items === null) {
      if (options.signal?.aborted) {
        return { provider: 'bohr_paid', status: 'aborted', reason_code: 'aborted', task_id: taskId, url: endpoint, hits: [] };
      }
      if (Date.now() >= deadline) {
        return { provider: 'bohr_paid', status: 'bohr_timeout', reason_code: 'bohr_poll_timeout', task_id: taskId, resumed, url: endpoint, hits: [] };
      }
      const remBeforePoll = deadline - Date.now();
      if (remBeforePoll <= 10) {
        return { provider: 'bohr_paid', status: 'bohr_timeout', reason_code: 'bohr_poll_timeout', task_id: taskId, resumed, url: endpoint, hits: [] };
      }
      const statusUrl = `${endpoint}/${encodeURIComponent(taskId)}`;
      const pollRes = await httpJson(statusUrl, {
        method: 'GET',
        headers: {
          accessKey: apiKey,
          'x-request-id': randomUUID(),
          'user-agent': 'bear-crosscheck/3.10.0',
        },
        request,
        signal: options.signal,
        timeoutMs: Math.max(1, Math.min(10000, remBeforePoll)),
        apiKey,
      });

      if (pollRes.httpStatus === 401 || pollRes.httpStatus === 403) {
        return { provider: 'bohr_paid', status: 'auth_failed', reason_code: 'bohr_auth_failed', http_status: pollRes.httpStatus, task_id: taskId, url: endpoint, hits: [] };
      }
      const errBlob = `${pollRes.envelope?.error?.code ?? ''} ${pollRes.envelope?.error?.message ?? ''}`;
      if (pollRes.httpStatus === 402 || QUOTA_ERROR_RE.test(errBlob)) {
        bohrQuotaCircuitOpen = true;
        return { provider: 'bohr_paid', status: 'quota_exhausted', reason_code: 'bohr_quota_exhausted', http_status: pollRes.httpStatus, task_id: taskId, url: endpoint, hits: [] };
      }
      if (pollRes.httpStatus >= 400 || !pollRes.envelope?.ok) {
        return { provider: 'bohr_paid', status: 'bohr_poll_failed', reason_code: pollRes.envelope?.error?.code || `http_${pollRes.httpStatus}`, http_status: pollRes.httpStatus, task_id: taskId, url: endpoint, hits: [] };
      }

      const data = pollRes.envelope.data ?? {};
      const state = String(data.status ?? '').toLowerCase();
      if (state === 'done') {
        await writePendingTask(stateRoot, key, null);
        items = Array.isArray(data.items) ? data.items : [];
        break;
      }
      if (state === 'failed') {
        await writePendingTask(stateRoot, key, null);
        return { provider: 'bohr_paid', status: 'bohr_task_failed', reason_code: 'bohr_task_failed', task_id: taskId, url: endpoint, hits: [] };
      }
      if (Date.now() >= deadline) {
        return { provider: 'bohr_paid', status: 'bohr_timeout', reason_code: 'bohr_poll_timeout', task_id: taskId, resumed, url: endpoint, hits: [] };
      }
      const remaining = deadline - Date.now();
      if (remaining <= Math.min(25, pollIntervalMs)) {
        return { provider: 'bohr_paid', status: 'bohr_timeout', reason_code: 'bohr_poll_timeout', task_id: taskId, resumed, url: endpoint, hits: [] };
      }
      await abortableSleep(Math.min(pollIntervalMs, remaining), options.signal);
    }

    const hits = items.map(sanitizeBohrItem).filter(Boolean).slice(0, limit);
    return {
      provider: 'bohr_paid',
      status: hits.length ? 'completed' : 'empty',
      url: endpoint,
      task_id: taskId,
      resumed,
      hits,
    };
  } catch (error) {
    const isAbort = error?.name === 'AbortError' || error?.name === 'TimeoutError';
    const abortReason = options.signal?.aborted
      ? 'caller_aborted'
      : (taskId ? 'bohr_poll_request_timeout' : 'bohr_submit_timeout');
    return {
      provider: 'bohr_paid',
      status: options.signal?.aborted ? 'aborted' : (isAbort ? 'bohr_timeout' : 'bohr_network_error'),
      reason_code: isAbort
        ? abortReason
        : redactBohrSecret(error?.code || error?.message || 'bohr_error', apiKey).slice(0, 120),
      task_id: taskId,
      resumed,
      url: endpoint,
      hits: [],
    };
  }
}
