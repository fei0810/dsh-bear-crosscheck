// Bibliographic identity can be reused. Wording similarity alone never verifies a claim.
import { normalizeTitle, normalizeDoi } from './corpus-query.mjs';

const ARTICLES = new Set(['a', 'an', 'the', 'and', 'of', 'for', 'than', 'is', 'in', 'to']);
const words = text => normalizeTitle(text).split(' ').filter(word => word && !ARTICLES.has(word));

export function nearPaperTitle(title, query) {
  const left = words(title), right = words(query);
  if (left.length < 4 || right.length < 4) return false;
  // Only discard an omitted trailing parenthetical citation year. Preserve treatment,
  // polarity, population, edition numbers and word order.
  if (/\(\d{4}\)\s*[.?!]?\s*$/.test(title) && left.length === right.length + 1) left.pop();
  if (/\(\d{4}\)\s*[.?!]?\s*$/.test(query) && right.length === left.length + 1) right.pop();
  return left.length === right.length && left.every((word, i) => word === right[i]);
}

export function reusablePaper(hit, { query, requestedDoi, exactTitle, from, to, preprintServer, providers }) {
  if (!hit?.identifiers?.doi || hit.kind !== 'scholarly_work' || hit.acquisition_level === 'discovery_only') return false;
  if (!hit.sources_matched?.some(source => providers.includes(source))) return false;
  if (preprintServer && hit.structured_fields?.preprint_server !== preprintServer) return false;
  // A year alone cannot establish eligibility within a partial-year date window.
  if (from || to) {
    if (!Number.isInteger(hit.year)) return false;
    if ((from && `${hit.year}-01-01` < from) || (to && `${hit.year}-12-31` > to)) return false;
  }
  if (requestedDoi) return normalizeDoi(hit.identifiers.doi) === requestedDoi;
  if (normalizeTitle(hit.title) === normalizeTitle(query) || nearPaperTitle(hit.title, query)) return true;
  if (exactTitle) return false;
  const terms = words(query);
  if (terms.length < 3) return false;
  const indexed = new Set(words([hit.title, ...(hit.authors ?? []), hit.venue, hit.year, hit.summary].join(' ')));
  const matchedCount = terms.filter(word => indexed.has(word)).length;
  return terms.length < 5 ? matchedCount === terms.length : matchedCount >= Math.max(4, Math.ceil(terms.length * 0.75));
}

// A bounded working set per host session. The plugin restores referenced evidence sets
// from the host's own tool history on a resumed session.
export function createPaperSession() {
  const papers = new Map();
  const attempts = [];
  let tail = Promise.resolve();
  return {
    recordAttempt(attempt) {
      attempts.push(attempt);
      if (attempts.length > 64) attempts.shift();
    },
    alreadySearched(attempt) {
      return attempts.some(old => Date.now() - old.at < 30 * 60_000
        && ['provider', 'exactTitle', 'from', 'to', 'depth', 'mode', 'gap'].every(key => old[key] === attempt[key])
        && old.limit >= attempt.limit
        && (normalizeTitle(old.query) === normalizeTitle(attempt.query)
          || (old.exactTitle && nearPaperTitle(old.query, attempt.query))));
    },
    remember(hits) {
      for (const hit of hits) {
        const doi = hit.identifiers?.doi;
        if (!doi || hit.kind !== 'scholarly_work' || hit.acquisition_level === 'discovery_only') continue;
        const old = papers.get(doi);
        if (old && (old.summary ?? '').length > (hit.summary ?? '').length) continue;
        papers.delete(doi);
        papers.set(doi, hit);
      }
      while (papers.size > 192) papers.delete(papers.keys().next().value);
    },
    size() { return papers.size; },
    dois() { return [...papers.keys()]; },
    matching(params) { return [...papers.values()].filter(hit => reusablePaper(hit, params)); },
    async beforePaid(fn) {
      const previous = tail;
      let release;
      tail = new Promise(resolve => { release = resolve; });
      try { await previous; return await fn(); } finally { release(); }
    },
  };
}
