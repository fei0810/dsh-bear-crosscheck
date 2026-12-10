import { literatureDoi, markPooledKeyCooldown, readPublicBytes, resetApiKeyPoolState, selectPooledApiKey, withOutboundHttpPermit } from './public-literature.mjs';
import { currentPaidRuntime, paidSearchDenial, reservePaidSearch, settlePaidSearch } from './paid-budget.mjs';

const PARALLEL_MCP_ENDPOINT = 'https://mcp.parallel.ai/mcp';
const PARALLEL_API_ORIGIN = 'https://api.parallel.ai';
const PARALLEL_SEARCH_ENDPOINT = `${PARALLEL_API_ORIGIN}/v1/search`;
const PARALLEL_EXTRACT_ENDPOINT = `${PARALLEL_API_ORIGIN}/v1beta/extract`;
const PARALLEL_BETA_HEADER = 'search-extract-2025-10-10';
const FIRECRAWL_API_ORIGIN = 'https://api.firecrawl.dev';
const FIRECRAWL_SCRAPE_ENDPOINT = `${FIRECRAWL_API_ORIGIN}/v2/scrape`;
const FIRECRAWL_MAX_CONCURRENT = 2;
const USER_AGENT = 'bear-harness/1.0';

const SCHOLARLY_MARKET_NEWS_DOMAINS = [
  'news.smm.cn',
  'smm.cn',
  'mysteel.com',
  '100ppi.com',
  'sci99.com',
  'eastmoney.com',
  'sina.com.cn',
  'sohu.com',
  '163.com',
  'qq.com',
];

function isMarketNewsAggregatorDomain(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return false;
  try {
    const host = new URL(urlStr).hostname.toLowerCase().replace(/\.$/, '');
    return SCHOLARLY_MARKET_NEWS_DOMAINS.some(d => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export function resolveParallelApiKey(apiKey = undefined) {
  if (apiKey !== undefined) return typeof apiKey === 'string' ? apiKey.trim() : '';
  return (process.env.PARALLEL_API_KEYS?.trim() || process.env.PARALLEL_API_KEY?.trim() || '');
}

export function resolveFirecrawlApiKey(apiKey = undefined) {
  if (apiKey !== undefined) return typeof apiKey === 'string' ? apiKey.trim() : '';
  return (process.env.FIRECRAWL_API_KEYS?.trim() || process.env.FIRECRAWL_API_KEY?.trim() || '');
}

export const NOISE_UGC_DOMAINS = [
  'wikipedia.org',
  'wikimedia.org',
  'wikidata.org',
  'zhihu.com',
  'csdn.net',
  'baidu.com',
  'medium.com',
  'reddit.com',
  'quora.com',
  'researchgate.net',
  'academia.edu',
  'scribd.com',
  'coursehero.com',
  'studocu.com',
  'brainly.com',
  'chegg.com',
  'cnblogs.com',
  'jianshu.com',
  'bilibili.com',
  'youtube.com',
  'facebook.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'linkedin.com',
  'pinterest.com',
];

export const ACADEMIC_DOMAIN_PROFILES = {
  biomed: [
    'pubmed.ncbi.nlm.nih.gov',
    'pmc.ncbi.nlm.nih.gov',
    'nature.com',
    'thelancet.com',
    'nejm.org',
    'cell.com',
    'science.org',
    'europepmc.org',
    'biorxiv.org',
    'medrxiv.org',
  ],
  materials_chem: [
    'pubs.acs.org',
    'onlinelibrary.wiley.com',
    'pubs.rsc.org',
    'sciencedirect.com',
    'nature.com',
    'link.springer.com',
    'science.org',
    'chemrxiv.org',
    'hal.science',
  ],
  chemical: [
    'pubs.acs.org',
    'pubs.rsc.org',
    'onlinelibrary.wiley.com',
    'sciencedirect.com',
    'pubmed.ncbi.nlm.nih.gov',
    'chemrxiv.org',
  ],
  cs_physics: [
    'arxiv.org',
    'ieeexplore.ieee.org',
    'dl.acm.org',
    'aps.org',
    'pubs.aip.org',
    'iopscience.iop.org',
    'link.springer.com',
    'nature.com',
  ],
  econ_policy: [
    'nber.org',
    'worldbank.org',
    'oecd.org',
    'ssrn.com',
    'sciencedirect.com',
    'onlinelibrary.wiley.com',
    'cso.ie',
  ],
  clinical_trial: [
    'clinicaltrials.gov',
    'fda.gov',
    'nejm.org',
    'thelancet.com',
    'pubmed.ncbi.nlm.nih.gov',
    'pmc.ncbi.nlm.nih.gov',
  ],
  patents_standards: [
    'rfc-editor.org',
    'datatracker.ietf.org',
    'nist.gov',
    'bipm.org',
    'w3.org',
    'fidoalliance.org',
    'patents.google.com',
    'ieeexplore.ieee.org',
  ],
  default: [
    'pubmed.ncbi.nlm.nih.gov',
    'arxiv.org',
    'nature.com',
    'science.org',
    'pubs.acs.org',
    'onlinelibrary.wiley.com',
    'sciencedirect.com',
    'link.springer.com',
    'ieeexplore.ieee.org',
    'dl.acm.org',
    'cell.com',
    'thelancet.com',
    'nejm.org',
    'pubs.rsc.org',
    'aps.org',
    'pubs.aip.org',
    'iopscience.iop.org',
    'pmc.ncbi.nlm.nih.gov',
    'europepmc.org',
    'biorxiv.org',
    'medrxiv.org',
    'chemrxiv.org',
    'nber.org',
    'ssrn.com',
    'hal.science',
    'zenodo.org',
  ],
};

export function academicDomainsForMode(mode = 'auto') {
  return ACADEMIC_DOMAIN_PROFILES[mode] ?? ACADEMIC_DOMAIN_PROFILES.default;
}

export function isNoiseOrBlockedDomain(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return false;
  try {
    const host = new URL(urlStr).hostname.toLowerCase().replace(/\.$/, '');
    return NOISE_UGC_DOMAINS.some(blocked => host === blocked || host.endsWith(`.${blocked}`));
  } catch {
    return /(?:wikipedia|wikimedia|wikidata|zhihu|csdn|medium|reddit|quora|researchgate)\./i.test(urlStr);
  }
}

function scrubParallelPayload(value, extraSecrets = []) {
  let raw = JSON.stringify(value);
  if (!raw) return value;
  let changed = false;
  if (/[?&](?:email|mailto|api_key|apikey|access_key|token)=/i.test(raw)) {
    raw = raw.replace(/([?&](?:email|mailto|api_key|apikey|access_key|token)=)[^"&#\s]+/gi, '$1[redacted]');
    changed = true;
  }
  for (const rawSecret of extraSecrets) {
    for (const part of String(rawSecret ?? '').split(',').map(s => s.trim()).filter(s => s.length >= 6)) {
      if (raw.includes(part)) {
        raw = raw.split(part).join('[redacted]');
        changed = true;
      }
    }
  }
  return changed ? JSON.parse(raw) : value;
}

const DOI_RE = /\b(10\.\d{4,9}\/[a-z0-9._;()/:+-]+)/gi;
const PUBLISHER_PATH_DOI_RE = /\/(?:doi|article|chapter|content\/pdf)\/(?:(?:abs|full|pdf|epdf|pdfdirect|book|html)\/)?(10\.\d{4,9}\/[^\s?#"<>]+)/i;
const NATURE_ARTICLE_RE = /(?:^|\.)nature\.com\/articles\/(s\d{5}-\d{3}-\d{4,5}-[\da-z0-9])\b/i;
const RSC_ARTICLE_RE = /pubs\.rsc\.org\/en\/content\/article(?:landing|html|pdf)\/\d{4}\/[a-z0-9]{2}\/([a-z]\d[a-z]{2}\d{5}[a-z])\b/i;
const PMID_URL_RE = /(?:pubmed\.ncbi\.nlm\.nih\.gov|europepmc\.org\/article\/MED)\/([1-9]\d{0,8})\b/i;
const PMID_TEXT_RE = /\bPMID\s*:\s*([1-9]\d{0,8})\b/i;
const PMCID_RE = /\b(PMC[1-9]\d{0,9})\b/i;
const ARXIV_URL_RE = /(?:arxiv\.org\/(?:abs|pdf|html)\/|ar5iv(?:\.labs\.arxiv)?\.org\/html\/)(\d{4}\.\d{4,5}|[a-z][a-z.-]+\/\d{7})(?:v\d+)?/i;
const ARXIV_TEXT_RE = /\barXiv\s*:\s*(\d{4}\.\d{4,5}|[a-z][a-z.-]+\/\d{7})(?:v\d+)?\b/i;
const NCT_RE = /\b(NCT\d{8})\b/i;

function isPrivateOrReservedIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some(n => n < 0 || n > 255)) return true;
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

export function isSafePublicUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa') ||
    host === 'metadata.google.internal' ||
    !host.includes('.')
  ) {
    if (!host.startsWith('[')) return false;
  }
  // Reject integer/hex/octal encoded IPv4 tricks
  if (/^(?:0x[\da-f]+|\d+)$/i.test(host)) return false;
  if (/^\d+(?:\.\d+){1,3}$/.test(host)) {
    if (host.split('.').some(seg => seg.length > 1 && seg.startsWith('0'))) return false;
    if (isPrivateOrReservedIpv4(host)) return false;
  }
  // Reject IPv6 loopback, link-local, unique-local, unspecified, or IPv4-mapped
  if (host.startsWith('[') && host.endsWith(']')) {
    const ipv6 = host.slice(1, -1).toLowerCase();
    if (
      ipv6 === '::1' ||
      ipv6 === '::' ||
      ipv6.startsWith('fe8') ||
      ipv6.startsWith('fe9') ||
      ipv6.startsWith('fea') ||
      ipv6.startsWith('feb') ||
      ipv6.startsWith('fc') ||
      ipv6.startsWith('fd') ||
      ipv6.startsWith('ff') ||
      ipv6.includes('::ffff:')
    ) {
      return false;
    }
  }
  return true;
}

function cleanDoiCandidate(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  try {
    if (/%2f/i.test(s)) s = decodeURIComponent(s);
  } catch {}
  s = s
    .replace(/\/(?:full|abs|meta|html|epdf|pdf|figures|suppl)$/i, '')
    .replace(/\.pdf$/i, '')
    .replace(/[.,;:\]}>]+$/, '');
  while (s.endsWith(')') && (s.match(/\)/g)?.length ?? 0) > (s.match(/\(/g)?.length ?? 0)) {
    s = s.slice(0, -1).replace(/[.,;:\]}>]+$/, '');
  }
  return literatureDoi(s);
}

