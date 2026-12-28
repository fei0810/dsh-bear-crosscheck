import { createHash } from 'node:crypto';
import { normalizeDoi as normalizeCanonicalDoi } from './corpus-query.mjs';
import {
  PREPRINT_SOURCES,
  guardedJsonOrTextFetch,
  normalizeArxiv,
  normalizeDoi,
  normalizeNct,
  normalizePmcid,
  normalizePmid,
  parseYear,
  politeContactEmail,
  preprintFields,
  sanitizeDiagnosticUrl,
  stripXmlTags,
} from './federated-transport.mjs';
import { adapterEuropePmc } from './biomed-adapters.mjs';
import { normalizeCanonicalHit } from './canonical-hits.mjs';
import { isSafePublicUrl } from './parallel-mcp.mjs';
import { literatureDoi, markPooledKeyCooldown, pickPooledApiKey, readPublicBytes, withOutboundHttpPermit } from './public-literature.mjs';
import { createS2Fetch, searchS2 } from './s2-search.mjs';

function reconstructOpenAlexAbstract(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return '';
  const words = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!word || !Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 15000) words[pos] = word;
    }
  }
  return words.filter(w => typeof w === 'string').join(' ').trim();
}

function extractOpenAlexOaUrls(row) {
  const fulltextUrls = [];
  const seen = new Set();
  const pushUrl = (format, raw) => {
    if (typeof raw !== 'string' || !isSafePublicUrl(raw)) return;
    const clean = sanitizeDiagnosticUrl(raw.trim());
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    fulltextUrls.push({ format, url: clean, source: 'openalex' });
  };
  const locs = [
    ...(row?.best_oa_location && typeof row.best_oa_location === 'object' ? [row.best_oa_location] : []),
    ...(Array.isArray(row?.locations) ? row.locations.filter(l => l && typeof l === 'object' && l.is_oa === true) : []),
  ];
  for (const loc of locs) {
    if (loc.is_oa !== true) continue;
    if (loc.pdf_url) pushUrl('pdf', loc.pdf_url);
    if (loc.landing_page_url) pushUrl('landing', loc.landing_page_url);
  }
  return fulltextUrls;
}

async function fetchOpenAlexWithKeylessFallback(provider, urlHref, { openalexApiKey = '', signal, earlyExitSignal = null, request, timeoutMs } = {}) {
  const oaKey = pickPooledApiKey('openalex', openalexApiKey) ?? '';
  if (oaKey) {
    const res = await guardedJsonOrTextFetch(provider, urlHref, {
      signal,
      earlyExitSignal,
      request,
      timeoutMs,
      headers: { authorization: `Bearer ${oaKey}` },
      suppressQuotaCircuitOnAuth: true,
    });
    if (res.ok) return res;
    if (res.key_auth_or_quota) {
      markPooledKeyCooldown('openalex', oaKey, 0, { openCircuit: true });
      if (signal?.aborted || earlyExitSignal?.aborted) return res;
      return guardedJsonOrTextFetch(provider, urlHref, {
        signal,
        earlyExitSignal,
        request,
        timeoutMs,
        headers: {},
        suppressQuotaCircuitOnAuth: false,
      });
    }
    if (res.http_status === 429) {
      markPooledKeyCooldown('openalex', oaKey, 8000, { openCircuit: false });
    }
    return res;
  }
  return guardedJsonOrTextFetch(provider, urlHref, {
    signal,
    earlyExitSignal,
    request,
    timeoutMs,
    headers: {},
    suppressQuotaCircuitOnAuth: false,
  });
}

