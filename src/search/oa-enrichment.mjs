import {
  POLITE_USER_AGENT,
  guardedJsonOrTextFetch,
  normalizeArxiv,
  normalizeDoi,
  normalizePmcid,
  normalizePmid,
  politeContactEmail,
  safeReasonCode,
  sanitizeDiagnosticUrl,
  sanitizeOutputPayload,
  stripXmlTags,
} from './federated-transport.mjs';
import { normalizeCanonicalHit } from './canonical-hits.mjs';
import {
  adapterNcbiEutils,
  parsePubmedXmlArticles,
} from './biomed-adapters.mjs';
import {
  chunkRegularDois,
  fetchOpenAlexWithKeylessFallback,
  lookupCrossrefDois,
  lookupEuropePmcDois,
  lookupOpenAlexDois,
  lookupSemanticScholarDois,
  parseArxivAtomEntries,
  reconstructOpenAlexAbstract,
} from './open-adapters.mjs';
import { isNoiseOrBlockedDomain, isSafePublicUrl } from './parallel-mcp.mjs';
import { publicationWindow } from './public-literature.mjs';

export async function enrichOpenAccessLinks(doisOrHits, {
  signal,
  request = fetch,
  timeoutMs = 7000,
  openalexApiKey = process.env.OPENALEX_API_KEYS?.trim() || process.env.OPENALEX_API_KEY?.trim() || '',
  s2ApiKey = process.env.S2_API_KEYS?.trim() || process.env.S2_API_KEY?.trim() || '',
  contactEmail = '',
  allowedProviders = null,
} = {}) {
  const allowSet = Array.isArray(allowedProviders) ? new Set(allowedProviders) : null;
  const canUse = p => !allowSet || allowSet.has(p);
  if (!Array.isArray(doisOrHits) || !doisOrHits.length) {
    return { ok: true, status: 'empty', enriched_count: 0, links_by_doi: {}, results: [], diagnostics: [] };
  }
  const inputIsHits = typeof doisOrHits[0] === 'object' && doisOrHits[0] !== null;
  const rawDois = inputIsHits
    ? doisOrHits.map(h => h?.identifiers?.doi ?? h?.doi)
    : doisOrHits;
  const uniqueDois = [...new Set(rawDois.map(normalizeDoi).filter(Boolean))].slice(0, 16);

  const linksByDoi = {};
  const diagnostics = [];
  const pushLinksForDoi = (doi, extraUrls) => {
    if (!doi || !Array.isArray(extraUrls) || !extraUrls.length) return;
    const cur = linksByDoi[doi] ?? [];
    const seen = new Set(cur.map(u => u.url));
    for (const entry of extraUrls) {
      if (!entry?.url || seen.has(entry.url)) continue;
      seen.add(entry.url);
      cur.push(entry);
    }
    linksByDoi[doi] = cur;
  };

  // Tier 1: Paid OpenAlex batch DOI lookup (harvests locations + ids.pmcid/arxiv first when authorized)
  if (openalexApiKey && canUse('openalex') && uniqueDois.length && !signal?.aborted) {
    try {
      const oaHits = await lookupOpenAlexDois(uniqueDois, { openalexApiKey, contactEmail, signal, request, timeoutMs });
      for (const h of oaHits) {
        const d = h?.identifiers?.doi;
        if (d && Array.isArray(h.fulltext_urls) && h.fulltext_urls.length) {
          pushLinksForDoi(d, h.fulltext_urls);
        }
      }
      diagnostics.push({ provider: 'openalex_lookup', doi_count: uniqueDois.length, matched: oaHits.length });
    } catch {}
  }

  // Tier 2: Polite-email Unpaywall for DOIs still lacking a direct PDF link
  const unpaywallEmail = politeContactEmail(contactEmail);
  const doisNeedingUnpaywall = (!allowSet || allowSet.has('unpaywall'))
    ? uniqueDois.filter(d => !(linksByDoi[d] ?? []).some(u => u.format === 'pdf'))
    : [];
  for (let i = 0; unpaywallEmail && i < doisNeedingUnpaywall.length && !signal?.aborted; i += 4) {
    const batch = doisNeedingUnpaywall.slice(i, i + 4);
    const settled = await Promise.allSettled(batch.map(async doi => {
      const encoded = doi.split('/').map(encodeURIComponent).join('/');
      const url = `https://api.unpaywall.org/v2/${encoded}?email=${encodeURIComponent(unpaywallEmail)}`;
      const res = await guardedJsonOrTextFetch('unpaywall', url, { signal, request, timeoutMs });
      diagnostics.push({ provider: 'unpaywall', doi, status: res.status, url: sanitizeDiagnosticUrl(res.url) });
      if (!res.ok || !res.payload) return { doi, urls: [] };
      const locs = [
        res.payload.best_oa_location,
        ...(Array.isArray(res.payload.oa_locations) ? res.payload.oa_locations.slice(0, 2) : []),
      ].filter(Boolean);
      const urls = [];
      for (const loc of locs) {
        if (loc.url_for_pdf && isSafePublicUrl(loc.url_for_pdf)) {
          urls.push({ format: 'pdf', url: sanitizeDiagnosticUrl(loc.url_for_pdf), source: 'unpaywall' });
        }
        if (loc.url && isSafePublicUrl(loc.url)) {
          urls.push({ format: loc.url.toLowerCase().endsWith('.pdf') ? 'pdf' : 'landing', url: sanitizeDiagnosticUrl(loc.url), source: 'unpaywall' });
        }
      }
      return { doi, urls };
    }));

    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) {
        pushLinksForDoi(item.value.doi, item.value.urls);
      }
    }
  }

  // Tier 3: Free keyless NCBI PMC ID Converter batch fallback for DOIs still lacking OA links
  const doisWithoutOa = uniqueDois.filter(d => !(linksByDoi[d] ?? []).length);
  if ((canUse('ncbi_eutils') || canUse('pubmed')) && doisWithoutOa.length > 0 && !signal?.aborted) {
    try {
      const idConvUrl = new URL('https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/');
      idConvUrl.search = new URLSearchParams({
        ids: doisWithoutOa.join(','),
        format: 'json',
        tool: 'bear_harness',
        ...(unpaywallEmail ? { email: unpaywallEmail } : {}),
      });
      const convRes = await guardedJsonOrTextFetch('ncbi_eutils', idConvUrl.href, {
        signal,
        request,
        timeoutMs: Math.min(5000, timeoutMs),
      });
      if (convRes.ok && Array.isArray(convRes.payload?.records)) {
        for (const rec of convRes.payload.records) {
          const d = normalizeDoi(rec?.doi);
          const pmc = normalizePmcid(rec?.pmcid);
          if (d && pmc) {
            pushLinksForDoi(d, [
              { format: 'xml', url: `https://www.ebi.ac.uk/europepmc/webservices/rest/${pmc}/fullTextXML`, source: 'ncbi_idconv' },
              { format: 'landing', url: `https://europepmc.org/articles/${pmc}`, source: 'ncbi_idconv' },
            ]);
          }
        }
      }
    } catch {}
  }

  // Tier 3b: S2 batch DOI lookup for DOIs still lacking OA links
  const doisNeedingS2Oa = uniqueDois.filter(d => !(linksByDoi[d] ?? []).length);
  if (s2ApiKey && canUse('s2_lookup') && doisNeedingS2Oa.length > 0 && !signal?.aborted) {
    try {
      const s2Hits = await lookupSemanticScholarDois(doisNeedingS2Oa, {
        s2ApiKey,
        signal,
        request,
        timeoutMs: Math.min(6000, timeoutMs),
      });
      for (const h of s2Hits) {
        const d = h?.identifiers?.doi;
        if (d && Array.isArray(h.fulltext_urls) && h.fulltext_urls.length) {
          pushLinksForDoi(d, h.fulltext_urls);
        }
      }
      diagnostics.push({ provider: 's2_lookup', doi_count: doisNeedingS2Oa.length, matched: s2Hits.length });
    } catch {}
  }

  let enrichedCount = 0;
  if (inputIsHits) {
    const updatedHits = doisOrHits.map((hit, idx) => {
      const norm = normalizeCanonicalHit(hit, idx + 1);
      const extra = norm.identifiers.doi ? (linksByDoi[norm.identifiers.doi] ?? []) : [];
      if (!extra.length) return norm;
      enrichedCount += 1;
      const matchedOaSources = extra.map(u => {
        const s = String(u?.source || '');
        if (s === 'ncbi_idconv') return 'ncbi_eutils';
        if (s === 's2') return 's2_lookup';
        return s;
      }).filter(Boolean);
      return normalizeCanonicalHit({
        ...norm,
        fulltext_urls: [...norm.fulltext_urls, ...extra],
        sources_matched: [...new Set([...norm.sources_matched, ...matchedOaSources])],
      }, idx + 1);
    });
    return sanitizeOutputPayload({
      ok: true,
      status: 'completed',
      enriched_count: enrichedCount,
      links_by_doi: linksByDoi,
      results: updatedHits,
      diagnostics,
    });
  }

  const results = uniqueDois.map(doi => {
    const urls = linksByDoi[doi] ?? [];
    if (urls.length) enrichedCount += 1;
    return { doi, fulltext_urls: urls };
  });
  return sanitizeOutputPayload({
    ok: true,
    status: 'completed',
    enriched_count: enrichedCount,
    links_by_doi: linksByDoi,
    results,
    diagnostics,
  });
}


