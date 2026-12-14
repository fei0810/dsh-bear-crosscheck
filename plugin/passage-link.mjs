// Search windows are bounded to a single physical page when a PDF has pagination.
// Offsets always address the unmodified UTF-16 source used for the evidence card.
const STOP = new Set('a an and are as at be between by for from how in into is it of on or paper study that the their this to was were what which with'.split(' '));
function words(value) {
  return (value.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => !STOP.has(w));
}

// A first estimate and an adopted result can share nearly every topic word.
// For an explicitly temporal measurement query, prefer the author's nearby
// qualifier when the window also mentions the requested subject.
const EARLY = /\b(?:first|initial|preliminary|earliest)\b/i;
const MEASURE = /\b(?:estimates?|measurements?|measured|observations?|determinations?)\b/i;
const EARLY_MEASURE = /\b(?:first|initial|preliminary|earliest)\s+(?:(?:direct|independent|quantitative|published)\s+)?(?:estimates?|measurements?|observations?|determinations?)\b/i;

const SAMPLE_COUNT_RE = /\b(?:n\s*[=:]\s*\d+|\d+\s*(?:samples?(?:\s*\/\s*\w+)?|participants?|patients?|subjects?|animals?|rats?|mice|donors?|replicates?|per\s+(?:group|arm|gel|condition|cohort|treatment)))\b/giu;
const GROUP_BREAKDOWN_RE = /\([^()]{0,180}\bn\s*[=:]\s*\d+[^()]{0,180}\bn\s*[=:]\s*\d+[^()]{0,180}\)|\bn\s*[=:]\s*\d+\b[^.!\n]{1,90}\bn\s*[=:]\s*\d+\b/iu;
const DESIGN_SECTION_RE = /\b(?:methods?|materials?|experimental|design|participants?|subjects?|patients?|animals?|samples?|statistical|analysis|table)\b/i;

function isAbstractSection(id, title) {
  return /^abstract/i.test(String(id ?? '')) || /^(?:abstract|summary)\b/i.test(String(title ?? '').trim());
}

export function primaryQueryTerms(query) {
  return [...new Set(words(String(query ?? '')))];
}

export function hasSampleCounts(str) {
  return Boolean(String(str ?? '').match(SAMPLE_COUNT_RE)?.length);
}

export function coversPrimaryAnalysisSamples(textAndSection, primaryTerms, { searchRoles = null, hasQualifier = false } = {}) {
  const text = String(textAndSection ?? '');
  if (!hasSampleCounts(text)) return false;
  if (Array.isArray(searchRoles) && searchRoles.includes('design_context')) return true;
  const terms = Array.isArray(primaryTerms) ? primaryTerms : primaryQueryTerms(primaryTerms);
  if (terms.length === 0) return true;
  const minPrimaryOverlap = terms.length >= 4 ? 2 : Math.min(1, terms.length);
  const scopeTokens = new Set(words(text));
  const overlap = terms.filter(t => scopeTokens.has(t)).length;
  if (overlap >= minPrimaryOverlap) return true;
  if (!hasQualifier && !Array.isArray(searchRoles) && terms.length <= 3) return true;
  return false;
}

function snapBoundaryStart(text, pageStart, start, last, budget, selected) {
  const lookbackStart = Math.max(pageStart, start - 160);
  const prefix = text.slice(lookbackStart, start);
  const boundaries = [...prefix.matchAll(/(?:[.!?。！？]\s+|\n+)/gu)];
  for (let i = boundaries.length - 1; i >= 0; i--) {
    const candidateStart = lookbackStart + boundaries[i].index + boundaries[i][0].length;
    if (candidateStart < start && last - candidateStart <= budget &&
        !selected.some(p => p.start < last && candidateStart < p.end)) {
      return candidateStart;
    }
  }
  return start;
}