async function adapterOpenAlex(query, { from, to, preprintServer, limit = 6, openalexApiKey = '', contactEmail = '', signal, request, timeoutMs }) {
  const select = 'id,doi,ids,title,publication_date,publication_year,type,authorships,primary_location,open_access,best_oa_location,locations,abstract_inverted_index,is_retracted,cited_by_count';
  const filters = [
    preprintServer ? `primary_location.source.id:${PREPRINT_SOURCES[preprintServer]}` : null,
    from ? `from_publication_date:${from}` : null,
    to ? `to_publication_date:${to}` : null,
  ].filter(Boolean).join(',');
  const mailto = politeContactEmail(contactEmail);
  const url = new URL('https://api.openalex.org/works');
  url.search = new URLSearchParams({
    search: query,
    per_page: String(Math.min(12, Math.max(2, limit))),
    select,
    ...(mailto ? { mailto } : {}),
    ...(filters ? { filter: filters } : {}),
  });
  const res = await fetchOpenAlexWithKeylessFallback('openalex', url.href, {
    openalexApiKey,
    signal,
    request,
    timeoutMs,
  });
  if (!res.ok) {
    return { provider: 'openalex', status: res.status, url: res.url, hits: [] };
  }

  const rows = Array.isArray(res.payload?.results) ? res.payload.results : [];
  const hits = [];
  for (const row of rows) {
    if (!row || typeof row.title !== 'string' || !row.title.trim() || row.is_retracted === true) continue;
    const doi = normalizeDoi(row.doi ?? row.ids?.doi);
    const pmid = normalizePmid(row.ids?.pmid);
    const pmcid = normalizePmcid(row.ids?.pmcid);
    const arxiv = normalizeArxiv(row.ids?.arxiv);
    const abstract = reconstructOpenAlexAbstract(row.abstract_inverted_index);
    const fulltextUrls = extractOpenAlexOaUrls(row);
    const workUrl = typeof row.id === 'string' && isSafePublicUrl(row.id) ? row.id : '';
    hits.push(normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(abstract.length < 80 ? { metadata_only: true } : {}),
      open_access: Boolean(row.open_access?.is_oa || fulltextUrls.length || pmcid),
      title: row.title,
      authors: (Array.isArray(row.authorships) ? row.authorships : []).map(a => a?.author?.display_name).filter(Boolean),
      year: row.publication_year,
      venue: row.primary_location?.source?.display_name ?? null,
      identifiers: { doi, pmid, pmcid, arxiv },
      canonical_url: doi ? `https://doi.org/${doi}` : workUrl,
      fulltext_urls: fulltextUrls,
      summary: abstract.length >= 80 ? abstract : '',
      structured_fields: {
        ...(row.type === 'preprint' || preprintServer ? preprintFields(preprintServer || row.primary_location?.source?.display_name) : {}),
        openalex_id: row.id ?? null,
        cited_by_count: Number.isInteger(row.cited_by_count) ? row.cited_by_count : null,
      },
      sources_matched: ['openalex'],
    }));
  }
  return { provider: 'openalex', status: 'completed', url: res.url, hits };
}

export function isSupplementaryComponentHit({ doi, title, type } = {}) {
  const normType = String(type ?? '').trim().toLowerCase();
  if (['component', 'peer-review', 'grant'].includes(normType)) return true;
  const cleanDoi = String(doi ?? '').trim();
  if (/\/(?:supp|suppl|fig|table)[-_]?\d+(?:\.\d+)?$/i.test(cleanDoi) || /^10\.7554\/elife\.\d+\.\d{3}$/i.test(cleanDoi)) {
    return true;
  }
  const cleanTitle = String(title ?? '').trim();
  if (/^(?:supplemental|supplementary)\s+(?:information|material|materials|data|file|files|figure|table|appendix)\b/i.test(cleanTitle)
      || /^figure\s+\d+\s*[—–-]\s*figure\s+supplement\b/i.test(cleanTitle)
      || /^(?:additional\s+file|multimedia\s+component)\s+\d+\b/i.test(cleanTitle)) {
    return true;
  }
  return false;
}