export async function upgradeDiscoveryIdentifiers({
  collectedHits,
  candidateDoisToVerify,
  candidatePmidsToVerify,
  explicitProviders,
  usedBaseCacheStep3Done,
  reused,
  paidAttempts,
  ctx,
  cleanQuery,
  effectiveSignal,
  effectiveProviderTimeoutMs,
  hasOpenAlexKey,
  openalexApiKey,
  request,
  providerDiagnostics,
}) {
  if (!(usedBaseCacheStep3Done && reused.length === 0 && paidAttempts.length === 0) && (candidateDoisToVerify.length > 0 || candidatePmidsToVerify.length > 0) && !effectiveSignal?.aborted) {
    const allowedUpgradeProviders = Array.isArray(explicitProviders) ? new Set(explicitProviders) : null;
    const canUpgradeWith = p => !allowedUpgradeProviders || allowedUpgradeProviders.has(p);
    const upgradeTasks = [];
    const batchDois = candidateDoisToVerify.slice(0, 16);
    if (batchDois.length > 0) {
      if (canUpgradeWith('crossref')) upgradeTasks.push({ provider: 'crossref', promise: lookupCrossrefDois(batchDois, ctx) });
      if (canUpgradeWith('openalex')) upgradeTasks.push({ provider: 'openalex', promise: lookupOpenAlexDois(batchDois, ctx) });
    }
    if (candidatePmidsToVerify.length > 0 && (canUpgradeWith('pubmed') || canUpgradeWith('ncbi_eutils'))) {
      upgradeTasks.push({
        provider: 'ncbi_eutils',
        promise: adapterNcbiEutils(cleanQuery, { ...ctx, pmids: candidatePmidsToVerify.slice(0, 8) }).then(r => r.hits),
      });
    }
    const upgradedSettled = await Promise.allSettled(upgradeTasks.map(task => task.promise));
    const resolvedWithAbstractDois = new Set();
    const resolvedWithOaDois = new Set();
    const trackResolvedHit = h => {
      const d = h?.identifiers?.doi;
      if (!d) return;
      if (typeof h.summary === 'string' && h.summary.trim().length >= 120) {
        resolvedWithAbstractDois.add(d);
      }
      if (h.open_access === true || (Array.isArray(h.fulltext_urls) && h.fulltext_urls.some(f => f?.format === 'pdf' || f?.format === 'xml'))) {
        resolvedWithOaDois.add(d);
      }
    };
    for (let index = 0; index < upgradedSettled.length; index++) {
      const outcome = upgradedSettled[index];
      if (outcome.status === 'rejected') {
        providerDiagnostics.push({
          provider: upgradeTasks[index].provider,
          status: 'rejected_promise',
          reason_code: 'provider_lookup_rejected',
          error_code: safeReasonCode(outcome.reason?.code, 'provider_lookup_rejected'),
          query: cleanQuery,
          hit_count: 0,
        });
      } else if (Array.isArray(outcome.value)) {
        for (const h of outcome.value) trackResolvedHit(h);
        collectedHits.push(...outcome.value);
      }
    }
    const missingAbstractDois = batchDois.filter(d => !resolvedWithAbstractDois.has(d));
    if (missingAbstractDois.length > 0 && canUpgradeWith('europe_pmc') && !effectiveSignal?.aborted) {
      const epmcFallback = await lookupEuropePmcDois(missingAbstractDois, ctx).catch(error => {
        providerDiagnostics.push({ provider: 'europe_pmc', status: 'rejected_promise', reason_code: 'provider_lookup_rejected', error_code: safeReasonCode(error?.code, 'provider_lookup_rejected'), query: cleanQuery, hit_count: 0 });
        return [];
      });
      for (const h of epmcFallback) trackResolvedHit(h);
      collectedHits.push(...epmcFallback);
    }
    const remainingForS2 = batchDois.filter(d => !resolvedWithAbstractDois.has(d) || !resolvedWithOaDois.has(d));
    if (remainingForS2.length > 0 && ctx.s2ApiKey && canUpgradeWith('s2_lookup') && !effectiveSignal?.aborted) {
      const s2Fallback = await lookupSemanticScholarDois(remainingForS2, ctx).catch(error => {
        providerDiagnostics.push({ provider: 's2_lookup', status: 'rejected_promise', reason_code: 'provider_lookup_rejected', error_code: safeReasonCode(error?.code, 'provider_lookup_rejected'), query: cleanQuery, hit_count: 0 });
        return [];
      });
      collectedHits.push(...s2Fallback);
    }
  }

  // 3b. Title-based bibliographic upgrade for DOI-less publisher pages (e.g. ScienceDirect PII / MDPI / IEEE)
  const doiLessPublisherHits = collectedHits.filter(h =>
    !h.citable && !h.identifiers.doi && !h.identifiers.pmid && !h.identifiers.arxiv &&
    h.title && h.title.length >= 24 &&
    /(?:sciencedirect\.com\/science\/article\/pii\/|mdpi\.com\/\d{4}-\d{3}[\dX]\/|ieeexplore\.ieee\.org\/document\/|link\.springer\.com\/|onlinelibrary\.wiley\.com\/|pubs\.acs\.org\/|pubs\.rsc\.org\/|nature\.com\/articles\/)/i.test(h.canonical_url ?? '')
  ).slice(0, 4);

  const allowOpenAlexTitleUpgrade = !Array.isArray(explicitProviders) || explicitProviders.includes('openalex');
  if (hasOpenAlexKey && allowOpenAlexTitleUpgrade && doiLessPublisherHits.length > 0 && !effectiveSignal?.aborted) {
    const titleUpgrades = await Promise.allSettled(doiLessPublisherHits.map(async h => {
      const cleanTitle = h.title
        .replace(/\s*(?:[-|–—]\s*(?:ScienceDirect|SpringerLink|MDPI|IEEE Xplore|ACS Publications|Wiley Online Library|RSC Publishing|Nature)).*$/i, '')
        .replace(/[,;:()[\]{}"']/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const words = (cleanTitle.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter(w => !/^(?:study|analysis|based|using|with|from|into|effect|effects)$/.test(w));
      if (words.length < 3) return null;
      const mailto = politeContactEmail(ctx.contactEmail);
      const oaUrl = new URL('https://api.openalex.org/works');
      oaUrl.search = new URLSearchParams({
        search: cleanTitle.slice(0, 180),
        per_page: '3',
        select: 'id,doi,ids,title,publication_year,authorships,primary_location,best_oa_location,abstract_inverted_index,is_retracted',
        ...(mailto ? { mailto } : {}),
      });
      const res = await fetchOpenAlexWithKeylessFallback('openalex', oaUrl.href, {
        openalexApiKey: hasOpenAlexKey ? openalexApiKey : '',
        signal: effectiveSignal,
        request,
        timeoutMs: Math.min(5500, effectiveProviderTimeoutMs),
      });
      if (!res.ok || !Array.isArray(res.payload?.results)) return null;
      for (const row of res.payload.results) {
        if (!row?.title || row.is_retracted === true) continue;
        const doi = normalizeDoi(row.doi ?? row.ids?.doi);
        if (!doi) continue;
        const candLower = row.title.toLowerCase();
        const overlap = words.filter(w => candLower.includes(w)).length;
        if (overlap >= Math.max(3, Math.ceil(words.length * 0.75))) {
          const abstract = reconstructOpenAlexAbstract(row.abstract_inverted_index);
          return normalizeCanonicalHit({
            kind: 'scholarly_work',
            acquisition_level: abstract ? 'bibliographic_abstract' : 'bibliographic_metadata',
            citable: true,
            title: row.title,
            authors: (Array.isArray(row.authorships) ? row.authorships : []).map(a => a?.author?.display_name).filter(Boolean),
            year: row.publication_year,
            venue: row.primary_location?.source?.display_name ?? null,
            identifiers: { doi, pmid: normalizePmid(row.ids?.pmid), pmcid: normalizePmcid(row.ids?.pmcid) },
            canonical_url: `https://doi.org/${doi}`,
            fulltext_urls: [{ format: 'landing', url: h.canonical_url, source: 'publisher' }],
            summary: abstract || h.summary,
            sources_matched: [...h.sources_matched, 'openalex'],
          });
        }
      }
      return null;
    }));
    for (const tu of titleUpgrades) {
      if (tu.status === 'rejected') {
        providerDiagnostics.push({ provider: 'openalex', status: 'rejected_promise', reason_code: 'provider_lookup_rejected', error_code: safeReasonCode(tu.reason?.code, 'provider_lookup_rejected'), query: cleanQuery, hit_count: 0 });
      } else if (tu.value) {
        // Store candidate_doi on discovery hit without promoting it into identifiers.doi until fetched/verified.
        const orig = doiLessPublisherHits.find(h => tu.value.fulltext_urls.some(f => f.url === h.canonical_url));
        if (orig && !orig.candidate_doi) orig.candidate_doi = tu.value.identifiers.doi;
        collectedHits.push(tu.value);
      }
    }
  }
}

export async function batchLookupCitationsFromProviders(entries = [], {
  allowedProviders = null,
  openalexApiKey = process.env.OPENALEX_API_KEYS?.trim() || process.env.OPENALEX_API_KEY?.trim() || '',
  ncbiApiKey = process.env.NCBI_API_KEY?.trim() || '',
  contactEmail = '',
  signal,
  request = fetch,
  timeoutMs = 8000,
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const byDoi = new Map();
  const byArxiv = new Map();
  const byPmid = new Map();
  const byIndex = new Array(list.length).fill(null);
  const providersUsed = [];
  const allowSet = Array.isArray(allowedProviders) ? new Set(allowedProviders) : null;
  const canUse = p => !allowSet || allowSet.has(p);
  if (!list.length || (allowSet && allowSet.size === 0) || signal?.aborted) {
    return { byIndex, byDoi, byArxiv, byPmid, providersUsed };
  }

  const stripArxiv = raw => String(raw ?? '').trim().replace(/^arXiv:\s*/i, '').replace(/v\d+$/i, '').toLowerCase();
  const dois = [];
  const arxivIds = [];
  const pmids = [];
  const seenDoi = new Set();
  const seenArxiv = new Set();
  const seenPmid = new Set();

  for (const entry of list) {
    if (!entry || entry.unresolvedCiteKey || entry.unresolvedNoId) continue;
    const d = normalizeDoi(entry.doi);
    if (d && !seenDoi.has(d)) { seenDoi.add(d); dois.push(d); }
    const ax = stripArxiv(entry.arxiv);
    if (ax && /^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]+\/\d{7})$/i.test(ax) && !seenArxiv.has(ax)) {
      seenArxiv.add(ax);
      arxivIds.push(ax);
    }
    const pm = normalizePmid(entry.pmid);
    if (pm && !seenPmid.has(pm)) { seenPmid.add(pm); pmids.push(pm); }
  }

  const resolvedEmail = politeContactEmail(contactEmail);
  const wave1Tasks = [];

  if (dois.length > 0 && canUse('openalex')) {
    providersUsed.push('openalex');
    wave1Tasks.push(
      lookupOpenAlexDois(dois, {
        openalexApiKey,
        signal,
        request,
        timeoutMs,
        contactEmail: resolvedEmail,
        includeRetracted: true,
        maxDois: 25,
        batchSize: 25,
      }).then(hits => ({ kind: 'doi', provider: 'openalex', hits })).catch(() => ({ kind: 'doi', provider: 'openalex', hits: [] })),
    );
  }
  if (arxivIds.length > 0 && canUse('arxiv')) {
    providersUsed.push('arxiv');
    const arxivUrl = new URL('https://export.arxiv.org/api/query');
    arxivUrl.search = new URLSearchParams({
      id_list: arxivIds.slice(0, 25).join(','),
      max_results: String(Math.min(25, arxivIds.length)),
    });
    wave1Tasks.push(
      guardedJsonOrTextFetch('arxiv', arxivUrl.href, { signal, request, timeoutMs, parseJson: false })
        .then(res => {
          if (!res.ok) return { kind: 'arxiv', provider: 'arxiv', hits: [] };
          const parsed = parseArxivAtomEntries(res.text).map(hit => {
            const pubDoi = hit.identifiers?.doi;
            const isPub = Boolean(pubDoi && !/^(?:10\.1101\/|10\.48550\/arxiv\.)/i.test(pubDoi));
            const existingRels = Array.isArray(hit.structured_fields?.related_versions) ? hit.structured_fields.related_versions : [];
            return {
              ...hit,
              doi: pubDoi ?? null,
              ...(isPub ? {
                published_doi: pubDoi,
                publication_status: 'peer_reviewed',
                structured_fields: {
                  ...hit.structured_fields,
                  is_preprint: true,
                  published_doi: pubDoi,
                  related_versions: [...existingRels, { kind: 'is-preprint-of', doi: pubDoi }],
                },
              } : {
                structured_fields: { ...hit.structured_fields, is_preprint: true },
              }),
            };
          });
          return { kind: 'arxiv', provider: 'arxiv', hits: parsed };
        })
        .catch(() => ({ kind: 'arxiv', provider: 'arxiv', hits: [] })),
    );
  }
  if (pmids.length > 0 && (canUse('ncbi_eutils') || canUse('pubmed'))) {
    providersUsed.push('ncbi_eutils');
    const fetchUrl = new URL('https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi');
    fetchUrl.search = new URLSearchParams({
      db: 'pubmed',
      id: pmids.slice(0, 25).join(','),
      retmode: 'xml',
      tool: 'bear_harness',
      ...(ncbiApiKey ? { api_key: ncbiApiKey } : {}),
      ...(resolvedEmail ? { email: resolvedEmail } : {}),
    });
    wave1Tasks.push(
      guardedJsonOrTextFetch('ncbi_eutils', fetchUrl.href, { signal, request, timeoutMs, maxBucketWaitMs: 2500, parseJson: false })
        .then(res => ({ kind: 'pmid', provider: 'ncbi_eutils', hits: res.ok ? parsePubmedXmlArticles(res.text) : [] }))
        .catch(() => ({ kind: 'pmid', provider: 'ncbi_eutils', hits: [] })),
    );
  }

  const outcomes = await Promise.all(wave1Tasks);
  const mergeCitationHit = (existing, incoming) => {
    if (!existing) {
      return {
        ...incoming,
        doi: incoming.identifiers?.doi ?? incoming.doi ?? null,
        url: incoming.canonical_url ?? incoming.url ?? null,
      };
    }
    const isCrossref = (incoming.sources_matched ?? []).includes('crossref');
    const retracted = Boolean(
      existing.retracted || existing.structured_fields?.is_retracted
      || incoming.retracted || incoming.structured_fields?.is_retracted,
    );
    const rels = [
      ...(Array.isArray(existing.structured_fields?.related_versions) ? existing.structured_fields.related_versions : []),
      ...(Array.isArray(incoming.structured_fields?.related_versions) ? incoming.structured_fields.related_versions : []),
    ];
    const seenRel = new Set();
    const mergedRels = rels.filter(r => {
      const k = `${r?.kind || ''}:${String(r?.doi || '').toLowerCase()}`;
      if (seenRel.has(k)) return false;
      seenRel.add(k);
      return true;
    });
    const merged = {
      ...existing,
      title: (isCrossref && incoming.title) ? incoming.title : (existing.title || incoming.title),
      authors: (isCrossref && incoming.authors?.length) ? incoming.authors : (existing.authors?.length >= (incoming.authors?.length ?? 0) ? existing.authors : incoming.authors),
      year: (isCrossref && incoming.year) ? incoming.year : (existing.year ?? incoming.year),
      venue: (isCrossref && incoming.venue) ? incoming.venue : (existing.venue || incoming.venue),
      summary: (existing.summary?.length ?? 0) >= (incoming.summary?.length ?? 0) ? existing.summary : incoming.summary,
      identifiers: {
        doi: existing.identifiers?.doi ?? incoming.identifiers?.doi ?? null,
        pmid: existing.identifiers?.pmid ?? incoming.identifiers?.pmid ?? null,
        pmcid: existing.identifiers?.pmcid ?? incoming.identifiers?.pmcid ?? null,
        arxiv: existing.identifiers?.arxiv ?? incoming.identifiers?.arxiv ?? null,
        nct: existing.identifiers?.nct ?? incoming.identifiers?.nct ?? null,
      },
      sources_matched: [...new Set([...(existing.sources_matched ?? []), ...(incoming.sources_matched ?? [])])],
      structured_fields: {
        ...(existing.structured_fields ?? {}),
        ...(incoming.structured_fields ?? {}),
        ...(mergedRels.length ? { related_versions: mergedRels } : {}),
        ...(retracted ? { is_retracted: true } : {}),
      },
      ...(retracted ? { retracted: true } : {}),
      ...((existing.published_doi || incoming.published_doi) ? { published_doi: existing.published_doi || incoming.published_doi } : {}),
    };
    merged.doi = merged.identifiers.doi ?? merged.doi ?? null;
    merged.url = merged.canonical_url ?? merged.url ?? (merged.doi ? `https://doi.org/${merged.doi}` : null);
    return merged;
  };

  for (const out of outcomes) {
    for (const hit of out.hits ?? []) {
      const d = normalizeDoi(hit?.identifiers?.doi ?? hit?.doi);
      const ax = stripArxiv(hit?.identifiers?.arxiv);
      const pm = normalizePmid(hit?.identifiers?.pmid);
      if (d) byDoi.set(d, mergeCitationHit(byDoi.get(d), hit));
      if (ax) byArxiv.set(ax, mergeCitationHit(byArxiv.get(ax), hit));
      if (pm) byPmid.set(pm, mergeCitationHit(byPmid.get(pm), hit));
    }
  }

  // Only query Crossref for DOIs missed by OpenAlex or preprint DOIs needing Crossref relation upgrade.
  if (dois.length > 0 && canUse('crossref') && !signal?.aborted) {
    const crossrefDois = canUse('openalex')
      ? dois.filter(d => !byDoi.has(d) || /^(?:10\.1101\/|10\.48550\/arxiv\.)/i.test(d))
      : dois;
    if (crossrefDois.length > 0) {
      providersUsed.push('crossref');
      const crHits = await lookupCrossrefDois(crossrefDois, {
        signal,
        request,
        timeoutMs,
        contactEmail: resolvedEmail,
        maxDois: 25,
        batchSize: 25,
      }).catch(() => []);
      for (const hit of crHits) {
        const d = normalizeDoi(hit?.identifiers?.doi ?? hit?.doi);
        if (d) byDoi.set(d, mergeCitationHit(byDoi.get(d), hit));
      }
    }
  }

  const confirmedMissingDois = new Set();
  if (canUse('crossref') && !signal?.aborted) {
    const unresolvedDois = dois.filter(d => !byDoi.has(d)).slice(0, 8);
    if (unresolvedDois.length > 0) {
      await Promise.allSettled(unresolvedDois.map(async d => {
        const handleSig = signal ? AbortSignal.any([signal, AbortSignal.timeout(3500)]) : AbortSignal.timeout(3500);
        const res = await request(`https://doi.org/api/handles/${encodeURIComponent(d)}`, {
          headers: { accept: 'application/json' },
          signal: handleSig,
        });
        if (!res.ok && res.status !== 404) return;
        const data = await res.json().catch(() => null);
        if (data?.responseCode === 100) confirmedMissingDois.add(d);
      }));
    }
  }

  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || entry.unresolvedCiteKey || entry.unresolvedNoId) continue;
    const d = normalizeDoi(entry.doi);
    const ax = stripArxiv(entry.arxiv);
    const pm = normalizePmid(entry.pmid);
    const hit = (d && byDoi.get(d)) || (ax && byArxiv.get(ax)) || (pm && byPmid.get(pm)) || null;
    if (hit) byIndex[i] = { hit, authoritativeMiss: false };
    else if (d && confirmedMissingDois.has(d)) byIndex[i] = { hit: null, authoritativeMiss: true };
  }

  return { byIndex, byDoi, byArxiv, byPmid, providersUsed };
}

/**
 * 批量按 PMID 从 NCBI PubMed `efetch` 拉取摘要与 PMCID（单次请求上限 25 篇），
 * 供张冠李戴联审补齐 OpenAlex/Crossref 缺失摘要的权威期刊记录。
 */