function makePassage(text, w, start, end, contextChars, searchRoles) {
  const ctxChars = contextChars ?? 200;
  return {
    start, end, text: text.slice(start, end), pdf_page: w.page ?? null, pdf_page_end: w.page ?? null,
    section: w.sectionTitle ?? w.section ?? null,
    ...(w.sectionTitle && w.section ? { html_anchor: w.section } : {}),
    ...(searchRoles ? { search_roles: searchRoles } : {}),
    candidate_only: true, offset_unit: 'utf16', block_ids: [],
    context_before: text.slice(Math.max(0, start - ctxChars), start),
    context_after: text.slice(end, end + ctxChars),
  };
}

function findDesignContextPassage(text, args, pages, selected) {
  const hasBodySections = Array.isArray(pages) && pages.some(p => !isAbstractSection(p.id, p.title));
  const primaryTerms = primaryQueryTerms(args.query);
  if (!hasBodySections || args.pages || args.offset !== undefined || !selected.length || !primaryTerms.length) {
    return null;
  }
  const hasQualifier = Boolean(args.qualifier_query);
  if (selected.some(p => hasSampleCounts(p.text) && coversPrimaryAnalysisSamples(`${p.text} ${p.section ?? ''}`, primaryTerms, { searchRoles: p.search_roles, hasQualifier }))) {
    return null;
  }
  const primarySet = new Set(primaryTerms);
  const qualifierTerms = hasQualifier ? primaryQueryTerms(args.qualifier_query).filter(t => !primarySet.has(t)) : [];
  const combinedSet = new Set([...primaryTerms, ...qualifierTerms]);
  const findingTerms = [...new Set(words(selected.map(p => p.text).join(' ')).filter(w => w.length >= 4 && !combinedSet.has(w)))];
  const minPrimaryOverlap = primaryTerms.length >= 4 ? 2 : Math.min(1, primaryTerms.length);
  let best = null;
  for (const page of pages) {
    if (isAbstractSection(page.id, page.title)) continue;
    const end = Math.min(page.end, text.length);
    let start = page.start;
    while (start < end) {
      const cap = Math.min(start + 820, end);
      const chunk = text.slice(start, cap);
      const cut = cap < end ? chunk.lastIndexOf(' ') : -1;
      const last = cut > 500 ? start + cut : cap;
      if (!selected.some(p => p.start < last && start < p.end)) {
        const body = text.slice(start, last);
        const sampleHits = body.match(SAMPLE_COUNT_RE)?.length ?? 0;
        if (sampleHits >= 1) {
          const scopeTokens = new Set(words(`${body} ${page.title ?? ''}`));
          const matchedPrimary = primaryTerms.filter(t => scopeTokens.has(t));
          const matchedFinding = findingTerms.filter(t => scopeTokens.has(t));
          if (matchedPrimary.length >= minPrimaryOverlap || (matchedPrimary.length >= 1 && matchedFinding.length >= 3)) {
            const matchedQualifier = qualifierTerms.filter(t => scopeTokens.has(t));
            const score = matchedPrimary.length * 5
              + matchedQualifier.length * 2
              + Math.min(6, matchedFinding.length) * 0.6
              + (GROUP_BREAKDOWN_RE.test(body) ? 6 : 0)
              + (DESIGN_SECTION_RE.test(`${page.id ?? ''} ${page.title ?? ''}`) ? 2.5 : 0)
              + Math.min(3, sampleHits);
            if (!best || score > best.score || (score === best.score && start < best.start)) {
              best = {
                start, end: last, pageStart: page.start ?? 0,
                page: page.pdf_page ?? null, section: page.id, sectionTitle: page.title ?? null, score,
              };
            }
          }
        }
      }
      if (last === end) break;
      const boundary = text.indexOf(' ', last - 160);
      start = boundary >= 0 && boundary < last ? boundary + 1 : last;
    }
  }
  if (!best) return null;
  const maxBudget = args.max_chars ?? 6000;
  const snappedStart = snapBoundaryStart(text, best.pageStart, best.start, best.end, maxBudget, selected);
  return makePassage(text, best, snappedStart, best.end, args.context_chars, ['design_context']);
}

