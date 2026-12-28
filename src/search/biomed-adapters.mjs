import {
  guardedJsonOrTextFetch,
  normalizeArxiv,
  normalizeDoi,
  normalizePmcid,
  normalizePmid,
  parseYear,
  politeContactEmail,
  preprintFields,
  stripXmlTags,
} from './federated-transport.mjs';
import { normalizeCanonicalHit } from './canonical-hits.mjs';
import { isSafePublicUrl } from './parallel-mcp.mjs';
import { RELEVANCE_STOPWORDS } from './retrieval-plan.mjs';

export function parsePubmedXmlArticles(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.includes('<PubmedArticle')) return [];
  const hits = [];
  for (const match of xmlText.matchAll(/<PubmedArticle\b[\s\S]*?<\/PubmedArticle>/g)) {
    const block = match[0];
    const pmid = normalizePmid(/<PMID\b[^>]*>(\d+)<\/PMID>/.exec(block)?.[1]);
    const title = stripXmlTags(/<ArticleTitle\b[^>]*>([\s\S]*?)<\/ArticleTitle>/.exec(block)?.[1] ?? '');
    if (!pmid || !title) continue;

    let doi = null;
    let pmcid = null;
    for (const idMatch of block.matchAll(/<ArticleId\s+IdType="([^"]+)"[^>]*>([\s\S]*?)<\/ArticleId>/gi)) {
      const kind = idMatch[1].toLowerCase();
      const val = stripXmlTags(idMatch[2]);
      if (kind === 'doi' && !doi) doi = normalizeDoi(val);
      if (kind === 'pmc' && !pmcid) pmcid = normalizePmcid(val.startsWith('PMC') ? val : `PMC${val}`);
    }

    const abstractParts = [];
    for (const abMatch of block.matchAll(/<AbstractText\b([^>]*)>([\s\S]*?)<\/AbstractText>/gi)) {
      const label = /\bLabel="([^"]+)"/i.exec(abMatch[1])?.[1];
      const text = stripXmlTags(abMatch[2]);
      if (text) abstractParts.push(label ? `${label}: ${text}` : text);
    }
    const abstract = abstractParts.join(' ');

    const authors = [];
    for (const auMatch of block.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/gi)) {
      const auBlock = auMatch[1];
      const last = stripXmlTags(/<LastName>([\s\S]*?)<\/LastName>/.exec(auBlock)?.[1] ?? '');
      const fore = stripXmlTags(/<ForeName>([\s\S]*?)<\/ForeName>/.exec(auBlock)?.[1] ?? '');
      const collective = stripXmlTags(/<CollectiveName>([\s\S]*?)<\/CollectiveName>/.exec(auBlock)?.[1] ?? '');
      const full = [fore, last].filter(Boolean).join(' ') || collective;
      if (full) authors.push(full);
    }

    const venue = stripXmlTags(/<Journal>[\s\S]*?<Title>([\s\S]*?)<\/Title>/.exec(block)?.[1] ?? '') || null;
    const year = parseYear(/<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/.exec(block)?.[1]
      ?? /<PubDate>[\s\S]*?<MedlineDate>([\s\S]*?)<\/MedlineDate>/.exec(block)?.[1]);

    hits.push(normalizeCanonicalHit({
      kind: 'scholarly_work',
      acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(abstract.length < 80 ? { metadata_only: true } : {}),
      title,
      authors,
      year,
      venue,
      identifiers: { doi, pmid, pmcid },
      canonical_url: doi ? `https://doi.org/${doi}` : `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      fulltext_urls: pmcid ? [{ format: 'html', url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`, source: 'pmc' }] : [],
      summary: abstract.length >= 80 ? abstract : '',
      sources_matched: ['ncbi_eutils'],
    }));
  }
  return hits;
}

const PUBMED_LOW_SPEC_RE = /^(?:range|linear|saturation|normalization|analysis|study|studies|changes|altered|expression|levels|effects|effect|using|versus)$/i;

export function compactPubmedQuery(query) {
  const raw = String(query ?? '').trim();
  if (!raw || /\b(?:AND|OR|NOT)\b|\[[A-Za-z]{2,}\]|"/u.test(raw)) return null;
  const allTokens = [];
  const seen = new Set();
  for (const m of raw.match(/[A-Za-z0-9α-ωΑ-Ωβμ-]{3,}/gu) ?? []) {
    const low = m.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    allTokens.push(m);
  }
  if (allTokens.length <= 5) return null;
  const kept = allTokens.filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()) && !PUBMED_LOW_SPEC_RE.test(t));
  const pool = kept.length >= 3 ? kept : allTokens.filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()));
  const acronyms = pool.filter(t => /^[A-Z0-9][A-Z0-9-]{1,}$/.test(t) || (/[A-Z]/.test(t) && /\d/.test(t)));
  const regular = pool.filter(t => !acronyms.includes(t));
  const compact = [...acronyms, ...regular].slice(0, 5).join(' ');
  return compact && compact.toLowerCase() !== raw.toLowerCase() ? compact : null;
}