function parseCrossrefItem(item) {
  if (!item || typeof item !== 'object') return null;
  const doi = normalizeDoi(item.DOI);
  const title = Array.isArray(item.title) ? item.title[0] : item.title;
  if (!doi || typeof title !== 'string' || !title.trim()) return null;
  if (isSupplementaryComponentHit({ doi, title, type: item.type })) return null;
  const authors = (Array.isArray(item.author) ? item.author : [])
    .map(a => [a?.given, a?.family].filter(Boolean).join(' ') || a?.name || '')
    .filter(Boolean);
  const year = item.issued?.['date-parts']?.[0]?.[0] ?? item.published?.['date-parts']?.[0]?.[0] ?? null;
  const venue = Array.isArray(item['container-title']) ? item['container-title'][0] : item['container-title'];
  const abstract = typeof item.abstract === 'string' ? stripXmlTags(item.abstract) : '';
  const fulltextUrls = [];
  for (const l of (Array.isArray(item.link) ? item.link : [])) {
    if (!l?.URL || !isSafePublicUrl(l.URL)) continue;
    const ct = String(l['content-type'] ?? '');
    if (/api\.elsevier\.com|tdm\.wiley\.com/i.test(l.URL)) continue;
    if (/pdf|html|unspecified/i.test(ct) || !ct) {
      fulltextUrls.push({
        format: /pdf/i.test(ct) || /\.pdf(?:$|[?#])/i.test(l.URL) ? 'pdf' : 'landing',
        url: l.URL,
        source: 'crossref',
      });
    }
    if (fulltextUrls.length >= 3) break;
  }
  const primaryResUrl = item.resource?.primary?.URL;
  if (typeof primaryResUrl === 'string' && isSafePublicUrl(primaryResUrl) && !/^https?:\/\/(?:dx\.)?doi\.org\//i.test(primaryResUrl)) {
    fulltextUrls.push({ format: 'landing', url: primaryResUrl, source: 'crossref' });
  }
  const isRetracted = Boolean(
    (Array.isArray(item['update-by']) && item['update-by'].some(u => /retract/i.test(String(u?.type ?? ''))))
    || item.relation?.['is-retracted-by']?.length
    || /^\s*RETRACTED\s*:\s+/i.test(title),
  );
  const hit = normalizeCanonicalHit({
    kind: 'scholarly_work',
    acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
    citable: true,
    ...(abstract.length < 80 ? { metadata_only: true } : {}),
    title,
    authors,
    year,
    venue: venue ?? null,
    identifiers: { doi },
    canonical_url: `https://doi.org/${doi}`,
    fulltext_urls: fulltextUrls.slice(0, 4),
    summary: abstract.length >= 80 ? abstract : '',
    structured_fields: { ...(item.type === 'posted-content' && (item.subtype === 'preprint' || ['bioRxiv', 'medRxiv'].includes(item['group-title'])) ? preprintFields(item['group-title']) : {}), ...(isRetracted ? { is_retracted: true } : {}), type: item.type ?? null, language: item.language ?? null,
      related_versions: Object.entries(item.relation ?? {}).filter(([kind]) => /translation|version|preprint/i.test(kind))
        .flatMap(([kind, entries]) => (Array.isArray(entries) ? entries : []).map(entry => ({ kind, doi: normalizeDoi(entry.id) })))
        .filter(entry => entry.doi).slice(0, 8) },
    sources_matched: ['crossref'],
  });
  return isRetracted ? { ...hit, retracted: true } : hit;
}

async function adapterCrossref(query, { from, to, exactTitle, limit = 6, contactEmail = '', signal, request, timeoutMs }) {
  const filters = [
    from ? `from-pub-date:${from}` : null,
    to ? `until-pub-date:${to}` : null,
  ].filter(Boolean).join(',');
  const mailto = politeContactEmail(contactEmail);
  const url = new URL('https://api.crossref.org/works');
  url.search = new URLSearchParams({
    [exactTitle ? 'query.bibliographic' : 'query']: query,
    rows: String(Math.min(10, Math.max(2, limit))),
    select: 'DOI,title,author,issued,container-title,abstract,URL,type,link,resource,relation',
    ...(mailto ? { mailto } : {}),
    ...(filters ? { filter: filters } : {}),
  });
  const res = await guardedJsonOrTextFetch('crossref', url.href, { signal, request, timeoutMs });
  if (!res.ok) return { provider: 'crossref', status: res.status, url: res.url, hits: [] };
  const items = Array.isArray(res.payload?.message?.items) ? res.payload.message.items : [];
  return {
    provider: 'crossref',
    status: 'completed',
    url: res.url,
    hits: items.map(parseCrossrefItem).filter(Boolean),
  };
}

const SIMPLE_BATCH_DOI_RE = /^[a-z0-9./_-]+$/i;

function chunkRegularDois(dois, { maxCount = 20, maxEncodedChars = 1500, itemOverhead = 18 } = {}) {
  const batches = [];
  let cur = [];
  let curLen = 0;
  for (const d of dois) {
    const est = encodeURIComponent(d).length + itemOverhead;
    if (cur.length >= maxCount || (cur.length > 0 && curLen + est > maxEncodedChars)) {
      batches.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(d);
    curLen += est;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

function parseOpenAlexWorkRow(row, { includeRetracted = false } = {}) {
  if (!row || typeof row.title !== 'string' || !row.title.trim()) return null;
  if (row.is_retracted === true && !includeRetracted) return null;
  const doi = normalizeDoi(row.doi ?? row.ids?.doi);
  if (!doi) return null;
  const pmid = normalizePmid(row.ids?.pmid);
  const pmcid = normalizePmcid(row.ids?.pmcid);
  const arxiv = normalizeArxiv(row.ids?.arxiv);
  const abstract = reconstructOpenAlexAbstract(row.abstract_inverted_index);
  const fulltextUrls = extractOpenAlexOaUrls(row);
  const hit = normalizeCanonicalHit({
    kind: 'scholarly_work',
    acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
    citable: true,
    ...(abstract.length < 80 ? { metadata_only: true } : {}),
    open_access: Boolean(row.open_access?.is_oa || fulltextUrls.length || pmcid),
    title: row.title,
    authors: (Array.isArray(row.authorships) ? row.authorships : []).map(a => a?.author?.display_name).filter(Boolean),
    year: row.publication_year,
    venue: row.primary_location?.source?.display_name ?? null,
    identifiers: { doi, pmid, pmcid, arxiv },
    canonical_url: `https://doi.org/${doi}`,
    fulltext_urls: fulltextUrls,
    summary: abstract.length >= 80 ? abstract : '',
    structured_fields: {
      ...(row.type === 'preprint' ? preprintFields(row.primary_location?.source?.display_name) : {}),
      ...(row.is_retracted === true ? { is_retracted: true } : {}),
      openalex_id: row.id ?? null,
      cited_by_count: Number.isInteger(row.cited_by_count) ? row.cited_by_count : null,
    },
    sources_matched: ['openalex'],
  });
  return row.is_retracted === true ? { ...hit, retracted: true } : hit;
}

async function lookupCrossrefDois(dois, { signal, earlyExitSignal = null, request, timeoutMs = 7500, contactEmail = '', maxDois = 25, batchSize = 20 } = {}) {
  const uniqueDois = [...new Set(dois.map(normalizeDoi).filter(Boolean))].slice(0, maxDois);
  if (!uniqueDois.length) return [];
  const mailto = politeContactEmail(contactEmail);
  const regular = uniqueDois.filter(d => SIMPLE_BATCH_DOI_RE.test(d));
  const special = uniqueDois.filter(d => !SIMPLE_BATCH_DOI_RE.test(d));
  const hits = [];

  const fetchSingle = async doi => {
    const singleUrl = new URL(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
    if (mailto) singleUrl.search = new URLSearchParams({ mailto });
    const res = await guardedJsonOrTextFetch('crossref', singleUrl.href, {
      signal,
      earlyExitSignal,
      request,
      timeoutMs,
    });
    if (!res.ok || !res.payload?.message) return null;
    return parseCrossrefItem(res.payload.message);
  };

  const batches = chunkRegularDois(regular, { maxCount: batchSize, maxEncodedChars: 1400, itemOverhead: 6 });
  const batchPromises = batches.map(async batch => {
    const url = new URL('https://api.crossref.org/works');
    url.search = new URLSearchParams({
      filter: batch.map(d => `doi:${d}`).join(','),
      rows: String(Math.min(50, batch.length * 2)),
      ...(mailto ? { mailto } : {}),
    });
    const batchRes = await guardedJsonOrTextFetch('crossref', url.href, { signal, earlyExitSignal, request, timeoutMs });
    if (batchRes.ok && Array.isArray(batchRes.payload?.message?.items) && batchRes.payload.message.items.length > 0) {
      return batchRes.payload.message.items.map(parseCrossrefItem).filter(Boolean);
    }
    if (batch.length <= 8 && !signal?.aborted && !earlyExitSignal?.aborted && batchRes.status !== 'early_exit_cancelled') {
      const settled = await Promise.allSettled(batch.map(fetchSingle));
      return settled.filter(s => s.status === 'fulfilled' && s.value).map(s => s.value);
    }
    return [];
  });
  const runSpecialSequentially = async () => {
    const out = [];
    for (let i = 0; i < special.length; i++) {
      if (signal?.aborted || earlyExitSignal?.aborted) break;
      const item = await fetchSingle(special[i]);
      if (item) out.push(item);
    }
    return out;
  };
  const settledAll = await Promise.allSettled([...batchPromises, ...(special.length ? [runSpecialSequentially()] : [])]);
  for (const s of settledAll) {
    if (s.status !== 'fulfilled' || !s.value) continue;
    if (Array.isArray(s.value)) hits.push(...s.value);
    else hits.push(s.value);
  }
  return hits;
}

async function lookupOpenAlexDois(dois, { openalexApiKey = '', signal, earlyExitSignal = null, request, timeoutMs = 7500, contactEmail = '', includeRetracted = false, maxDois = 25, batchSize = 20 } = {}) {
  const uniqueDois = [...new Set(dois.map(normalizeDoi).filter(Boolean))].slice(0, maxDois);
  if (!uniqueDois.length) return [];
  const select = 'id,doi,ids,title,publication_date,publication_year,type,authorships,primary_location,open_access,best_oa_location,locations,abstract_inverted_index,is_retracted,cited_by_count';
  const mailto = politeContactEmail(contactEmail);
  const regular = uniqueDois.filter(d => SIMPLE_BATCH_DOI_RE.test(d));
  const special = uniqueDois.filter(d => !SIMPLE_BATCH_DOI_RE.test(d));
  const hits = [];

  const batches = chunkRegularDois(regular, { maxCount: batchSize, maxEncodedChars: 1500, itemOverhead: 20 });
  const batchPromises = batches.map(async batch => {
    const filterVal = batch.map(d => `https://doi.org/${d}`).join('|');
    const url = new URL('https://api.openalex.org/works');
    url.search = new URLSearchParams({
      filter: `doi:${filterVal}`,
      per_page: String(Math.min(50, batch.length * 2)),
      select,
      ...(mailto ? { mailto } : {}),
    });
    const res = await fetchOpenAlexWithKeylessFallback('openalex_lookup', url.href, {
      openalexApiKey,
      signal,
      earlyExitSignal,
      request,
      timeoutMs,
    });
    if (!res.ok || !Array.isArray(res.payload?.results)) return [];
    return res.payload.results.map(row => parseOpenAlexWorkRow(row, { includeRetracted })).filter(Boolean);
  });

  const specialPromises = special.map(async doi => {
    const url = new URL(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`);
    url.search = new URLSearchParams({
      select,
      ...(mailto ? { mailto } : {}),
    });
    const res = await fetchOpenAlexWithKeylessFallback('openalex_lookup', url.href, {
      openalexApiKey,
      signal,
      earlyExitSignal,
      request,
      timeoutMs,
    });
    if (!res.ok || !res.payload || typeof res.payload !== 'object') return null;
    return parseOpenAlexWorkRow(res.payload, { includeRetracted });
  });

  const settledAll = await Promise.allSettled([...batchPromises, ...specialPromises]);
  for (const s of settledAll) {
    if (s.status !== 'fulfilled' || !s.value) continue;
    if (Array.isArray(s.value)) hits.push(...s.value);
    else hits.push(s.value);
  }
  return hits;
}

async function lookupEuropePmcDois(dois, { signal, request, timeoutMs = 6000 }) {
  const uniqueDois = [...new Set(dois.map(normalizeDoi).filter(Boolean))].slice(0, 6);
  if (!uniqueDois.length) return [];
  const clauses = uniqueDois.map(d => `DOI:"${d}"`).join(' OR ');
  const r = await adapterEuropePmc(clauses, { limit: uniqueDois.length, signal, request, timeoutMs });
  return r.hits ?? [];
}

export async function lookupSemanticScholarDois(dois, { s2ApiKey = '', signal, request = fetch, timeoutMs = 6000 } = {}) {
  const key = pickPooledApiKey('s2', s2ApiKey) ?? '';
  if (!key) return [];
  const uniqueDois = [...new Set((Array.isArray(dois) ? dois : []).map(normalizeDoi).filter(Boolean))].slice(0, 20);
  if (!uniqueDois.length) return [];
  const endpoint = 'https://api.semanticscholar.org/graph/v1/paper/batch?fields=title,year,authors,venue,externalIds,openAccessPdf,abstract,citationCount';
  const res = await guardedJsonOrTextFetch('s2', endpoint, {
    method: 'POST',
    signal,
    request,
    timeoutMs: Math.min(8000, Math.max(1000, timeoutMs)),
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
    },
    body: JSON.stringify({ ids: uniqueDois.map(d => `DOI:${d}`) }),
  });
  if (!res.ok) {
    if ([401, 402, 403].includes(res.http_status)) {
      markPooledKeyCooldown('s2', key, 0, { openCircuit: true });
    } else if (res.http_status === 429) {
      markPooledKeyCooldown('s2', key, 45000);
    }
    return [];
  }
  if (!Array.isArray(res.payload)) return [];
  const hits = [];
  for (let i = 0; i < res.payload.length; i++) {
    const row = res.payload[i];
    if (!row || typeof row !== 'object' || typeof row.title !== 'string' || !row.title.trim()) continue;
    const ext = row.externalIds && typeof row.externalIds === 'object' ? row.externalIds : {};
    const doi = normalizeDoi(ext.DOI ?? uniqueDois[i]);
    if (!doi) continue;
    const pmid = normalizePmid(ext.PubMed);
    const rawPmc = ext.PubMedCentral ? String(ext.PubMedCentral).trim() : '';
    const pmcid = normalizePmcid(rawPmc ? (rawPmc.toUpperCase().startsWith('PMC') ? rawPmc : `PMC${rawPmc}`) : null);
    const arxiv = normalizeArxiv(ext.ArXiv);
    const abstract = typeof row.abstract === 'string' ? row.abstract.trim() : '';
    const rawOaUrl = typeof row.openAccessPdf?.url === 'string' && isSafePublicUrl(row.openAccessPdf.url)
      ? sanitizeDiagnosticUrl(row.openAccessPdf.url.trim())
      : null;
    const fulltextUrls = rawOaUrl
      ? [{ format: /\.pdf(?:$|[?#])/i.test(rawOaUrl) ? 'pdf' : 'landing', url: rawOaUrl, source: 's2' }]
      : [];
    const authors = (Array.isArray(row.authors) ? row.authors : [])
      .map(a => (typeof a === 'string' ? a : a?.name))
      .filter(Boolean);
    hits.push(normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(abstract.length < 80 ? { metadata_only: true } : {}),
      open_access: Boolean(rawOaUrl || pmcid),
      title: row.title,
      authors,
      year: parseYear(row.year),
      venue: typeof row.venue === 'string' && row.venue.trim() ? row.venue.trim() : null,
      identifiers: { doi, pmid, pmcid, arxiv },
      canonical_url: `https://doi.org/${doi}`,
      fulltext_urls: fulltextUrls,
      summary: abstract.length >= 80 ? abstract : '',
      structured_fields: {
        citation_count: Number.isInteger(row.citationCount) ? row.citationCount : null,
      },
      sources_matched: ['s2'],
    }));
  }
  return hits;
}

export function parseArxivAtomEntries(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.includes('<entry>')) return [];
  const hits = [];
  for (const match of xmlText.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entry = match[1];
    const idRaw = stripXmlTags(/<id>([\s\S]*?)<\/id>/.exec(entry)?.[1] ?? '');
    const arxiv = normalizeArxiv(idRaw);
    const title = stripXmlTags(/<title>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? '');
    if (!arxiv || !title) continue;
    const summary = stripXmlTags(/<summary>([\s\S]*?)<\/summary>/.exec(entry)?.[1] ?? '');
    const doi = normalizeDoi(/<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/i.exec(entry)?.[1]);
    const published = stripXmlTags(/<published>([\s\S]*?)<\/published>/.exec(entry)?.[1] ?? '');
    const journalRef = stripXmlTags(/<arxiv:journal_ref[^>]*>([\s\S]*?)<\/arxiv:journal_ref>/i.exec(entry)?.[1] ?? '');
    const authors = [...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)]
      .map(m => stripXmlTags(m[1]))
      .filter(Boolean);

    hits.push(normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: summary.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(summary.length < 80 ? { metadata_only: true } : {}),
      title,
      authors,
      year: parseYear(published),
      venue: journalRef || 'arXiv',
      identifiers: { doi, arxiv },
      canonical_url: doi ? `https://doi.org/${doi}` : `https://arxiv.org/abs/${arxiv}`,
      fulltext_urls: [
        { format: 'html', url: `https://ar5iv.labs.arxiv.org/html/${arxiv}`, source: 'ar5iv' },
        { format: 'pdf', url: `https://arxiv.org/pdf/${arxiv}.pdf`, source: 'arxiv' },
      ],
      summary: summary.length >= 80 ? summary : '',
      sources_matched: ['arxiv'],
    }));
  }
  return hits;
}

async function adapterArxiv(query, { limit = 6, signal, request, timeoutMs }) {
  const cleanTerms = query.replace(/["()]/g, ' ').trim().split(/\s+/).slice(0, 8).join(' AND ');
  const url = new URL('https://export.arxiv.org/api/query');
  url.search = new URLSearchParams({
    search_query: `all:${cleanTerms || query}`,
    start: '0',
    max_results: String(Math.min(8, Math.max(2, limit))),
  });
  const res = await guardedJsonOrTextFetch('arxiv', url.href, { signal, request, timeoutMs, parseJson: false });
  if (!res.ok) return { provider: 'arxiv', status: res.status, url: res.url, hits: [] };
  const hits = parseArxivAtomEntries(res.text);
  return { provider: 'arxiv', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}

function sanitizeClinicalTrialsEssieQuery(rawQuery) {
  const raw = String(rawQuery ?? '');
  const ncts = [...new Set((raw.match(/\bNCT\d{8}\b/gi) ?? []).map(s => s.toUpperCase()))];
  const withoutNct = raw.replace(/\bNCT\d{8}\b/gi, ' ');
  const cleaned = withoutNct
    .replace(/[()[\]{}:/\\?"'`~^!*<>|;=&+,]+/g, ' ')
    .replace(/\b(?:AND|OR|NOT)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  return { ncts, term: cleaned };
}

async function adapterClinicalTrials(query, { limit = 5, signal, request, timeoutMs }) {
  const { ncts, term } = sanitizeClinicalTrialsEssieQuery(query);
  if (!ncts.length && !term) {
    return { provider: 'clinicaltrials_v2', status: 'empty', url: 'https://clinicaltrials.gov/api/v2/studies', hits: [] };
  }
  const url = new URL('https://clinicaltrials.gov/api/v2/studies');
  url.search = new URLSearchParams({
    ...(ncts.length ? { 'filter.ids': ncts.slice(0, 10).join(',') } : {}),
    ...(!ncts.length && term ? { 'query.term': term } : {}),
    pageSize: String(Math.min(8, Math.max(2, limit))),
    format: 'json',
  });
  const res = await guardedJsonOrTextFetch('clinicaltrials_v2', url.href, { signal, request, timeoutMs });
  if (!res.ok) return { provider: 'clinicaltrials_v2', status: res.status, url: res.url, hits: [] };

  const studies = Array.isArray(res.payload?.studies) ? res.payload.studies : [];
  const hits = studies.map(item => {
    const p = item?.protocolSection;
    const nct = normalizeNct(p?.identificationModule?.nctId);
    const title = p?.identificationModule?.officialTitle ?? p?.identificationModule?.briefTitle;
    if (!nct || typeof title !== 'string' || !title.trim()) return null;
    const summary = p?.descriptionModule?.briefSummary ?? '';
    const startDate = p?.statusModule?.startDateStruct?.date ?? '';
    const sponsor = p?.sponsorCollaboratorsModule?.leadSponsor?.name ?? null;
    const phases = Array.isArray(p?.designModule?.phases) ? p.designModule.phases : [];
    const conditions = Array.isArray(p?.conditionsModule?.conditions) ? p.conditionsModule.conditions.slice(0, 8) : [];
    const interventions = (Array.isArray(p?.armsInterventionsModule?.interventions) ? p.armsInterventionsModule.interventions : [])
      .map(iv => iv?.name)
      .filter(Boolean)
      .slice(0, 8);

    return normalizeCanonicalHit({
      kind: 'clinical_trial',
      acquisition_level: 'structured_registry',
      citable: true,
      title,
      authors: sponsor ? [sponsor] : ['ClinicalTrials.gov'],
      year: parseYear(startDate) ?? parseYear(p?.statusModule?.lastUpdatePostDateStruct?.date) ?? 2026,
      venue: 'ClinicalTrials.gov',
      identifiers: { nct },
      canonical_url: `https://clinicaltrials.gov/study/${nct}`,
      summary,
      structured_fields: {
        nct_id: nct,
        overall_status: p?.statusModule?.overallStatus ?? null,
        phases,
        conditions,
        interventions,
        enrollment: p?.designModule?.enrollmentInfo?.count ?? null,
      },
      sources_matched: ['clinicaltrials_v2'],
    });
  }).filter(Boolean);
  return { provider: 'clinicaltrials_v2', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}


export {
  reconstructOpenAlexAbstract,
  extractOpenAlexOaUrls,
  fetchOpenAlexWithKeylessFallback,
  adapterOpenAlex,
  adapterCrossref,
  chunkRegularDois,
  lookupCrossrefDois,
  lookupOpenAlexDois,
  lookupEuropePmcDois,
  adapterArxiv,
  adapterClinicalTrials,
};