export function extractEmbeddedIdentifiers(url, text = '') {
  let decodedUrl = String(url ?? '');
  try {
    if (/%2f/i.test(decodedUrl)) decodedUrl = decodeURIComponent(decodedUrl);
  } catch {}
  const combined = `${decodedUrl}\n${text ?? ''}`;
  let doi = null;

  const pubPathMatch = PUBLISHER_PATH_DOI_RE.exec(decodedUrl);
  if (pubPathMatch) {
    doi = cleanDoiCandidate(pubPathMatch[1]);
  }
  if (!doi) {
    const natureMatch = NATURE_ARTICLE_RE.exec(decodedUrl);
    if (natureMatch) doi = cleanDoiCandidate(`10.1038/${natureMatch[1]}`);
  }
  if (!doi) {
    const rscMatch = RSC_ARTICLE_RE.exec(decodedUrl);
    if (rscMatch) doi = cleanDoiCandidate(`10.1039/${rscMatch[1]}`);
  }
  if (!doi) {
    for (const m of combined.matchAll(DOI_RE)) {
      const candidate = cleanDoiCandidate(m[1]);
      if (candidate) { doi = candidate; break; }
    }
  }
  const pmid = PMID_URL_RE.exec(decodedUrl)?.[1] ?? PMID_TEXT_RE.exec(text ?? '')?.[1] ?? null;
  const pmcidMatch = PMCID_RE.exec(combined);
  const pmcid = pmcidMatch ? pmcidMatch[1].toUpperCase() : null;
  const arxivMatch = ARXIV_URL_RE.exec(decodedUrl) ?? ARXIV_TEXT_RE.exec(text ?? '');
  const arxiv = arxivMatch ? arxivMatch[1].toLowerCase() : null;
  const nctMatch = NCT_RE.exec(combined);
  const nct = nctMatch ? nctMatch[1].toUpperCase() : null;
  return { doi, pmid, pmcid, arxiv, nct };
}

export function parseParallelMcpMessages(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      // Fall through to line-by-line SSE parsing if mixed stream
    }
  }
  const out = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // Ignore malformed SSE comment/partial line
    }
  }
  return out;
}