function maybeInsertDesignContext(selected, text, args, pages, limit) {
  const rescue = findDesignContextPassage(text, args, pages, selected);
  if (!rescue) return selected;
  let remaining = limit - selected.reduce((sum, p) => sum + p.text.length, 0);
  if (remaining < rescue.text.length && selected.length >= 3) {
    const popped = selected.pop();
    remaining += popped.text.length;
  }
  let entry = rescue;
  if (entry.text.length > remaining) {
    if (remaining < 450) return selected;
    const trimmedEnd = entry.start + remaining;
    entry = makePassage(text, { page: entry.pdf_page, section: entry.html_anchor ?? entry.section, sectionTitle: entry.html_anchor ? entry.section : null }, entry.start, trimmedEnd, args.context_chars, entry.search_roles);
  }
  selected.splice(Math.min(2, selected.length), 0, entry);
  return selected;
}

export function findInPaper(text, args, pages, subject, { rescueDesign = true } = {}) {
  const terms = [...new Set(words(args.query))];
  if (!terms.length) return [];
  const temporal = Boolean(subject && EARLY.test(args.query) && MEASURE.test(args.query));
  const subjectTerms = temporal ? words(subject).filter(w => /\p{L}/u.test(w) && !EARLY.test(w) && !MEASURE.test(w)) : [];
  const windows = [];
  const counts = new Map();
  for (const page of pages ?? [{ start: 0, end: text.length }]) {
    if (args.pages && !args.pages.includes(page.pdf_page)) continue;
    const end = Math.min(page.end, text.length);
    let start = Math.max(page.start, args.offset ?? 0);
    while (start < end) {
      const cap = Math.min(start + 820, end);
      const chunk = text.slice(start, cap);
      const cut = cap < end ? chunk.lastIndexOf(' ') : -1;
      const last = cut > 500 ? start + cut : cap;
      const body = text.slice(start, last);
      const tokens = new Set(words(body));
      const matched = terms.filter(w => tokens.has(w));
      const at = temporal && subjectTerms.some(w => tokens.has(w)) ? body.search(EARLY_MEASURE) : -1;
      windows.push({ start, end: last, sectionEnd: end, pageStart: page.start ?? 0, at, page: page.pdf_page ?? null, section: page.id, sectionTitle: page.title ?? null, matched });
      for (const w of matched) counts.set(w, (counts.get(w) ?? 0) + 1);
      if (last === end) break;
      const boundary = text.indexOf(' ', last - 160);
      start = boundary >= 0 && boundary < last ? boundary + 1 : last;
    }
  }
  const ranked = windows.filter(w => w.at >= 0 || w.matched.length >= Math.min(2, terms.length));
  for (const w of ranked) {
    const exact = text.slice(w.start, w.end).toLowerCase().includes(args.query.toLowerCase());
    w.score = (exact ? 1000 : 0) + (w.at >= 0 ? 100 : 0) + w.matched.reduce((sum, term) => sum + Math.log1p(windows.length / counts.get(term)), 0);
  }
  ranked.sort((a, b) => b.score - a.score || a.start - b.start);
  const hasBodySections = Array.isArray(pages) && pages.some(p => !isAbstractSection(p.id, p.title));
  const selected = [];
  let budget = args.max_chars ?? 6000;
  for (const w of ranked) {
    if (!budget || selected.length === 3) break;
    if (selected.some(p => p.start < w.end && w.start < p.end)) continue;
    if (hasBodySections && isAbstractSection(w.section, w.sectionTitle) &&
        selected.some(p => isAbstractSection(p.html_anchor ?? p.section, p.section)) &&
        ranked.some(other => !isAbstractSection(other.section, other.sectionTitle) && !selected.some(p => p.start < other.end && other.start < p.end))) {
      continue;
    }
    let start = w.start;
    let last = w.end;
    if (w.at >= 0) {
      // Keep the qualifier and the following measurement in the visible excerpt.
      const anchor = start + w.at;
      start = Math.max(start, anchor - Math.min(180, Math.floor(budget / 4)));
      last = Math.min(w.sectionEnd, anchor + 430);
    } else if (args.offset === undefined && start > w.pageStart && last - start <= budget) {
      start = snapBoundaryStart(text, w.pageStart, start, last, budget, selected);
    } else if (w.end - start > budget) {
      const rarest = [...w.matched].sort((a, b) => counts.get(a) - counts.get(b))[0];
      const at = text.slice(start, w.end).toLowerCase().indexOf(rarest);
      if (at >= 0) start = Math.max(start, Math.min(w.end - budget, start + at - Math.floor(budget / 4)));
    }
    const end = Math.min(last, start + budget);
    selected.push(makePassage(text, w, start, end, args.context_chars));
    budget -= end - start;
  }
  return rescueDesign ? maybeInsertDesignContext(selected, text, args, pages, args.max_chars ?? 6000) : selected;
}