async function adapterNcbiEutils(query, { from, to, ncbiApiKey, contactEmail: explicitContactEmail = '', limit = 6, pmids = [], signal, request, timeoutMs }) {
  const base = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
  let idList = [...new Set(pmids.map(normalizePmid).filter(Boolean))].slice(0, 8);
  let searchDiagUrl = '';

  const contactEmail = politeContactEmail(explicitContactEmail);
  if (!idList.length) {
    const runEsearch = async term => {
      const searchUrl = new URL(`${base}/esearch.fcgi`);
      searchUrl.search = new URLSearchParams({
        db: 'pubmed',
        term,
        retmax: String(Math.min(8, Math.max(2, limit))),
        retmode: 'json',
        sort: 'relevance',
        tool: 'bear_harness',
        ...(ncbiApiKey ? { api_key: ncbiApiKey } : {}),
        ...(contactEmail ? { email: contactEmail } : {}),
        ...(from ? { mindate: from.replaceAll('-', '/'), datetype: 'pdat' } : {}),
        ...(to ? { maxdate: to.replaceAll('-', '/'), datetype: 'pdat' } : {}),
      });
      return guardedJsonOrTextFetch('ncbi_eutils', searchUrl.href, {
        signal,
        request,
        timeoutMs,
        maxBucketWaitMs: 380,
      });
    };
    const esearch = await runEsearch(query);
    searchDiagUrl = esearch.url;
    if (!esearch.ok) return { provider: 'ncbi_eutils', status: esearch.status, url: esearch.url, hits: [] };
    idList = (esearch.payload?.esearchresult?.idlist ?? []).map(normalizePmid).filter(Boolean);
    if (!idList.length) {
      const relaxed = compactPubmedQuery(query);
      if (relaxed) {
        const fallbackSearch = await runEsearch(relaxed);
        searchDiagUrl = fallbackSearch.url || searchDiagUrl;
        if (fallbackSearch.ok) {
          idList = (fallbackSearch.payload?.esearchresult?.idlist ?? []).map(normalizePmid).filter(Boolean);
        }
      }
      if (!idList.length) return { provider: 'ncbi_eutils', status: 'empty', url: searchDiagUrl, hits: [] };
    }
  }

  const fetchUrl = new URL(`${base}/efetch.fcgi`);
  fetchUrl.search = new URLSearchParams({
    db: 'pubmed',
    id: idList.join(','),
    retmode: 'xml',
    tool: 'bear_harness',
    ...(ncbiApiKey ? { api_key: ncbiApiKey } : {}),
    ...(contactEmail ? { email: contactEmail } : {}),
  });
  const efetch = await guardedJsonOrTextFetch('ncbi_eutils', fetchUrl.href, {
    signal,
    request,
    timeoutMs,
    maxBucketWaitMs: 420,
    parseJson: false,
  });
  if (!efetch.ok) return { provider: 'ncbi_eutils', status: efetch.status, url: efetch.url, hits: [] };
  const hits = parsePubmedXmlArticles(efetch.text);
  return { provider: 'ncbi_eutils', status: hits.length ? 'completed' : 'empty', url: searchDiagUrl || efetch.url, hits };
}

