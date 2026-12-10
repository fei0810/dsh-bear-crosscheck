import { setTimeout as wait } from 'node:timers/promises';
import {
  literatureDoi,
  literatureIdentifier,
  markPooledKeyCooldown,
  parseApiKeyPool,
  publicationWindow,
  readPublicBytes,
  resetApiKeyPoolState,
  selectPooledApiKey,
} from './public-literature.mjs';

const origin = 'https://api.semanticscholar.org';
const fields = 'title,url,year,publicationDate,venue,authors,abstract,externalIds,publicationTypes,openAccessPdf';
const arxivPattern = /^(?:https:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*)(\d{4}\.\d{4,5}|[a-z][a-z.-]+\/\d{7})(v[1-9]\d*)?(?:\.pdf)?\/?$/i;
const trustedUrl = value => {
  const url = URL.parse(value ?? '');
  return url?.origin === 'https://www.semanticscholar.org' && !url.username && !url.password ? url.href : null;
};
const trustedPdfUrl = value => {
  const url = URL.parse(value ?? '');
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
};

let s2AuthCircuitOpen = false;
let s2CircuitStatus = null;

export function resetS2Circuit() {
  s2AuthCircuitOpen = false;
  s2CircuitStatus = null;
  resetApiKeyPoolState('s2');
}

export function createS2Fetch(request = fetch) {
  let previous = Promise.resolve(), lastStart = 0, cooldown = 0;
  return (url, options) => {
    const next = previous.then(async () => {
      options.signal?.throwIfAborted();
      if (Date.now() < cooldown) return new Response(null, { status: 429 });
      const delay = lastStart + 1050 - Date.now();
      if (delay > 0) await wait(delay, undefined, { signal: options.signal });
      lastStart = Date.now();
      const response = await request(url, options);
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        const seconds = /^\d+$/.test(retryAfter ?? '') ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        cooldown = Date.now() + (Number.isFinite(seconds) ? Math.max(1050, seconds) : 2000);
      }
      return response;
    });
    previous = next.catch(() => {});
    return next;
  };
}

function paperRecord(row) {
  if (!row || typeof row.title !== 'string' || !row.title.trim()) return null;
  const doi = literatureDoi(row.externalIds?.DOI);
  const pmid = /^[1-9]\d{0,8}$/.test(row.externalIds?.PubMed ?? '') ? String(row.externalIds.PubMed) : null;
  const pmcid = /^PMC[1-9]\d{0,9}$/i.test(row.externalIds?.PubMedCentral ?? '') ? row.externalIds.PubMedCentral.toUpperCase() : null;
  const arxiv = arxivPattern.exec('arxiv:' + (row.externalIds?.ArXiv ?? ''))?.[1] ?? null;
  const url = doi ? 'https://doi.org/' + doi : trustedUrl(row.url);
  if (!url) return null;
  const abstract = typeof row.abstract === 'string' && row.abstract.trim() ? row.abstract : null;
  return { title: row.title.slice(0, 800), url, doi, pmid, pmcid, arxiv,
    urls: [trustedUrl(row.url), pmid && 'https://pubmed.ncbi.nlm.nih.gov/' + pmid + '/',
      pmcid && 'https://pmc.ncbi.nlm.nih.gov/articles/' + pmcid + '/',
      arxiv && 'https://arxiv.org/abs/' + arxiv].filter(Boolean),
    paper_id: typeof row.paperId === 'string' ? row.paperId.slice(0, 80) : null,
    year: Number.isInteger(row.year) ? row.year : null,
    publication_date: /^\d{4}-\d{2}-\d{2}$/.test(row.publicationDate ?? '') ? row.publicationDate : null,
    publication_types: Array.isArray(row.publicationTypes) ? row.publicationTypes.filter(value => typeof value === 'string').slice(0, 12) : [],
    venue: typeof row.venue === 'string' ? row.venue.slice(0, 400) : null,
    authors: (Array.isArray(row.authors) ? row.authors : []).slice(0, 16).map(author => author?.name)
      .filter(name => typeof name === 'string').map(name => name.slice(0, 180)),
    open_access_pdf: trustedPdfUrl(row.openAccessPdf?.url),
    abstract: abstract?.slice(0, 4800) ?? null, abstract_truncated: (abstract?.length ?? 0) > 4800 };
}