// Search both questions against the very same text. Alternate ranked candidates so
// a long set of finding hits cannot crowd the requested qualification out of the reply.
export function findWordingEvidence(text, args, pages) {
  if (!args.qualifier_query) return findInPaper(text, args, pages);
  const limit = args.max_chars ?? 6000;
  const hasBodySections = Array.isArray(pages) && pages.some(p => !isAbstractSection(p.id, p.title));
  const groups = [
    { role: 'finding', query: args.query },
    { role: 'qualifier', query: args.qualifier_query },
  ].map(({ role, query }) => ({
    role, passages: findInPaper(text, { ...args, query, max_chars: Math.max(1, Math.floor(limit / 2)) }, pages, role === 'qualifier' ? args.query : args.qualifier_query, { rescueDesign: false }),
  }));
  const hasUnusedBodyHit = () => groups.some(g => g.passages.some(p =>
    !isAbstractSection(p.html_anchor ?? p.section, p.section) &&
    !selected.some(s => s.start === p.start && s.end === p.end)));
  const selected = [];
  let remaining = limit;
  for (let rank = 0; rank < 3; rank++) {
    for (const { role, passages } of groups) {
      const hit = passages[rank];
      if (!hit) continue;
      const prior = selected.find(p => p.start === hit.start && p.end === hit.end);
      if (prior) prior.search_roles.push(role);
      else if (hit.text.length <= remaining) {
        if (hasBodySections && isAbstractSection(hit.html_anchor ?? hit.section, hit.section) &&
            selected.some(p => isAbstractSection(p.html_anchor ?? p.section, p.section)) &&
            hasUnusedBodyHit()) {
          continue;
        }
        selected.push({ ...hit, search_roles: [role] });
        remaining -= hit.text.length;
      }
    }
  }
  return maybeInsertDesignContext(selected, text, args, pages, limit);
}

// A read window can span pages. A clickable quote belongs to exactly one
// physical page of the parsed PDF, including when the window starts earlier.
// Keep lookup text out of the JSON objects that cross the host boundary.
export const visualLocatorText = new WeakMap();

function layoutCards(card, page, start, end, terms, offset) {
  const cards = [];
  for (const span of page.layout) {
    const from = Math.max(start, page.start + span.start);
    const to = Math.min(end, page.start + span.end);
    if (to <= from || !span.rect) continue;
    const quote = card.quote.slice(from - card.char_start, to - card.char_start);
    if (!quote.trim()) continue;
    const matchedTerms = [];
    if (!span.readable) {
      const tokens = new Set(quote.normalize('NFKC').toLowerCase().match(/\d+(?:\.\d+)?|[\p{L}]+/gu));
      matchedTerms.push(...terms.filter(term => tokens.has(term)));
      // A hit on a page can enclose author addresses, neighboring rows and
      // formulas. Offer a manual link only for the region actually located.
      const quantities = terms.filter(t => /^\d/u.test(t) && t.length > 1);
      const identified = quantities.length ? quantities.some(n => tokens.has(n)) :
        matchedTerms.some(term => term.length >= 3 && !STOP.has(term));
      if (!identified && !(Number.isSafeInteger(offset) && from <= offset && offset < to)) continue;
    }
    const piece = { ...card, ...(matchedTerms.length ? { matched_terms: matchedTerms } : {}), page: page.pdf_page, section: null, char_start: from, char_end: to,
      quote: span.readable ? quote : '', region: span.rect, layout: span.readable ? 'text' : 'region',
      context: { before: '', after: '' } };
    if (!span.readable) visualLocatorText.set(piece, quote);
    cards.push(piece);
  }
  return cards;
}