async function adapterEuropePmc(query, { sourceFilter = null, preprintServer, from, to, limit = 5, signal, request, timeoutMs = 9000 }) {
  const fetchEpmcRows = async qText => {
    const filters = [sourceFilter, preprintServer && `SRC:PPR AND PUBLISHER:"${preprintServer}"`,
      preprintServer && (from || to) && `FIRST_PDATE:[${from || '*'} TO ${to || '*'}]`].filter(Boolean);
    const effectiveQuery = filters.length ? [...filters, qText].map(part => `(${part})`).join(' AND ') : qText;
    const url = new URL('https://www.ebi.ac.uk/europepmc/webservices/rest/search');
    url.search = new URLSearchParams({
      query: effectiveQuery,
      format: 'json',
      resultType: 'core',
      synonym: 'false',
      pageSize: String(Math.min(8, Math.max(2, limit))),
    });
    const res = await guardedJsonOrTextFetch('europe_pmc', url.href, {
      signal,
      request,
      timeoutMs: Math.min(9000, timeoutMs),
    });
    return {
      res,
      rows: res.ok && Array.isArray(res.payload?.resultList?.result) ? res.payload.resultList.result : [],
    };
  };

  let cleanedQuery = String(query ?? '').trim();
  if (sourceFilter === 'SRC:PAT') {
    cleanedQuery = cleanedQuery
      .replace(/\b(?:patent|patents|application|applications|prior\s+art)\b/gi, ' ')
      .replace(/专利/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || String(query ?? '').trim();
  }
  let { res, rows } = await fetchEpmcRows(cleanedQuery);
  if (!res.ok) return { provider: 'europe_pmc', status: res.status, url: res.url, hits: [] };

  if (rows.length === 0 && sourceFilter === 'SRC:PAT') {
    const stop = new Set(['based', 'with', 'from', 'into', 'using', 'composition', 'compositions', 'method', 'methods', 'process', 'prepare', 'preparation', 'water']);
    const asciiTerms = [...new Set(
      (cleanedQuery.match(/[A-Za-z][A-Za-z0-9-]{3,}/g) ?? [])
        .map(w => w.toLowerCase())
        .filter(w => !stop.has(w)),
    )]
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);
    if (asciiTerms.length >= 2) {
      const retry = await fetchEpmcRows(asciiTerms.join(' AND '));
      if (retry.res.ok && retry.rows.length > 0) {
        res = retry.res;
        rows = retry.rows;
      }
    }
  }
  const hits = rows.map(row => {
    if (!row || typeof row.title !== 'string' || !row.title.trim()) return null;
    const doi = normalizeDoi(row.doi);
    const pmid = normalizePmid(row.pmid ?? (row.source === 'MED' ? row.id : null));
    const pmcid = normalizePmcid(row.pmcid);
    const publisher = row.bookOrReportDetails?.publisher;
    if (preprintServer && (row.source !== 'PPR' || (publisher && publisher.toLowerCase() !== preprintServer.toLowerCase()))) return null;
    const isPatent = row.source === 'PAT' || sourceFilter === 'SRC:PAT';
    const abstract = typeof row.abstractText === 'string' ? stripXmlTags(row.abstractText) : '';
    const authors = (Array.isArray(row.authorList?.author) ? row.authorList.author : [])
      .map(a => a?.fullName ?? a?.collectiveName ?? '')
      .filter(Boolean);
    const epmcUrl = row.source && row.id
      ? `https://europepmc.org/article/${encodeURIComponent(row.source)}/${encodeURIComponent(row.id)}`
      : '';
    const fulltextUrls = [];
    const epmcFtList = Array.isArray(row.fullTextUrlList?.fullTextUrl) ? row.fullTextUrlList.fullTextUrl : [];
    for (const ft of epmcFtList) {
      if (!ft?.url || !isSafePublicUrl(ft.url)) continue;
      if (ft.availabilityCode !== 'OA' && !/free|open/i.test(String(ft.availability ?? ''))) continue;
      const docStyle = String(ft.documentStyle ?? '').toLowerCase();
      fulltextUrls.push({
        format: docStyle === 'pdf' ? 'pdf' : docStyle === 'xml' ? 'xml' : 'html',
        url: ft.url,
        source: 'europe_pmc',
      });
      if (fulltextUrls.length >= 3) break;
    }
    if (pmcid && !fulltextUrls.some(u => u.url.includes(pmcid))) {
      fulltextUrls.push({ format: 'xml', url: `https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`, source: 'europe_pmc' });
    }
    return normalizeCanonicalHit({
      kind: isPatent ? 'patent' : 'scholarly_work',
      acquisition_level: abstract.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata',
      citable: true,
      ...(abstract.length < 80 ? { metadata_only: true } : {}),
      open_access: row.isOpenAccess === 'Y' || Boolean(pmcid),
      title: row.title,
      authors,
      year: row.pubYear,
      venue: row.journalInfo?.journal?.title ?? row.journalTitle ?? (isPatent ? 'Patent Literature' : null),
      identifiers: { doi, pmid, pmcid },
      canonical_url: doi ? `https://doi.org/${doi}` : pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : epmcUrl,
      fulltext_urls: fulltextUrls,
      summary: abstract.length >= 80 ? abstract : '',
      structured_fields: isPatent ? { patent_id: row.id ?? null } : row.source === 'PPR' ? preprintFields(preprintServer || publisher) : {},
      sources_matched: ['europe_pmc'],
    });
  }).filter(Boolean);

  return { provider: 'europe_pmc', status: hits.length ? 'completed' : 'empty', url: res.url, hits };
}


export async function fetchPubmedAbstractsByPmids(pmids = [], {
  ncbiApiKey = process.env.NCBI_API_KEY?.trim() || '',
  contactEmail = '',
  signal,
  request = fetch,
  timeoutMs = 4500,
} = {}) {
  const unique = [...new Set((Array.isArray(pmids) ? pmids : []).map(normalizePmid).filter(Boolean))].slice(0, 25);
  if (!unique.length || signal?.aborted) return [];
  const resolvedEmail = politeContactEmail(contactEmail);
  const fetchUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi');
  fetchUrl.search = new URLSearchParams({
    db: 'pubmed',
    id: unique.join(','),
    retmode: 'xml',
    tool: 'bear_harness',
    ...(ncbiApiKey ? { api_key: ncbiApiKey } : {}),
    ...(resolvedEmail ? { email: resolvedEmail } : {}),
  });
  const res = await guardedJsonOrTextFetch('ncbi_eutils', fetchUrl.href, {
    signal,
    request,
    timeoutMs,
    maxBucketWaitMs: 1200,
    parseJson: false,
  });
  return res.ok ? parsePubmedXmlArticles(res.text) : [];
}

export { adapterNcbiEutils, adapterEuropePmc };