async function callS2(path, params, { apiKey, signal, request = fetch }, ids) {
  if (s2AuthCircuitOpen) return { status: 's2_circuit_open', http_status: s2CircuitStatus };
  const pool = parseApiKeyPool(apiKey);
  let activeKey;
  if (pool.length > 0) {
    const sel = selectPooledApiKey('s2', apiKey);
    if (sel.allDisabled) {
      s2AuthCircuitOpen = true;
      s2CircuitStatus = s2CircuitStatus ?? 401;
      return { status: 's2_circuit_open', http_status: s2CircuitStatus };
    }
    if (!sel.key) return { status: 's2_http_429', http_status: 429 };
    activeKey = sel.key;
  }
  const url = new URL(path, origin);
  url.search = new URLSearchParams({ fields, ...params });
  const maxAttempts = pool.length > 1 ? Math.min(pool.length, 3) : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await request(url, { signal, redirect: 'error', headers: { ...(activeKey ? { 'x-api-key': activeKey } : {}), accept: 'application/json',
        ...(ids ? { 'content-type': 'application/json' } : {}) },
        ...(ids ? { method: 'POST', body: JSON.stringify({ ids }) } : {}) });
      if (!response.ok) {
        await response.body?.cancel();
        if ([401, 402, 403].includes(response.status)) {
          if (activeKey) markPooledKeyCooldown('s2', activeKey, 0, { openCircuit: true });
          const nextSel = pool.length > 1 ? selectPooledApiKey('s2', apiKey) : { key: null, allDisabled: true };
          if (!nextSel.key || nextSel.allDisabled) {
            s2AuthCircuitOpen = true;
            s2CircuitStatus = response.status;
            return { status: 's2_http_' + response.status, http_status: response.status };
          }
          if (attempt + 1 < maxAttempts && !signal?.aborted) {
            activeKey = nextSel.key;
            continue;
          }
        }
        if (response.status === 429 && activeKey && pool.length > 1) {
          markPooledKeyCooldown('s2', activeKey, 12000);
          const nextSel = selectPooledApiKey('s2', apiKey);
          if (nextSel.key && attempt + 1 < maxAttempts && !signal?.aborted) {
            activeKey = nextSel.key;
            continue;
          }
        }
        return { status: 's2_http_' + response.status, http_status: response.status };
      }
      const bytes = await readPublicBytes(response, 1024 * 1024);
      if (!bytes) return { status: 's2_response_too_large' };
      try { return { status: 'completed', payload: JSON.parse(bytes) }; }
      catch { return { status: 's2_invalid_response' }; }
    } catch {
      return { status: signal?.aborted ? 's2_timeout' : 's2_request_failed' };
    }
  }
  return { status: 's2_request_failed' };
}

export async function searchS2(query, { from, to, ...options }) {
  if (typeof query !== 'string' || !query.trim() || query.length > 1200) throw new Error('Provide a Semantic Scholar query of 1 to 1200 characters');
  publicationWindow(from, to);
  const { status, payload } = await callS2('/graph/v1/paper/search', { query: query.trim(), limit: '8',
    ...(from || to ? { publicationDateOrYear: (from ?? '') + ':' + (to ?? '') } : {}) }, options);
  if (!Array.isArray(payload?.data)) return { status: status === 'completed' ? 's2_invalid_response' : status, results: [] };
  return { status, results: payload.data.slice(0, 8).map(paperRecord).filter(row => row &&
    (!row.publication_date || ((!from || row.publication_date >= from) && (!to || row.publication_date <= to)))) };
}

function lookupId(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  const arxiv = arxivPattern.exec(value);
  // The graph can resolve a work, but cannot certify a requested arXiv revision.
  if (arxiv && !arxiv[2]) return { kind: 'arxiv', value: arxiv[1].toLowerCase(), api: 'ARXIV:' + arxiv[1] };
  const id = literatureIdentifier(value.replace(/^DOI:\s*/i, '').replace(/^PMCID:\s*/i, ''));
  if (!id) return null;
  return { ...id, api: id.kind.toUpperCase() + ':' + id.value };
}

export async function lookupS2(identifiers, options) {
  if (!Array.isArray(identifiers) || !identifiers.length || identifiers.length > 12)
    throw new Error('Provide 1 to 12 DOI, PMID, PMCID or unversioned arXiv identifiers');
  const ids = identifiers.map(lookupId);
  if (ids.some(id => !id)) throw new Error('Provide valid DOI, PMID, PMCID or unversioned arXiv identifiers');
  const unique = [...new Map(ids.map(id => [id.api, id])).values()];
  const { status, payload } = await callS2('/graph/v1/paper/batch', {}, options, unique.map(id => id.api));
  if (!Array.isArray(payload) || payload.length !== unique.length)
    return { status: status === 'completed' ? 's2_invalid_response' : status, results: [], lookups: [] };
  const results = [], lookups = [];
  for (const [index, id] of unique.entries()) {
    const row = paperRecord(payload[index]);
    const matched = row && String(row[id.kind] ?? '').toLowerCase() === id.value.toLowerCase();
    lookups.push({ identifier: id.api, status: matched ? 'matched' : payload[index] === null ? 'not_found' : 'identifier_mismatch' });
    if (matched) results.push({ ...row, matched_identifier: id.api });
  }
  return { status, results, lookups };
}
