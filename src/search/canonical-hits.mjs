import { createHash } from 'node:crypto';
import {
  SYNTHETIC_DOI_URL_RE,
  isSyntheticDoi,
  isWikipediaOrBlockedSource,
  normalizeArxiv,
  normalizeComparableUrl,
  normalizeDoi,
  normalizeNct,
  normalizePmcid,
  normalizePmid,
  parseYear,
  sanitizeDiagnosticUrl,
  stripXmlTags,
} from './federated-transport.mjs';
import { isNoiseOrBlockedDomain, isSafePublicUrl } from './parallel-mcp.mjs';
import { ACQUISITION_CLAIM_SCOPE, normalizeHitClaimScope } from './retrieval-plan.mjs';

export function normalizeCanonicalHit(partial = {}, fallbackIndex = 1) {
  const doi = normalizeDoi(partial.identifiers?.doi ?? partial.doi);
  const pmid = normalizePmid(partial.identifiers?.pmid ?? partial.pmid);
  const pmcid = normalizePmcid(partial.identifiers?.pmcid ?? partial.pmcid);
  const arxiv = normalizeArxiv(partial.identifiers?.arxiv ?? partial.arxiv);
  const nct = normalizeNct(partial.identifiers?.nct ?? partial.nct);

  const kind = [
    'scholarly_work',
    'methodology_anchor',
    'clinical_trial',
    'chemical_compound',
    'standard_or_policy',
    'patent',
    'web_discovery',
  ].includes(partial.kind)
    ? partial.kind
    : 'scholarly_work';

  const summary = typeof partial.summary === 'string'
    ? partial.summary.replace(/\s+/g, ' ').trim().slice(0, 4800)
    : '';

  let acquisitionLevel = partial.acquisition_level;
  if (!Object.hasOwn(ACQUISITION_CLAIM_SCOPE, acquisitionLevel)) {
    if (kind === 'web_discovery') acquisitionLevel = 'discovery_only';
    else if (kind === 'clinical_trial' || kind === 'chemical_compound') acquisitionLevel = 'structured_registry';
    else acquisitionLevel = summary.length >= 80 ? 'bibliographic_abstract' : 'bibliographic_metadata';
  }
  if (kind === 'web_discovery') {
    acquisitionLevel = 'discovery_only';
  }

  let canonicalUrl = '';
  if (acquisitionLevel !== 'discovery_only') {
    if (doi) canonicalUrl = `https://doi.org/${doi}`;
    else if (pmid) canonicalUrl = `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
    else if (arxiv) canonicalUrl = `https://arxiv.org/abs/${arxiv}`;
    else if (nct) canonicalUrl = `https://clinicaltrials.gov/study/${nct}`;
  }
  if (!canonicalUrl && typeof partial.canonical_url === 'string' && isSafePublicUrl(partial.canonical_url)) {
    const sanitized = sanitizeDiagnosticUrl(partial.canonical_url.trim());
    if (!isWikipediaOrBlockedSource(sanitized) && !SYNTHETIC_DOI_URL_RE.test(sanitized)) {
      canonicalUrl = sanitized;
    }
  }
  if (!canonicalUrl && doi) canonicalUrl = `https://doi.org/${doi}`;
  if (!canonicalUrl && pmid) canonicalUrl = `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;
  if (!canonicalUrl && arxiv) canonicalUrl = `https://arxiv.org/abs/${arxiv}`;
  if (!canonicalUrl && nct) canonicalUrl = `https://clinicaltrials.gov/study/${nct}`;

  const fulltextMap = new Map();
  const pushFulltext = (format, url, source) => {
    if (!url || !isSafePublicUrl(url) || isWikipediaOrBlockedSource(url) || SYNTHETIC_DOI_URL_RE.test(url.trim())) return;
    const clean = sanitizeDiagnosticUrl(url.trim());
    if (!fulltextMap.has(clean)) {
      fulltextMap.set(clean, {
        format: typeof format === 'string' && format.trim() ? format.trim().toLowerCase() : 'landing',
        url: clean,
        source: typeof source === 'string' && source.trim() ? source.trim() : 'unknown',
      });
    }
  };

  for (const ft of Array.isArray(partial.fulltext_urls) ? partial.fulltext_urls : []) {
    if (ft && typeof ft === 'object') pushFulltext(ft.format, ft.url, ft.source);
  }
  if (arxiv) {
    pushFulltext('html', `https://ar5iv.labs.arxiv.org/html/${arxiv}`, 'ar5iv');
    pushFulltext('pdf', `https://arxiv.org/pdf/${arxiv}.pdf`, 'arxiv');
  }
  if (pmcid && partial.open_access === true) {
    pushFulltext('xml', `https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`, 'europe_pmc');
    pushFulltext('html', `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`, 'pmc');
  }

  const authors = [...new Set(
    (Array.isArray(partial.authors) ? partial.authors : [])
      .filter(a => typeof a === 'string' && a.trim())
      .map(a => a.replace(/\s+/g, ' ').trim().slice(0, 180)),
  )].slice(0, 20);

  const title = typeof partial.title === 'string' && partial.title.trim()
    ? stripXmlTags(partial.title).slice(0, 800)
    : '';

  const year = parseYear(partial.year);
  const venue = typeof partial.venue === 'string' && partial.venue.trim()
    ? stripXmlTags(partial.venue).slice(0, 400)
    : null;

  const sourcesMatched = [...new Set(
    (Array.isArray(partial.sources_matched) ? partial.sources_matched : [])
      .filter(s => typeof s === 'string' && s.trim()),
  )];

  const wasMetadataScopeDemoted = acquisitionLevel === 'bibliographic_metadata'
    && partial.evidence_scope === 'metadata_only_do_not_cite_claims';
  const citable = Boolean(
    acquisitionLevel !== 'discovery_only' &&
    (partial.citable !== false || wasMetadataScopeDemoted) &&
    title &&
    canonicalUrl &&
    !isWikipediaOrBlockedSource(canonicalUrl) &&
    !SYNTHETIC_DOI_URL_RE.test(canonicalUrl),
  );

  const idSeed = doi || pmid || arxiv || nct || canonicalUrl || `${title}|${fallbackIndex}`;
  const hitId = typeof partial.hit_id === 'string' && partial.hit_id.trim()
    ? partial.hit_id.trim()
    : 'hit_' + createHash('sha256').update(idSeed).digest('hex').slice(0, 12);

  const evidenceScope = !citable
    ? 'discovery_only_do_not_cite'
    : acquisitionLevel === 'bibliographic_abstract'
      ? 'abstract_only'
      : acquisitionLevel === 'structured_registry'
        ? 'structured_registry_only'
        : acquisitionLevel === 'bibliographic_metadata'
          ? 'metadata_only_do_not_cite_claims'
          : 'discovery_only_do_not_cite';

  const fulltextList = [...fulltextMap.values()];
  const pickOaFetchUrl = () => {
    const htmlPref = fulltextList.find(u => /^(?:https?:\/\/)/i.test(u.url) && u.format === 'html' && !/\.pdf(?:$|[?#])/i.test(u.url));
    if (htmlPref) return htmlPref.url;
    const domainPref = fulltextList.find(u => /(?:pmc\.ncbi\.nlm\.nih\.gov|europepmc\.org\/articles|ar5iv\.labs\.arxiv\.org|arxiv\.org\/html|mdpi\.com|frontiersin\.org|biomedcentral\.com|plos\.org|elifesciences\.org|rfc-editor\.org)/i.test(u.url) && !/\.pdf(?:$|[?#])/i.test(u.url));
    if (domainPref) return domainPref.url;
    const anyNonPdf = fulltextList.find(u => !/\.pdf(?:$|[?#])/i.test(u.url));
    return anyNonPdf?.url ?? fulltextList[0]?.url ?? null;
  };
  const oaFetchUrl = pickOaFetchUrl();

  return normalizeHitClaimScope({
    hit_id: hitId,
    kind,
    acquisition_level: acquisitionLevel,
    evidence_scope: evidenceScope,
    citable,
    title,
    authors,
    year,
    venue,
    identifiers: { doi, pmid, pmcid, arxiv, nct },
    canonical_url: canonicalUrl,
    ...(oaFetchUrl ? { oa_fetch_url: oaFetchUrl } : {}),
    fulltext_urls: fulltextList,
    summary,
    structured_fields: partial.structured_fields && typeof partial.structured_fields === 'object' && !Array.isArray(partial.structured_fields)
      ? partial.structured_fields
      : {},
    sources_matched: sourcesMatched,
    ...((partial.retracted === true || partial.structured_fields?.is_retracted === true) ? { retracted: true } : {}),
    ...(Number.isFinite(partial.upstream_relevance_score) ? { upstream_relevance_score: partial.upstream_relevance_score } : {}),
  });
}

const KIND_PRIORITY = {
  clinical_trial: 5,
  chemical_compound: 5,
  patent: 4,
  standard_or_policy: 4,
  scholarly_work: 3,
  methodology_anchor: 2,
  web_discovery: 1,
};

const LEVEL_PRIORITY = {
  bibliographic_abstract: 4,
  structured_registry: 3,
  bibliographic_metadata: 2,
  discovery_only: 1,
};

function identityKeysForHit(hit) {
  const keys = [];
  const { doi, pmid, pmcid, arxiv, nct } = hit.identifiers ?? {};
  if (doi) keys.push(`doi:${doi}`);
  if (pmid) keys.push(`pmid:${pmid}`);
  if (pmcid) keys.push(`pmcid:${pmcid}`);
  if (arxiv) keys.push(`arxiv:${arxiv}`);
  if (nct) keys.push(`nct:${nct}`);
  const normUrl = normalizeComparableUrl(hit.canonical_url);
  if (normUrl) keys.push(`url:${normUrl.toLowerCase()}`);
  return keys;
}

export function mergeCanonicalHits(rawHits = []) {
  const normalized = rawHits
    .map((h, idx) => normalizeCanonicalHit(h, idx + 1))
    .filter(h => h.title && h.canonical_url && !isWikipediaOrBlockedSource(h.canonical_url));

  if (normalized.length <= 1) return normalized;

  const parent = normalized.map((_, i) => i);
  const find = i => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const keyOwner = new Map();
  for (let i = 0; i < normalized.length; i++) {
    for (const key of identityKeysForHit(normalized[i])) {
      if (keyOwner.has(key)) union(keyOwner.get(key), i);
      else keyOwner.set(key, i);
    }
  }

  const groups = new Map();
  for (let i = 0; i < normalized.length; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(normalized[i]);
  }

  const mergedOut = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      mergedOut.push(group[0]);
      continue;
    }

    const verifiedMembers = group.filter(h => h.acquisition_level !== 'discovery_only');
    const pool = verifiedMembers.length > 0 ? verifiedMembers : group;

    const bestKindHit = [...pool].sort((a, b) => (KIND_PRIORITY[b.kind] ?? 0) - (KIND_PRIORITY[a.kind] ?? 0))[0];
    const bestLevelHit = [...pool].sort((a, b) => (LEVEL_PRIORITY[b.acquisition_level] ?? 0) - (LEVEL_PRIORITY[a.acquisition_level] ?? 0))[0];

    const crossrefHit = verifiedMembers.find(h => h.sources_matched.includes('crossref'));

    // Authors: prefer Crossref exact author list, then PubMed/OpenAlex with most authors
    const authors = (crossrefHit?.authors?.length ? crossrefHit.authors : null)
      ?? [...pool].sort((a, b) => b.authors.length - a.authors.length)[0]?.authors
      ?? [];

    // Venue & Year: prefer Crossref exact journal metadata, then verified
    const venue = crossrefHit?.venue
      ?? pool.find(h => h.venue)?.venue
      ?? null;
    const year = crossrefHit?.year
      ?? pool.find(h => h.year)?.year
      ?? null;

    // Title: prefer verified scholarly title over truncated web title
    const title = crossrefHit?.title
      || pool.find(h => h.title)?.title
      || group[0].title;

    // Summary: strictly take verified abstract/summary when verifiedMembers exist; never promote a web_discovery snippet into bibliographic_abstract!
    const bestVerifiedSummary = [...verifiedMembers]
      .map(h => h.summary)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)[0] ?? '';
    const summary = verifiedMembers.length > 0
      ? bestVerifiedSummary
      : [...group].map(h => h.summary).filter(Boolean).sort((a, b) => b.length - a.length)[0] ?? '';

    const identifiers = {
      doi: pool.find(h => h.identifiers.doi)?.identifiers.doi ?? group.find(h => h.identifiers.doi)?.identifiers.doi ?? null,
      pmid: pool.find(h => h.identifiers.pmid)?.identifiers.pmid ?? group.find(h => h.identifiers.pmid)?.identifiers.pmid ?? null,
      pmcid: pool.find(h => h.identifiers.pmcid)?.identifiers.pmcid ?? group.find(h => h.identifiers.pmcid)?.identifiers.pmcid ?? null,
      arxiv: pool.find(h => h.identifiers.arxiv)?.identifiers.arxiv ?? group.find(h => h.identifiers.arxiv)?.identifiers.arxiv ?? null,
      nct: pool.find(h => h.identifiers.nct)?.identifiers.nct ?? group.find(h => h.identifiers.nct)?.identifiers.nct ?? null,
    };

    const fulltextUrls = [
      ...group.flatMap(h => h.fulltext_urls),
      ...(verifiedMembers.length > 0
        ? group
            .map(h => h.canonical_url)
            .filter(u => u && !/^https?:\/\/(?:dx\.)?doi\.org\//i.test(u) && !isWikipediaOrBlockedSource(u))
            .map(url => ({ format: 'landing', url, source: 'publisher' }))
        : []),
    ];
    const sourcesMatched = [...new Set(group.flatMap(h => h.sources_matched))];
    const structuredFields = Object.assign({}, ...group.map(h => h.structured_fields));
    const upstreamScores = group.map(h => h.upstream_relevance_score).filter(Number.isFinite);
    const maxUpstreamScore = upstreamScores.length ? Math.max(...upstreamScores) : undefined;

    const effectiveLevel = bestLevelHit.acquisition_level;
    const hasMetadataCitableMember = group.some(
      h => h.acquisition_level === 'bibliographic_metadata' && h.evidence_scope === 'metadata_only_do_not_cite_claims',
    );

    mergedOut.push(normalizeCanonicalHit({
      kind: bestKindHit.kind,
      acquisition_level: effectiveLevel,
      citable: group.some(h => h.citable) || hasMetadataCitableMember,
      title,
      authors,
      year,
      venue,
      identifiers,
      canonical_url: pool[0].canonical_url,
      fulltext_urls: fulltextUrls,
      summary,
      structured_fields: structuredFields,
      sources_matched: sourcesMatched,
      ...(maxUpstreamScore !== undefined ? { upstream_relevance_score: maxUpstreamScore } : {}),
    }));
  }

  // Rank verified abstracts & methodology anchors first, then structured registries, then metadata, then discovery_only
  return mergedOut.sort((a, b) => {
    if (a.citable !== b.citable) return a.citable ? -1 : 1;
    const lp = (LEVEL_PRIORITY[b.acquisition_level] ?? 0) - (LEVEL_PRIORITY[a.acquisition_level] ?? 0);
    if (lp !== 0) return lp;
    return b.sources_matched.length - a.sources_matched.length;
  });
}


export { LEVEL_PRIORITY, identityKeysForHit };