export function buildParallelSearchQueries(query, { searchQueries = [], domains = [] } = {}) {
  const sanitizeKeywordPhrase = raw => {
    const cleaned = String(raw ?? '')
      .replace(/https?:\/\/([^\s/]+)(?:\/\S*)?/gi, '$1')
      .replace(/\bsite:([a-z0-9.-]+)(?:\/\S*)?/gi, 'site:$1')
      .replace(/["“”'‘’`]+/g, ' ')
      .replace(/[^\p{L}\p{N}\s.:_-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return '';
    const tokens = cleaned.split(' ').filter(Boolean);
    return tokens.slice(0, 6).join(' ').slice(0, 140);
  };

  const out = [];
  const pushUnique = phrase => {
    const p = sanitizeKeywordPhrase(phrase);
    if (p && !out.includes(p)) out.push(p);
  };

  for (const q of searchQueries) pushUnique(q);

  const baseTokens = String(query ?? '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/["“”'‘’`]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s._-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

  if (baseTokens.length > 0) {
    pushUnique(baseTokens.slice(0, 6).join(' '));
    if (baseTokens.length > 6) {
      pushUnique(baseTokens.slice(0, 3).concat(baseTokens.slice(6, 9)).join(' '));
    }
  }

  const validDomains = (Array.isArray(domains) ? domains : [])
    .filter(d => typeof d === 'string' && /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(d.trim()))
    .slice(0, 3);
  for (const d of validDomains) {
    const core = baseTokens.slice(0, 5).join(' ');
    if (core) pushUnique(`site:${d.trim().toLowerCase()} ${core}`);
  }

  return out.length ? out.slice(0, 4) : ['scientific research study'];
}

const mcpCircuit = {
  quotaOpen: false,
  quotaReason: null,
  cooldownUntil: 0,
  consecutive429: 0,
  consecutive5xx: 0,
};

const paidCircuit = {
  quotaOpen: false,
  quotaReason: null,
  cooldownUntil: 0,
  consecutive402: 0,
  consecutive429: 0,
  consecutive5xx: 0,
};

const PARALLEL_PAID_MAX_CONCURRENT = 3;
let parallelPaidActive = 0;
let parallelPaidMaxObservedInFlight = 0;
const parallelPaidWaiters = [];

function sleepAbortable(ms, signal) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolveWait => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveWait();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveWait();
    }, waitMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function withParallelPaidPermit(fn, signal) {
  if (signal?.aborted) throw new Error('parallel_paid_aborted');
  if (parallelPaidActive >= PARALLEL_PAID_MAX_CONCURRENT) {
    await new Promise((resolveWait, rejectWait) => {
      const entry = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolveWait();
        },
      };
      const onAbort = () => {
        const idx = parallelPaidWaiters.indexOf(entry);
        if (idx >= 0) parallelPaidWaiters.splice(idx, 1);
        rejectWait(new Error('parallel_paid_aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      parallelPaidWaiters.push(entry);
    });
  }
  parallelPaidActive += 1;
  if (parallelPaidActive > parallelPaidMaxObservedInFlight) {
    parallelPaidMaxObservedInFlight = parallelPaidActive;
  }
  try {
    if (parallelPaidActive > 1 && process.env.BEAR_PARALLEL_STAGGER_MS !== '0') {
      const staggerMs = 60 + Math.floor(Math.random() * 120);
      await sleepAbortable(staggerMs, signal);
    }
    return await fn();
  } finally {
    parallelPaidActive = Math.max(0, parallelPaidActive - 1);
    const next = parallelPaidWaiters.shift();
    if (next) next.resolve();
  }
}

const parallelDisabledKeys = new Set();
const parallelCooldownUntil = new Map();
let parallelPaidSearchCalls = 0;
export const PARALLEL_MAX_PAID_SEARCHES_PER_TASK = 20;
let firecrawlTaskCreditsUsed = 0;
export const FIRECRAWL_MAX_CREDITS_PER_TASK = 5;

function resolvedParallelTaskCap() {
  const n = Number(process.env.BEAR_PARALLEL_MAX_SEARCHES);
  const runtimeCap = currentPaidRuntime()?.maxSearchesPerRun;
  const legacyDefault = Number.isSafeInteger(runtimeCap) && runtimeCap > PARALLEL_MAX_PAID_SEARCHES_PER_TASK ? runtimeCap : PARALLEL_MAX_PAID_SEARCHES_PER_TASK;
  return Number.isSafeInteger(n) && n > 0 ? n : legacyDefault;
}

function resolvedFirecrawlTaskCap() {
  const n = Number(process.env.BEAR_FIRECRAWL_MAX_URLS);
  return Number.isSafeInteger(n) && n > 0 ? n : FIRECRAWL_MAX_CREDITS_PER_TASK;
}

function isPdfLikeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  if (/\.pdf(?:$|[?#])/i.test(rawUrl)) return true;
  try {
    const p = new URL(rawUrl).pathname;
    return /\/pdf(?:\/|$|\.)/i.test(p);
  } catch {
    return false;
  }
}

function selectPriorityParallelKey(rawPool, now = Date.now()) {
  const keys = String(rawPool ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (!keys.length) return { key: null, poolSize: 0, allDisabled: false, minWaitMs: 0 };
  let hasEnabled = false;
  let minWaitMs = Infinity;
  for (let i = 0; i < keys.length; i += 1) {
    const candidate = keys[i];
    if (parallelDisabledKeys.has(candidate)) continue;
    hasEnabled = true;
    const until = parallelCooldownUntil.get(candidate) ?? 0;
    if (until <= now) {
      return { key: candidate, index: i, poolSize: keys.length, allDisabled: false, minWaitMs: 0 };
    }
    minWaitMs = Math.min(minWaitMs, Math.max(0, until - now));
  }
  if (!hasEnabled) return { key: null, poolSize: keys.length, allDisabled: true, minWaitMs: 0 };
  return { key: null, poolSize: keys.length, allDisabled: false, minWaitMs: Number.isFinite(minWaitMs) ? minWaitMs : 0 };
}

const firecrawlCircuit = {
  quotaOpen: false,
  quotaReason: null,
  cooldownUntil: 0,
  consecutive429: 0,
  consecutive5xx: 0,
  inFlight: 0,
  maxObservedInFlight: 0,
  completed: 0,
  rescued: 0,
  skipped: 0,
  failed: 0,
};

let firecrawlActive = 0;
const firecrawlWaiters = [];

async function withFirecrawlPermit(fn, signal) {
  if (signal?.aborted) throw new Error('firecrawl_aborted');
  if (firecrawlActive >= FIRECRAWL_MAX_CONCURRENT) {
    await new Promise((resolve, reject) => {
      const entry = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const idx = firecrawlWaiters.indexOf(entry);
        if (idx >= 0) firecrawlWaiters.splice(idx, 1);
        reject(new Error('firecrawl_aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      firecrawlWaiters.push(entry);
    });
  }
  firecrawlActive += 1;
  firecrawlCircuit.inFlight = firecrawlActive;
  if (firecrawlActive > firecrawlCircuit.maxObservedInFlight) {
    firecrawlCircuit.maxObservedInFlight = firecrawlActive;
  }
  try {
    return await fn();
  } finally {
    firecrawlActive = Math.max(0, firecrawlActive - 1);
    firecrawlCircuit.inFlight = firecrawlActive;
    const next = firecrawlWaiters.shift();
    if (next) next.resolve();
  }
}

function isStubOrEmptyExtractText(text) {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  const compactLen = trimmed.replace(/\s+/g, '').length;
  if (compactLen < 300) return true;
  if (trimmed.length < 1200 && /(?:enable\s+javascript|javascript\s+is\s+disabled|access\s+denied|403\s+forbidden|cloudflare|verify\s+you\s+are\s+human|just\s+a\s+moment|captcha|please\s+enable\s+cookies)/i.test(trimmed)) {
    return true;
  }
  return false;
}

export function resetParallelMcpCircuit() {
  for (const c of [mcpCircuit, paidCircuit, firecrawlCircuit]) {
    c.quotaOpen = false;
    c.quotaReason = null;
    c.cooldownUntil = 0;
    c.consecutive429 = 0;
    c.consecutive5xx = 0;
  }
  firecrawlCircuit.inFlight = 0;
  firecrawlCircuit.maxObservedInFlight = 0;
  firecrawlCircuit.completed = 0;
  firecrawlCircuit.rescued = 0;
  firecrawlCircuit.skipped = 0;
  firecrawlCircuit.failed = 0;
  firecrawlActive = 0;
  firecrawlWaiters.length = 0;
  paidCircuit.consecutive402 = 0;
  parallelPaidActive = 0;
  parallelPaidMaxObservedInFlight = 0;
  parallelPaidWaiters.length = 0;
  parallelDisabledKeys.clear();
  parallelCooldownUntil.clear();
  parallelPaidSearchCalls = 0;
  firecrawlTaskCreditsUsed = 0;
  resetApiKeyPoolState('parallel');
  resetApiKeyPoolState('firecrawl');
}

export function getFirecrawlCircuitState() {
  const maxCredits = resolvedFirecrawlTaskCap();
  return {
    quotaOpen: firecrawlCircuit.quotaOpen,
    quotaReason: firecrawlCircuit.quotaReason,
    cooldownUntil: firecrawlCircuit.cooldownUntil,
    inCooldown: Date.now() < firecrawlCircuit.cooldownUntil,
    consecutive429: firecrawlCircuit.consecutive429,
    consecutive5xx: firecrawlCircuit.consecutive5xx,
    inFlight: firecrawlCircuit.inFlight,
    maxObservedInFlight: firecrawlCircuit.maxObservedInFlight,
    completed: firecrawlCircuit.completed,
    rescued: firecrawlCircuit.rescued,
    skipped: firecrawlCircuit.skipped,
    failed: firecrawlCircuit.failed,
    taskCreditsUsed: firecrawlTaskCreditsUsed,
    maxTaskCredits: maxCredits,
    taskBudgetOpen: firecrawlTaskCreditsUsed >= maxCredits,
  };
}

export function getParallelPaidCircuitState() {
  const maxPaidSearches = resolvedParallelTaskCap();
  return {
    quotaOpen: paidCircuit.quotaOpen,
    quotaReason: paidCircuit.quotaReason,
    cooldownUntil: paidCircuit.cooldownUntil,
    inCooldown: Date.now() < paidCircuit.cooldownUntil,
    consecutive402: paidCircuit.consecutive402,
    consecutive429: paidCircuit.consecutive429,
    consecutive5xx: paidCircuit.consecutive5xx,
    inFlight: parallelPaidActive,
    maxObservedInFlight: parallelPaidMaxObservedInFlight,
    paidSearchCalls: parallelPaidSearchCalls,
    maxPaidSearches,
    taskBudgetOpen: parallelPaidSearchCalls >= maxPaidSearches,
  };
}

export function getParallelMcpCircuitState() {
  return {
    quotaOpen: mcpCircuit.quotaOpen,
    quotaReason: mcpCircuit.quotaReason,
    cooldownUntil: mcpCircuit.cooldownUntil,
    inCooldown: Date.now() < mcpCircuit.cooldownUntil,
    consecutive429: mcpCircuit.consecutive429,
    consecutive5xx: mcpCircuit.consecutive5xx,
    paid: getParallelPaidCircuitState(),
    firecrawl: getFirecrawlCircuitState(),
  };
}

function parseRetryAfterMs(headers, fallbackMs = 35000) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return fallbackMs;
  if (/^\d+$/.test(raw.trim())) {
    return Math.min(120000, Math.max(1000, Number(raw.trim()) * 1000));
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    return Math.min(120000, Math.max(1000, parsedDate - Date.now()));
  }
  return fallbackMs;
}

function isQuotaExhaustedSignal(status, bodyText = '') {
  if (status === 401 || status === 402 || status === 403) return true;
  if (status === 429 && /(?:quota|daily\s+limit|monthly\s+limit|billing|credit|account\s+required|sign[\s-]?in)/i.test(bodyText)) {
    return true;
  }
  if (/(?:quota\s+exceeded|free\s+tier\s+limit|insufficient_quota|payment\s+required)/i.test(bodyText)) {
    return true;
  }
  return false;
}

async function callParallelPaidRest(endpoint, bodyObj, {
  apiKey = '',
  extraHeaders = {},
  signal,
  request = fetch,
  timeoutMs = 9000,
  maxBytes = 768 * 1024,
  defaultCooldownMs = 25000,
} = {}) {
  if (paidCircuit.quotaOpen) {
    return { ok: false, status: 'parallel_paid_quota_open', reason: paidCircuit.quotaReason, payload: null };
  }
  const now = Date.now();
  if (now < paidCircuit.cooldownUntil) {
    return { ok: false, status: 'parallel_paid_cooldown', retry_after_ms: paidCircuit.cooldownUntil - now, payload: null };
  }
  const rawPool = resolveParallelApiKey(apiKey);
  if (!rawPool) {
    return { ok: false, status: 'parallel_paid_missing_key', payload: null };
  }
  const poolSize = rawPool.split(',').map(s => s.trim()).filter(Boolean).length;
  const maxKeyAttempts = Math.min(Math.max(1, poolSize), 3) + 1;

  const target = new URL(endpoint);
  if (target.origin !== PARALLEL_API_ORIGIN || target.username || target.password) {
    throw new Error('Unexpected Parallel REST API origin');
  }

  let retriedSoleKey402 = false;
  for (let attempt = 0; attempt < maxKeyAttempts; attempt += 1) {
    const keyPick = selectPriorityParallelKey(rawPool);
    if (!keyPick.key) {
      if (keyPick.allDisabled) {
        paidCircuit.quotaOpen = true;
        paidCircuit.quotaReason = 'all_keys_disabled';
        return { ok: false, status: 'parallel_paid_quota_open', payload: null };
      }
      return { ok: false, status: 'parallel_paid_cooldown', retry_after_ms: keyPick.minWaitMs || defaultCooldownMs, payload: null };
    }

    let response;
    let callSignal = signal;
    try {
      response = await withParallelPaidPermit(() => withOutboundHttpPermit(() => {
        callSignal = AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(Math.max(500, Math.min(30000, timeoutMs))),
        ]);
        return request(target.href, {
          method: 'POST',
          redirect: 'error',
          signal: callSignal,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': USER_AGENT,
            'x-api-key': keyPick.key,
            ...extraHeaders,
          },
          body: JSON.stringify(bodyObj),
        });
      }, { maxConcurrent: 12, signal }), signal);
    } catch {
      return {
        ok: false,
        status: signal?.aborted || callSignal?.aborted ? 'parallel_paid_timeout' : 'parallel_paid_network_error',
        payload: null,
      };
    }

    if (!response.ok) {
      let errText = '';
      try {
        const errBytes = await readPublicBytes(response, 16 * 1024);
        errText = errBytes ? errBytes.toString('utf8') : '';
      } catch {
        await response.body?.cancel?.().catch(() => {});
      }
      if (response.status === 401 || response.status === 403) {
        parallelDisabledKeys.add(keyPick.key);
        const remaining = selectPriorityParallelKey(rawPool);
        if (remaining.key && attempt + 1 < maxKeyAttempts && !signal?.aborted) {
          continue;
        }
        if (!remaining.key && remaining.allDisabled) {
          paidCircuit.quotaOpen = true;
          paidCircuit.quotaReason = `http_${response.status}`;
        }
        return { ok: false, status: 'parallel_paid_quota_open', http_status: response.status, payload: null };
      }
      if (response.status === 402 || isQuotaExhaustedSignal(response.status, errText)) {
        const otherKeys = rawPool.split(',').map(s => s.trim()).filter(k => k && k !== keyPick.key && !parallelDisabledKeys.has(k));
        if (otherKeys.length > 0 && attempt + 1 < maxKeyAttempts && !signal?.aborted) {
          parallelDisabledKeys.add(keyPick.key);
          continue;
        }
        if (!retriedSoleKey402 && attempt + 1 < maxKeyAttempts && !signal?.aborted) {
          retriedSoleKey402 = true;
          const retryMs = process.env.BEAR_PARALLEL_402_RETRY_MS !== undefined
            ? Math.max(0, Number(process.env.BEAR_PARALLEL_402_RETRY_MS) || 0)
            : (900 + Math.floor(Math.random() * 700));
          await sleepAbortable(retryMs, signal);
          if (!signal?.aborted) continue;
        }
        paidCircuit.consecutive402 += 1;
        if (paidCircuit.consecutive402 < 3) {
          const cdMs = process.env.BEAR_PARALLEL_402_COOLDOWN_MS !== undefined
            ? Math.max(10, Number(process.env.BEAR_PARALLEL_402_COOLDOWN_MS) || 12000)
            : 12000;
          parallelCooldownUntil.set(keyPick.key, Date.now() + cdMs);
          paidCircuit.cooldownUntil = Math.max(paidCircuit.cooldownUntil, Date.now() + cdMs);
          return {
            ok: false,
            status: 'parallel_paid_transient_402_cooldown',
            http_status: response.status,
            transient_402: true,
            retry_after_ms: cdMs,
            payload: null,
          };
        }
        parallelDisabledKeys.add(keyPick.key);
        paidCircuit.quotaOpen = true;
        paidCircuit.quotaReason = `http_${response.status}_3strikes`;
        return { ok: false, status: 'parallel_paid_quota_open', http_status: response.status, payload: null };
      }
      if (response.status === 429) {
        paidCircuit.consecutive429 += 1;
        const baseCooldownMs = parseRetryAfterMs(response.headers, defaultCooldownMs);
        const cooldownMs = Math.min(120000, baseCooldownMs * Math.min(3, paidCircuit.consecutive429));
        parallelCooldownUntil.set(keyPick.key, Date.now() + cooldownMs);
        const nextPick = selectPriorityParallelKey(rawPool);
        if (nextPick.key && attempt + 1 < maxKeyAttempts && !signal?.aborted) {
          continue;
        }
        if (!nextPick.key) {
          paidCircuit.cooldownUntil = Math.max(paidCircuit.cooldownUntil, Date.now() + cooldownMs);
        }
        return { ok: false, status: 'parallel_paid_http_429', http_status: 429, retry_after_ms: cooldownMs, payload: null };
      }
      if (response.status >= 500) {
        paidCircuit.consecutive5xx += 1;
        const cooldownMs = paidCircuit.consecutive5xx >= 2 ? 15000 : 5000;
        paidCircuit.cooldownUntil = Math.max(paidCircuit.cooldownUntil, Date.now() + cooldownMs);
      }
      return { ok: false, status: `parallel_paid_http_${response.status}`, http_status: response.status, payload: null };
    }

    const bytes = await readPublicBytes(response, maxBytes);
    if (!bytes) {
      return { ok: false, status: 'parallel_paid_response_too_large', payload: null };
    }
    let payload = null;
    try {
      payload = JSON.parse(bytes.toString('utf8'));
    } catch {
      return { ok: false, status: 'parallel_paid_invalid_json', payload: null };
    }
    paidCircuit.consecutive402 = 0;
    paidCircuit.consecutive429 = 0;
    paidCircuit.consecutive5xx = 0;
    return { ok: true, status: 'completed', payload };
  }
  return { ok: false, status: 'parallel_paid_quota_open', payload: null };
}

function extractPrioritizedIdentifiers(url, title = '', excerpt = '') {
  const fromUrlAndTitle = extractEmbeddedIdentifiers(url, title);
  if (fromUrlAndTitle.doi && fromUrlAndTitle.pmid && fromUrlAndTitle.pmcid && fromUrlAndTitle.arxiv && fromUrlAndTitle.nct) {
    return fromUrlAndTitle;
  }
  const fromExcerpt = extractEmbeddedIdentifiers('', excerpt);
  return {
    doi: fromUrlAndTitle.doi ?? fromExcerpt.doi,
    pmid: fromUrlAndTitle.pmid ?? fromExcerpt.pmid,
    pmcid: fromUrlAndTitle.pmcid ?? fromExcerpt.pmcid,
    arxiv: fromUrlAndTitle.arxiv ?? fromExcerpt.arxiv,
    nct: fromUrlAndTitle.nct ?? fromExcerpt.nct,
  };
}

async function callParallelMcpTool(toolName, toolArgs, {
  signal,
  request = fetch,
  timeoutMs = 10000,
  maxBytes = 512 * 1024,
  defaultCooldownMs = 35000,
} = {}) {
  if (mcpCircuit.quotaOpen) {
    return { ok: false, status: 'parallel_quota_open', reason: mcpCircuit.quotaReason, payload: null };
  }
  const now = Date.now();
  if (now < mcpCircuit.cooldownUntil) {
    return { ok: false, status: 'parallel_cooldown', retry_after_ms: mcpCircuit.cooldownUntil - now, payload: null };
  }

  const target = new URL(PARALLEL_MCP_ENDPOINT);
  if (target.origin !== 'https://mcp.parallel.ai' || target.username || target.password) {
    throw new Error('Unexpected Parallel MCP origin');
  }

  const requestId = 1;
  let response;
  let callSignal = signal;
  try {
    response = await withOutboundHttpPermit(() => {
      callSignal = AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(Math.max(500, Math.min(30000, timeoutMs))),
      ]);
      return request(target.href, {
        method: 'POST',
        redirect: 'error',
        signal: callSignal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: toolArgs,
          },
        }),
      });
    }, { maxConcurrent: 8, signal });
  } catch {
    return {
      ok: false,
      status: signal?.aborted || callSignal?.aborted ? 'parallel_timeout' : 'parallel_network_error',
      payload: null,
    };
  }

  if (!response.ok) {
    let errText = '';
    try {
      const errBytes = await readPublicBytes(response, 16 * 1024);
      errText = errBytes ? errBytes.toString('utf8') : '';
    } catch {
      await response.body?.cancel?.().catch(() => {});
    }
    if (isQuotaExhaustedSignal(response.status, errText)) {
      mcpCircuit.quotaOpen = true;
      mcpCircuit.quotaReason = `http_${response.status}`;
      return { ok: false, status: 'parallel_quota_open', http_status: response.status, payload: null };
    }
    if (response.status === 429) {
      mcpCircuit.consecutive429 += 1;
      const baseCooldownMs = parseRetryAfterMs(response.headers, defaultCooldownMs);
      const cooldownMs = Math.min(120000, baseCooldownMs * Math.min(3, mcpCircuit.consecutive429));
      mcpCircuit.cooldownUntil = Math.max(mcpCircuit.cooldownUntil, Date.now() + cooldownMs);
      return { ok: false, status: 'parallel_http_429', retry_after_ms: cooldownMs, payload: null };
    }
    if (response.status >= 500) {
      mcpCircuit.consecutive5xx += 1;
      const cooldownMs = mcpCircuit.consecutive5xx >= 2 ? 15000 : 5000;
      mcpCircuit.cooldownUntil = Math.max(mcpCircuit.cooldownUntil, Date.now() + cooldownMs);
    }
    return { ok: false, status: `parallel_http_${response.status}`, payload: null };
  }

  const bytes = await readPublicBytes(response, maxBytes);
  if (!bytes) {
    return { ok: false, status: 'parallel_response_too_large', payload: null };
  }

  const rawText = bytes.toString('utf8');
  const frames = parseParallelMcpMessages(rawText);
  const envelope = frames.find(row => row?.id === requestId) ?? frames[0] ?? null;
  if (!envelope) {
    return { ok: false, status: 'parallel_invalid_envelope', payload: null };
  }

  if (envelope.error || envelope.result?.isError) {
    const errDetail = JSON.stringify(envelope.error ?? envelope.result ?? '');
    if (isQuotaExhaustedSignal(200, errDetail)) {
      mcpCircuit.quotaOpen = true;
      mcpCircuit.quotaReason = 'rpc_quota_error';
      return { ok: false, status: 'parallel_quota_open', payload: null };
    }
    return { ok: false, status: 'parallel_rpc_error', payload: null };
  }

  mcpCircuit.consecutive429 = 0;
  mcpCircuit.consecutive5xx = 0;

  const contentBlocks = Array.isArray(envelope.result?.content) ? envelope.result.content : [];
  const textBlocks = contentBlocks
    .filter(b => b && (!b.type || b.type === 'text') && typeof b.text === 'string' && b.text.trim())
    .map(b => b.text);

  let structured = envelope.result?.structuredContent ?? null;
  if (!structured && textBlocks.length > 0) {
    try {
      structured = JSON.parse(textBlocks[0]);
    } catch {
      structured = null;
    }
  }

  return {
    ok: true,
    status: 'completed',
    payload: structured,
    textBlocks,
  };
}

export async function discoverParallelWeb(query, {
  objective,
  searchQueries,
  domains = [],
  mode = 'auto',
  searchMode = 'basic',
  maxResults = 10,
  apiKey = undefined,
  allowPaid = true,
  fallbackToMcp = true,
  signal,
  request = fetch,
  timeoutMs = 10000,
  maxBytes = 512 * 1024,
  defaultCooldownMs = 35000,
} = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 1200) {
    throw new Error('Provide a Parallel web search query of 1 to 1200 characters');
  }
  const cleanQuery = query.trim();
  const effectiveDomains = Array.isArray(domains) && domains.length > 0
    ? domains
    : academicDomainsForMode(mode);
  const domainHint = effectiveDomains.slice(0, 10).join(', ');
  const resolvedObjective = typeof objective === 'string' && objective.trim()
    ? objective.trim().slice(0, 800)
    : `Find peer-reviewed academic papers (with DOIs/PMIDs/arXiv IDs), preprints, and authoritative primary standards/registries from scholarly domains (${domainHint}) for: ${cleanQuery}. Exclude blogs, forums, encyclopedias, ResearchGate login walls, Medium, Reddit, Quora, Zhihu, and CSDN.`;
  const queries = buildParallelSearchQueries(cleanQuery, { searchQueries, domains: effectiveDomains });

  const resolvedKey = allowPaid ? resolveParallelApiKey(apiKey) : '';
  const taskBudgetReached = parallelPaidSearchCalls >= resolvedParallelTaskCap();
  const paidEligible = Boolean(resolvedKey && !paidCircuit.quotaOpen && Date.now() >= paidCircuit.cooldownUntil && !taskBudgetReached);
  let transportUsed = 'parallel_mcp';
  let callResult = null;

  if (paidEligible) {
    const paid = await reservePaidSearch({ tool: 'parallel_paid' });
    if (!paid.allowed) {
      if (!fallbackToMcp) {
        return {
          ...paidSearchDenial(paid),
          transport: 'parallel_paid',
          acquisition_level: 'discovery_only',
        };
      }
    } else {
    try {
    const paidTimeoutMs = Math.min(9000, Math.max(1000, timeoutMs));
    const cappedMaxResults = Math.min(10, Math.max(1, Number(maxResults) || 10));
    const effectivePaidMode = searchMode === 'fast' ? 'fast' : 'basic';
    const paidBody = {
      objective: resolvedObjective,
      search_queries: queries,
      mode: effectivePaidMode,
      max_chars_total: 12000,
      advanced_settings: { max_results: cappedMaxResults },
    };
    parallelPaidSearchCalls += 1;
    callResult = await callParallelPaidRest(PARALLEL_SEARCH_ENDPOINT, paidBody, {
      apiKey: resolvedKey,
      signal,
      request,
      timeoutMs: paidTimeoutMs,
      maxBytes,
      defaultCooldownMs: 25000,
    });
    if (!callResult.ok && callResult.http_status === 422) {
      callResult = await callParallelPaidRest(
        PARALLEL_SEARCH_ENDPOINT,
        {
          objective: resolvedObjective,
          search_queries: queries,
          mode: effectivePaidMode,
          max_chars_total: 12000,
          max_results: cappedMaxResults,
        },
        {
          apiKey: resolvedKey,
          signal,
          request,
          timeoutMs: paidTimeoutMs,
          maxBytes,
          defaultCooldownMs: 25000,
        },
      );
    }
    if (callResult.ok) {
      transportUsed = 'parallel_paid';
    } else if (!fallbackToMcp) {
      return {
        status: callResult.status,
        transport: 'parallel_paid',
        acquisition_level: 'discovery_only',
        results: [],
        ...(callResult.http_status ? { http_status: callResult.http_status } : {}),
        ...(callResult.retry_after_ms ? { retry_after_ms: callResult.retry_after_ms } : {}),
      };
    }
    } finally {
      await settlePaidSearch(paid.reservation, { amount: null, state: 'charge_unknown_no_service_receipt' });
    }
    }
  } else if (!fallbackToMcp) {
    const status = !resolvedKey
      ? 'parallel_paid_missing_key'
      : (taskBudgetReached ? 'parallel_paid_task_budget_reached' : (paidCircuit.quotaOpen ? 'parallel_paid_quota_open' : 'parallel_paid_cooldown'));
    return {
      status,
      transport: 'parallel_paid',
      acquisition_level: 'discovery_only',
      results: [],
      ...(Date.now() < paidCircuit.cooldownUntil ? { retry_after_ms: paidCircuit.cooldownUntil - Date.now() } : {}),
    };
  }

  if (!callResult || !callResult.ok) {
    transportUsed = 'parallel_mcp';
    callResult = await callParallelMcpTool(
      'web_search',
      { objective: resolvedObjective, search_queries: queries },
      { signal, request, timeoutMs, maxBytes, defaultCooldownMs },
    );
  }

  if (!callResult.ok) {
    return {
      status: callResult.status,
      transport: transportUsed,
      acquisition_level: 'discovery_only',
      results: [],
      ...(callResult.retry_after_ms ? { retry_after_ms: callResult.retry_after_ms } : {}),
    };
  }

  const rawResults = Array.isArray(callResult.payload?.results) ? callResult.payload.results : [];
  const results = [];
  const seenUrls = new Set();
  const scholarlyMode = mode !== 'web_discovery';

  for (const item of rawResults) {
    if (!item || typeof item !== 'object') continue;
    if (!isSafePublicUrl(item.url) || isNoiseOrBlockedDomain(item.url)) continue;
    if (scholarlyMode && isMarketNewsAggregatorDomain(item.url)) continue;
    const u = new URL(item.url.trim());
    u.hash = '';
    if (seenUrls.has(u.href)) continue;
    seenUrls.add(u.href);

    const excerpts = (Array.isArray(item.excerpts) ? item.excerpts : [])
      .filter(s => typeof s === 'string' && s.trim())
      .map(s => s.trim().slice(0, 1600))
      .slice(0, 3);
    const joinedExcerpt = excerpts.join('\n\n').slice(0, 3200);
    const publishDate = typeof item.publish_date === 'string' && /^\d{4}(?:-\d{2}-\d{2})?$/.test(item.publish_date.trim())
      ? item.publish_date.trim()
      : null;
    const year = publishDate ? Number(publishDate.slice(0, 4)) : null;
    const titleStr = typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 500) : u.hostname;
    const identifiers = extractPrioritizedIdentifiers(u.href, titleStr, joinedExcerpt);

    results.push({
      citable: false,
      acquisition_level: 'discovery_only',
      transport: transportUsed,
      title: titleStr,
      url: u.href,
      publish_date: publishDate,
      year: Number.isInteger(year) && year >= 1800 && year <= 2100 ? year : null,
      excerpts,
      excerpt: joinedExcerpt,
      identifiers,
    });
    if (results.length >= maxResults) break;
  }

  return scrubParallelPayload({
    status: results.length ? 'completed' : 'empty',
    transport: transportUsed,
    acquisition_level: 'discovery_only',
    search_id: typeof callResult.payload?.search_id === 'string' ? callResult.payload.search_id.slice(0, 120) : null,
    results,
    instruction: 'Web discovery hits are leads only; verify bibliographic metadata via DOI/PMID lookup or read the primary page before citing factual claims.',
  });
}

async function scrapeUrlWithFirecrawl(url, {
  apiKey = '',
  signal,
  request = fetch,
  timeoutMs = 12000,
  maxBytes = 768 * 1024,
  defaultCooldownMs = 30000,
} = {}) {
  if (!isSafePublicUrl(url)) {
    firecrawlCircuit.skipped += 1;
    return { ok: false, status: 'firecrawl_unsafe_url', item: null };
  }
  if (isPdfLikeUrl(url)) {
    firecrawlCircuit.skipped += 1;
    return { ok: false, status: 'firecrawl_pdf_skipped', item: null };
  }
  if (firecrawlTaskCreditsUsed >= resolvedFirecrawlTaskCap()) {
    firecrawlCircuit.skipped += 1;
    return { ok: false, status: 'firecrawl_task_budget_reached', item: null };
  }
  if (firecrawlCircuit.quotaOpen) {
    firecrawlCircuit.skipped += 1;
    return { ok: false, status: 'firecrawl_quota_open', reason: firecrawlCircuit.quotaReason, item: null };
  }
  const now = Date.now();
  if (now < firecrawlCircuit.cooldownUntil) {
    firecrawlCircuit.skipped += 1;
    return { ok: false, status: 'firecrawl_cooldown', retry_after_ms: firecrawlCircuit.cooldownUntil - now, item: null };
  }
  const rawPool = resolveFirecrawlApiKey(apiKey);
  if (!rawPool) {
    return { ok: false, status: 'firecrawl_missing_key', item: null };
  }

  try {
    return await withFirecrawlPermit(async () => {
      if (firecrawlCircuit.quotaOpen) {
        firecrawlCircuit.skipped += 1;
        return { ok: false, status: 'firecrawl_quota_open', reason: firecrawlCircuit.quotaReason, item: null };
      }
      const permitNow = Date.now();
      if (permitNow < firecrawlCircuit.cooldownUntil) {
        firecrawlCircuit.skipped += 1;
        return { ok: false, status: 'firecrawl_cooldown', retry_after_ms: firecrawlCircuit.cooldownUntil - permitNow, item: null };
      }
      const keyPick = selectPooledApiKey('firecrawl', rawPool);
      if (!keyPick.key) {
        if (keyPick.allDisabled) {
          firecrawlCircuit.quotaOpen = true;
          firecrawlCircuit.quotaReason = 'all_keys_disabled';
          firecrawlCircuit.skipped += 1;
          return { ok: false, status: 'firecrawl_quota_open', item: null };
        }
        firecrawlCircuit.skipped += 1;
        return { ok: false, status: 'firecrawl_cooldown', retry_after_ms: keyPick.minWaitMs || defaultCooldownMs, item: null };
      }

      const target = new URL(FIRECRAWL_SCRAPE_ENDPOINT);
      if (target.origin !== FIRECRAWL_API_ORIGIN || target.username || target.password) {
        throw new Error('Unexpected Firecrawl API origin');
      }

      if (firecrawlTaskCreditsUsed >= resolvedFirecrawlTaskCap()) {
        firecrawlCircuit.skipped += 1;
        return { ok: false, status: 'firecrawl_task_budget_reached', item: null };
      }
      const paid = await reservePaidSearch({ tool: 'firecrawl_scrape', countsAsSearch: false });
      if (!paid.allowed) {
        firecrawlCircuit.skipped += 1;
        return { ok: false, status: paidSearchDenial(paid).status, reason_code: paid.reason_code, item: null };
      }
      firecrawlTaskCreditsUsed += 1;
      try {
      let response;
      let callSignal = signal;
      try {
        response = await withOutboundHttpPermit(() => {
          callSignal = AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(Math.max(500, Math.min(20000, timeoutMs))),
          ]);
          return request(target.href, {
            method: 'POST',
            redirect: 'error',
            signal: callSignal,
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              'user-agent': USER_AGENT,
              authorization: `Bearer ${keyPick.key}`,
            },
            body: JSON.stringify({
              url,
              formats: ['markdown'],
              onlyMainContent: true,
              parsers: [],
            }),
          });
        }, { maxConcurrent: 12, signal });
      } catch {
        firecrawlCircuit.failed += 1;
        return {
          ok: false,
          status: signal?.aborted || callSignal?.aborted ? 'firecrawl_timeout' : 'firecrawl_network_error',
          item: null,
        };
      }

      if (!response.ok) {
        let errText = '';
        try {
          const errBytes = await readPublicBytes(response, 16 * 1024);
          errText = errBytes ? errBytes.toString('utf8') : '';
        } catch {
          await response.body?.cancel?.().catch(() => {});
        }
        firecrawlCircuit.failed += 1;
        if (response.status === 401 || response.status === 402 || response.status === 403 || isQuotaExhaustedSignal(response.status, errText)) {
          markPooledKeyCooldown('firecrawl', keyPick.key, 0, { openCircuit: true });
          const remaining = selectPooledApiKey('firecrawl', rawPool);
          if (!remaining.key && remaining.allDisabled) {
            firecrawlCircuit.quotaOpen = true;
            firecrawlCircuit.quotaReason = `http_${response.status}`;
          }
          return { ok: false, status: 'firecrawl_quota_open', http_status: response.status, item: null };
        }
        if (response.status === 429) {
          firecrawlCircuit.consecutive429 += 1;
          const baseCooldownMs = parseRetryAfterMs(response.headers, defaultCooldownMs);
          const cooldownMs = Math.min(120000, baseCooldownMs * Math.min(3, firecrawlCircuit.consecutive429));
          markPooledKeyCooldown('firecrawl', keyPick.key, cooldownMs);
          const nextPick = selectPooledApiKey('firecrawl', rawPool);
          if (!nextPick.key) {
            firecrawlCircuit.cooldownUntil = Math.max(firecrawlCircuit.cooldownUntil, Date.now() + cooldownMs);
          }
          return { ok: false, status: 'firecrawl_http_429', http_status: 429, retry_after_ms: cooldownMs, item: null };
        }
        if (response.status >= 500) {
          firecrawlCircuit.consecutive5xx += 1;
          const cooldownMs = firecrawlCircuit.consecutive5xx >= 2 ? 15000 : 5000;
          firecrawlCircuit.cooldownUntil = Math.max(firecrawlCircuit.cooldownUntil, Date.now() + cooldownMs);
        }
        return { ok: false, status: `firecrawl_http_${response.status}`, http_status: response.status, item: null };
      }

      const bytes = await readPublicBytes(response, maxBytes);
      if (!bytes) {
        firecrawlCircuit.failed += 1;
        return { ok: false, status: 'firecrawl_response_too_large', item: null };
      }
      let payload = null;
      try {
        payload = JSON.parse(bytes.toString('utf8'));
      } catch {
        firecrawlCircuit.failed += 1;
        return { ok: false, status: 'firecrawl_invalid_json', item: null };
      }
      firecrawlCircuit.consecutive429 = 0;
      firecrawlCircuit.consecutive5xx = 0;
      firecrawlCircuit.completed += 1;

      const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
      const md = typeof data?.markdown === 'string' ? data.markdown.trim().slice(0, 36000) : '';
      if (!md || isStubOrEmptyExtractText(md)) {
        firecrawlCircuit.failed += 1;
        return { ok: false, status: 'firecrawl_empty', item: null };
      }
      const meta = data?.metadata && typeof data.metadata === 'object' ? data.metadata : {};
      const rawFinal = typeof meta.sourceURL === 'string' && isSafePublicUrl(meta.sourceURL) ? meta.sourceURL.trim() : url;
      const finalParsed = new URL(rawFinal);
      finalParsed.hash = '';
      const titleStr = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim().slice(0, 500) : null;
      const pubDate = typeof meta.publishedTime === 'string'
        ? meta.publishedTime.slice(0, 40)
        : (typeof meta.published_time === 'string' ? meta.published_time.slice(0, 40) : null);
      firecrawlCircuit.rescued += 1;
      return {
        ok: true,
        status: 'completed',
        item: {
          url: finalParsed.href,
          original_url: url,
          title: titleStr,
          publish_date: pubDate,
          text: md,
          excerpts: [md.slice(0, 4000)],
          has_full_content: md.length >= 2500,
          excerpts_only: false,
          transport: 'firecrawl_scrape',
          identifiers: extractPrioritizedIdentifiers(finalParsed.href, titleStr ?? '', md),
        },
      };
      } finally {
        await settlePaidSearch(paid.reservation, { amount: null, state: 'charge_unknown_no_service_receipt' });
      }
    }, signal);
  } catch {
    firecrawlCircuit.skipped += 1;
    return { ok: false, status: 'firecrawl_aborted', item: null };
  }
}

export async function rescueUrlsWithFirecrawl(urls, {
  apiKey = undefined,
  signal,
  request = fetch,
  timeoutMs = 12000,
  maxBytes = 768 * 1024,
  maxUrls = 4,
} = {}) {
  const resolvedFirecrawlKey = resolveFirecrawlApiKey(apiKey);
  if (!resolvedFirecrawlKey || signal?.aborted) {
    return { status: resolvedFirecrawlKey ? 'firecrawl_aborted' : 'firecrawl_missing_key', results: [], rescued: 0 };
  }
  const list = Array.isArray(urls) ? urls : [urls];
  const candidates = [];
  for (const raw of list) {
    if (!isSafePublicUrl(raw) || isPdfLikeUrl(raw)) continue;
    const parsed = new URL(raw.trim());
    parsed.hash = '';
    if (!candidates.includes(parsed.href)) candidates.push(parsed.href);
    if (candidates.length >= Math.min(4, Math.max(1, Number(maxUrls) || 4))) break;
  }
  if (!candidates.length) return { status: 'firecrawl_no_html_candidates', results: [], rescued: 0 };
  const results = [];
  for (const u of candidates) {
    if (signal?.aborted) break;
    const outcome = await scrapeUrlWithFirecrawl(u, {
      apiKey: resolvedFirecrawlKey,
      signal,
      request,
      timeoutMs,
      maxBytes,
    });
    if (outcome?.ok && outcome.item) results.push(outcome.item);
  }
  return scrubParallelPayload({
    status: results.length ? 'completed' : 'empty',
    transport: 'firecrawl_scrape',
    rescued: results.length,
    results,
  }, [resolvedFirecrawlKey]);
}

export async function fetchParallelPage(urls, {
  objective,
  fullContent = false,
  apiKey = undefined,
  firecrawlApiKey = undefined,
  enableFirecrawl = undefined,
  firecrawlTimeoutMs = 12000,
  allowPaid = true,
  fallbackToMcp = true,
  signal,
  request = fetch,
  timeoutMs = 10000,
  maxBytes = 768 * 1024,
  defaultCooldownMs = 35000,
} = {}) {
  const list = Array.isArray(urls) ? urls : [urls];
  if (!list.length || list.length > 10) {
    throw new Error('Provide 1 to 10 public HTTP(S) URLs for Parallel page extraction');
  }
  const safeUrls = [];
  for (const raw of list) {
    if (!isSafePublicUrl(raw)) {
      throw new Error('Refusing unsafe or non-public URL in fetchParallelPage');
    }
    const parsed = new URL(raw.trim());
    parsed.hash = '';
    if (!safeUrls.includes(parsed.href)) safeUrls.push(parsed.href);
  }

  const resolvedKey = allowPaid ? resolveParallelApiKey(apiKey) : '';
  const resolvedFirecrawlKey = resolveFirecrawlApiKey(firecrawlApiKey);
  const paidEligible = Boolean(resolvedKey && !paidCircuit.quotaOpen && Date.now() >= paidCircuit.cooldownUntil);
  let transportUsed = 'parallel_mcp';
  let callResult = null;
  let failureResponse = null;

  if (paidEligible) {
    const paid = await reservePaidSearch({ tool: 'parallel_extract', countsAsSearch: false });
    if (!paid.allowed) {
      if (!fallbackToMcp) {
        transportUsed = 'parallel_paid';
        failureResponse = { ...paidSearchDenial(paid), transport: 'parallel_paid', results: [] };
      }
    } else {
    try {
    const extractBody = {
      urls: safeUrls,
      excerpts: true,
      full_content: Boolean(fullContent),
      ...(typeof objective === 'string' && objective.trim()
        ? { objective: objective.trim().slice(0, 200) }
        : {}),
    };
    callResult = await callParallelPaidRest(PARALLEL_EXTRACT_ENDPOINT, extractBody, {
      apiKey: resolvedKey,
      extraHeaders: { 'parallel-beta': PARALLEL_BETA_HEADER },
      signal,
      request,
      timeoutMs: Math.min(10000, Math.max(1000, timeoutMs)),
      maxBytes,
      defaultCooldownMs: 25000,
    });
    if (callResult.ok) {
      transportUsed = 'parallel_paid';
    } else if (!fallbackToMcp) {
      transportUsed = 'parallel_paid';
      failureResponse = {
        status: callResult.status,
        transport: 'parallel_paid',
        results: [],
        ...(callResult.http_status ? { http_status: callResult.http_status } : {}),
        ...(callResult.retry_after_ms ? { retry_after_ms: callResult.retry_after_ms } : {}),
      };
    }
    } finally {
      await settlePaidSearch(paid.reservation, { amount: null, state: 'charge_unknown_no_service_receipt' });
    }
    }
  } else if (!fallbackToMcp) {
    const status = !resolvedKey
      ? 'parallel_paid_missing_key'
      : (paidCircuit.quotaOpen ? 'parallel_paid_quota_open' : 'parallel_paid_cooldown');
    transportUsed = 'parallel_paid';
    failureResponse = {
      status,
      transport: 'parallel_paid',
      results: [],
      ...(Date.now() < paidCircuit.cooldownUntil ? { retry_after_ms: paidCircuit.cooldownUntil - Date.now() } : {}),
    };
  }

  if (!failureResponse && (!callResult || !callResult.ok)) {
    transportUsed = 'parallel_mcp';
    const args = {
      urls: safeUrls,
      full_content: Boolean(fullContent),
      ...(typeof objective === 'string' && objective.trim()
        ? { objective: objective.trim().slice(0, 200) }
        : {}),
    };
    callResult = await callParallelMcpTool(
      'web_fetch',
      args,
      { signal, request, timeoutMs, maxBytes, defaultCooldownMs },
    );
    if (!callResult.ok) {
      failureResponse = {
        status: callResult.status,
        transport: transportUsed,
        results: [],
        ...(callResult.retry_after_ms ? { retry_after_ms: callResult.retry_after_ms } : {}),
      };
    }
  }

  const rawResults = callResult?.ok && Array.isArray(callResult.payload?.results) ? callResult.payload.results : [];
  const results = [];
  const substantiveUrlSet = new Set();
  for (const item of rawResults) {
    if (!item || typeof item !== 'object' || !isSafePublicUrl(item.url)) continue;
    const u = new URL(item.url.trim());
    u.hash = '';
    const excerpts = (Array.isArray(item.excerpts) ? item.excerpts : [])
      .filter(s => typeof s === 'string' && s.trim())
      .map(s => s.trim().slice(0, 8000));
    const fullMd = typeof item.full_content === 'string' && item.full_content.trim()
      ? item.full_content.trim().slice(0, 36000)
      : null;
    const hasFullContent = Boolean(fullMd && fullMd.length >= 2500);
    const excerptsOnly = !fullMd;
    const text = fullMd ?? excerpts.join('\n\n').slice(0, 16000);
    const titleStr = typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 500) : null;
    if (!isStubOrEmptyExtractText(text)) {
      substantiveUrlSet.add(u.href);
      substantiveUrlSet.add(u.href.replace(/\/$/, ''));
    }
    results.push({
      url: u.href,
      title: titleStr,
      publish_date: typeof item.publish_date === 'string' ? item.publish_date.slice(0, 40) : null,
      text,
      excerpts,
      has_full_content: hasFullContent,
      excerpts_only: excerptsOnly,
      transport: transportUsed,
      identifiers: extractPrioritizedIdentifiers(u.href, titleStr ?? '', text),
    });
  }

  let firecrawlRescued = 0;
  const shouldRunFirecrawl = enableFirecrawl === true
    || (enableFirecrawl === undefined && firecrawlApiKey !== undefined && String(firecrawlApiKey).trim().length > 0);
  const failedUrls = safeUrls.filter(u => !substantiveUrlSet.has(u) && !substantiveUrlSet.has(u.replace(/\/$/, '')) && !isPdfLikeUrl(u)).slice(0, 4);
  if (shouldRunFirecrawl && failedUrls.length > 0 && resolvedFirecrawlKey && !signal?.aborted) {
    const settled = await Promise.allSettled(
      failedUrls.map(u => scrapeUrlWithFirecrawl(u, {
        apiKey: resolvedFirecrawlKey,
        signal,
        request,
        timeoutMs: firecrawlTimeoutMs,
        maxBytes,
      })),
    );
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled' && outcome.value?.ok && outcome.value.item) {
        const rescued = outcome.value.item;
        const origNorm = rescued.original_url.replace(/\/$/, '');
        const existingIdx = results.findIndex(r => r.url === rescued.original_url || r.url.replace(/\/$/, '') === origNorm);
        if (existingIdx >= 0) results.splice(existingIdx, 1, rescued);
        else results.push(rescued);
        firecrawlRescued += 1;
      }
    }
  }

  if (failureResponse && firecrawlRescued === 0) {
    return failureResponse;
  }

  return scrubParallelPayload({
    status: results.length ? 'completed' : 'empty',
    transport: failureResponse && firecrawlRescued > 0 ? 'firecrawl_scrape' : transportUsed,
    extract_id: callResult?.ok && typeof callResult.payload?.extract_id === 'string' ? callResult.payload.extract_id.slice(0, 120) : null,
    results,
    ...(firecrawlRescued > 0 ? { firecrawl_rescued: firecrawlRescued } : {}),
  }, [resolvedKey, resolvedFirecrawlKey]);
}