export function pdfPageCards(card, artifact, terms = [], offset) {
  if (card.extraction !== 'pdf' || !Array.isArray(artifact?.pages)) return [card];
  const pieces = [];
  let cursor = card.char_start;
  if (Number.isSafeInteger(card.char_start) && card.char_end === card.char_start + card.quote.length) {
    for (const page of artifact.pages) {
      const start = Math.max(page.start, card.char_start);
      const end = Math.min(page.end, card.char_end);
      if (end <= start) continue;
      const quote = card.quote.slice(start - card.char_start, end - card.char_start);
      if (!quote.trim()) continue;
      const pageText = page.text ?? artifact.full_text?.slice(page.start, page.end);
      if (card.quote.slice(cursor - card.char_start, start - card.char_start).trim() ||
          pageText?.slice(start - page.start, end - page.start) !== quote) {
        pieces.length = 0;
        break;
      }
      cursor = end;
      if (Array.isArray(page.layout)) {
        pieces.push(...layoutCards(card, page, start, end, terms, offset));
        continue;
      }
      pieces.push({ ...card, section: card.page === page.pdf_page ? card.section : null, quote, char_start: start, char_end: end, page: page.pdf_page,
        context: {
          before: pageText.slice(Math.max(0, start - page.start - card.context.before.length), start - page.start),
          after: pageText.slice(end - page.start, end - page.start + card.context.after.length),
        } });
    }
  }
  return pieces.length && !card.quote.slice(cursor - card.char_start).trim() ? pieces : [{ ...card, ...(artifact.pages.some(p => p.layout) ? { quote: '', layout: 'unlocated', context: { before: '', after: '' } } : {}), page: null, quality_flags: [...new Set([...card.quality_flags, 'page_unknown'])] }];
}

export function passageUrl(source, card) {
  if (!card.quote && card.layout !== 'region') return null;
  if (source?.origin === 'local_project' && !source?.document_url) {
    if (!source?.doc_id || !source?.source_sha256 || !Number.isSafeInteger(card.page) || card.page < 1) return null;
    return `bear-local://${encodeURIComponent(String(source.doc_id))}#page=${card.page}`;
  }
  if (!source?.document_url) return null;
  const url = new URL(source.document_url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  if (source.extraction === 'pdf') {
    if (!Number.isSafeInteger(card.page) || card.page < 1) return null;
    url.hash = 'page=' + card.page;
    if (card.region) {
      const [left, top] = card.region;
      url.hash += '&zoom=160,' + Math.max(0, left - 18) + ',' + Math.max(0, top - 32);
    }
  } else if (source.extraction === 'html' && (card.html_anchor || card.section) && /^[\w.:-]+$/.test(card.html_anchor || card.section)) {
    url.hash = card.html_anchor || card.section;
  } else {
    // A short contiguous text fragment also works for HTML without stable section IDs.
    // Prefer a contiguous phrase free of inline citation numbers, formulae and layout punctuation.
    const plain = card.quote.trim().replace(/\s+/gu, ' ');
    const runs = plain.match(/\b[\p{L}]+(?: [\p{L}]+){4,11}\b/gu) ?? [];
    const phrase = runs[0] ?? plain.split(' ').slice(0, 7).join(' ');
    if (!phrase) return null;
    const fragment = encodeURIComponent(phrase.toWellFormed()).replace(/[!'()*-]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
    url.hash = ':~:text=' + fragment;
  }
  return url.href;
}
