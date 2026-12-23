import { visualLocatorText } from './passage-link.mjs';
import { createHash } from 'node:crypto';
import { checkBaselineFactors, numericComparisons, reviewExcerpts } from './review-excerpts.mjs';
import { annotateEvidenceCard, stableEvidenceKey } from './workflow-gates.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const normalized = text => text.replace(/\s+/gu, ' ').trim();
const compact = text => text.replace(/\s+/gu, '');
const captionPattern = /^\s*(Table|Figure|Fig\.)\s*([A-Z]?\d+[a-z]?)\s*[:.]/iu;
const decisions = new Set(['keep', 'revise', 'omit', 'unverified']);

export function userSuppliedDraft(messages, draft) {
  if (typeof draft !== 'string' || !draft.trim()) return false;
  const needle = normalized(draft);
  const compactNeedle = compact(draft);
  return messages.some(message => {
    if (message.role !== 'user' || message.source?.kind !== 'user') return false;
    const body = message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    return normalized(body).includes(needle)
      || (compactNeedle.length >= 16 && compact(body).includes(compactNeedle));
  });
}

function bounded(value, limit) {
  return typeof value === 'string' && value.trim() && value.length <= limit;
}

function resolveEvidence(ref, cards) {
  const match = typeof ref?.id === 'string' && /^([a-f0-9]{16})(?:\.([1-9]\d{0,3}))?$/u.exec(ref.id);
  const card = match && cards?.get(match[1]);
  if (!card) return null;
  const indexed = match[2] ? reviewExcerpts(card.quote)[Number(match[2]) - 1] : undefined;
  if (match[2] && !indexed) return null;
  const selected = ref.quote ?? indexed;
  if (!bounded(selected, 360)) return null;
  const needle = normalized(selected);
  if (indexed && !indexed.includes(needle)) return null;
  const source = normalized(card.quote);
  let basis = source;
  let at = source.indexOf(needle);
  if (at < 0 && !match[2] && card.layout !== 'region' && (card.context?.before || card.context?.after)) {
    const extended = normalized([card.context?.before ?? '', card.quote, card.context?.after ?? ''].join(''));
    const extAt = extended.indexOf(needle);
    if (extAt >= 0) {
      basis = extended;
      at = extAt;
    }
  }
  if (needle.length < 8 || at < 0) return null;
  return {
    ...(card.layout ? { layout: card.layout, region: card.region } : {}),
    id: match[1], quote: basis.slice(at, at + needle.length), url: card.open_url,
    evidence_key: card.evidence_key ?? stableEvidenceKey(card),
    page: card.page ?? null, section: card.section ?? null, title: card.title?.slice(0, 180) || '',
    before: basis.slice(Math.max(0, at - 90), at), after: basis.slice(at + needle.length, at + needle.length + 90),
    scope: card.read_scope,
    focus: bounded(ref.focus, 120) ? ref.focus : '',
  };
}

function manualReference(id, card) {
  return { id, evidence_key: card.evidence_key ?? stableEvidenceKey(card), quote: '', layout: 'region', region: card.region, url: card.open_url, page: card.page,
    title: card.title?.slice(0,180) || '', scope: card.read_scope };
}

// A writer may transcribe the right sentence but alter its mathematical
// notation. Locate a literal run of words and its quantity within a region
// already read in this session. This can produce only a manual reference.
function locateManualRegion(literal, cards) {
  const tokens = text => text.normalize('NFKC').toLowerCase().match(/[\p{L}]+|\d+(?:\.\d+)?/gu) ?? [];
  const wanted = tokens(literal);
  const documents = new Set();
  let best = null, length = 0;
  for (const [id, card] of cards) {
    const locator = visualLocatorText.get(card);
    if (!locator) continue;
    const actual = ' ' + tokens(locator).join(' ') + ' ';
    for (let i = 0; i + 5 <= wanted.length; i++) {
      const phrase = wanted.slice(i,i+5);
      if (!phrase.some(w => /^\d/u.test(w)) || !phrase.some(w => /^\p{L}{4}/u.test(w))) continue;
      if (actual.includes(' ' + phrase.join(' ') + ' ')) {
        documents.add(card.open_url.split('#')[0]);
        let n = 5;
        while (i + n < wanted.length && actual.includes(' ' + wanted.slice(i,i+n+1).join(' ') + ' ')) n++;
        if (n > length || (n === length && card.page < best.page)) {
          best = manualReference(id, card);
          length = n;
        }
      }
    }
  }
  return documents.size === 1 ? best : null;
}

// The reader owns the quotes and locations. The writer owns the manuscript.
// Literal quotations are permitted only when the session identifies one location.
function sourceForSentence(key, cards) {
  if (!bounded(key, 360) || !cards) return null;
  if (/^[a-f0-9]{16}(?:\.\d+)?$/u.test(key)) {
    const card = cards.get(key);
    if (card?.layout === 'region') return manualReference(key,card);
    const whole = card?.quote;
    return resolveEvidence(whole ? { id: key, quote: whole } : { id: key }, cards);
  }
  const matches = new Map();
  for (const id of cards.keys()) {
    const ref = resolveEvidence({ id, quote: key }, cards);
    if (ref) matches.set(ref.url, ref);
  }
  return matches.size === 1 ? matches.values().next().value : matches.size ? null : locateManualRegion(key,cards);
}

const VALID_DOI_RE = /^10\.\d{4,9}\/\S+$/i;
const normDoi = raw => {
  let s = String(raw ?? '').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').replace(/[.,;:\]]+$/, '').toLowerCase();
  while (s.endsWith(')')) {
    const opens = (s.match(/\(/g) || []).length;
    const closes = (s.match(/\)/g) || []).length;
    if (closes > opens) s = s.slice(0, -1).replace(/[.,;:\]]+$/, '');
    else break;
  }
  return VALID_DOI_RE.test(s) && !/^10\.0\d{3}\//.test(s) ? s : '';
};
const escapeRe = s => String(s ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const foldDiacritics = s => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
const topicTerms = text => new Set(
  foldDiacritics(text).toLowerCase()
    .match(/[a-z0-9]{2,}|[\u3400-\u9fff]{2,}/g)
    ?.filter(w => {
      if (['that', 'this', 'with', 'from', 'study', 'using', 'were', 'have', 'which', 'vs', 'and', 'the', 'for', 'into', 'between'].includes(w)) return false;
      if (/^[a-z0-9]{2,3}$/.test(w)) {
        const rawUpper = new RegExp(`\\b${escapeRe(w.toUpperCase())}\\b`);
        return rawUpper.test(String(text ?? ''));
      }
      return w.length >= 4 || /[\u3400-\u9fff]{2,}/.test(w);
    }) ?? [],
);

function safeHttps(raw) {
  try {
    const u = new URL(String(raw ?? ''));
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
}

function paperUrlFor(hit) {
  const doi = normDoi(hit?.doi ?? hit?.identifiers?.doi);
  if (doi) return `https://doi.org/${doi}`;
  return safeHttps(hit?.url || hit?.canonical_url || '');
}

function extractFirstAuthorSurname(authorStr) {
  const raw = String(authorStr ?? '').trim();
  if (!raw) return '';
  if (raw.includes(',')) return raw.split(',')[0].trim().split(/\s+/).pop()?.toLowerCase() || '';
  return raw.split(/\s+/).pop()?.toLowerCase() || '';
}

export function buildPatchPreview(draft, items) {
  let revised = '';
  let cursor = 0;
  let changed = 0;
  for (const item of items) {
    const start = Number.isInteger(item.at) ? item.at : draft.indexOf(item.original, cursor);
    if (start < cursor) continue;
    revised += draft.slice(cursor, start);
    cursor = start + item.original.length;
    const nextSentence = item.decision === 'revise' && item.revision ? item.revision : item.original;
    if (nextSentence !== item.original) changed++;
    revised += nextSentence;
  }
  revised += draft.slice(cursor);
  let unifiedDiff = '';
  if (changed > 0 && revised !== draft) {
    const oldEndsNl = draft.endsWith('\n');
    const newEndsNl = revised.endsWith('\n');
    const oldLines = (oldEndsNl ? draft.slice(0, -1) : draft).split('\n');
    const newLines = (newEndsNl ? revised.slice(0, -1) : revised).split('\n');
    const diffRows = [
      '--- a/draft.txt',
      '+++ b/draft.txt',
      `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
      ...oldLines.map(l => `-${l}`),
      ...(!oldEndsNl ? ['\\ No newline at end of file'] : []),
      ...newLines.map(l => `+${l}`),
      ...(!newEndsNl ? ['\\ No newline at end of file'] : []),
    ];
    const body = diffRows.join('\n') + '\n';
    if (body.length <= 1400) unifiedDiff = body;
  }
  return {
    revised_paragraph: revised,
    unified_diff: unifiedDiff,
    changed_sentences: changed,
    total_sentences: items.length,
  };
}

export function resolveRelatedClues(draft, rawClues, sessionHits = []) {
  const draftStr = String(draft ?? '');
  const citedLower = draftStr.toLowerCase();
  const draftTerms = topicTerms(draftStr);
  const byKey = new Map();
  for (const hit of sessionHits) {
    if (!hit?.title) continue;
    const url = paperUrlFor(hit);
    if (!url) continue;
    const doi = normDoi(hit.doi ?? hit.identifiers?.doi);
    if (doi) {
      byKey.set(doi, hit);
      byKey.set(`https://doi.org/${doi}`, hit);
    }
    byKey.set(url.toLowerCase(), hit);
    const extraUrl = safeHttps(hit.url || hit.canonical_url);
    if (extraUrl) byKey.set(extraUrl.toLowerCase(), hit);
    if (hit.identifiers?.pmid) byKey.set(`https://pubmed.ncbi.nlm.nih.gov/${hit.identifiers.pmid}/`, hit);
  }
  const alreadyInDraft = hit => {
    const doi = normDoi(hit.doi ?? hit.identifiers?.doi);
    if (doi && citedLower.includes(doi)) return true;
    const url = paperUrlFor(hit).toLowerCase();
    if (url && citedLower.includes(url)) return true;
    const firstSurname = foldDiacritics(extractFirstAuthorSurname(hit.authors?.[0]));
    const year = hit.year ? String(hit.year) : '';
    const foldedDraft = foldDiacritics(draftStr);
    return Boolean(
      firstSurname && firstSurname.length >= 2 && year
      && new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRe(firstSurname)}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(foldedDraft)
      && new RegExp(`(?:^|[^\\p{N}])${escapeRe(year)}(?=$|[^\\p{N}])`, 'u').test(foldedDraft),
    );
  };

  const out = [];
  const seenUrls = new Set();
  if (Array.isArray(rawClues) && rawClues.length) {
    for (const raw of rawClues) {
      if (out.length >= 3) break;
      const rawRef = String(raw?.doi_or_url || '').trim().toLowerCase();
      const hit = byKey.get(normDoi(rawRef)) || byKey.get(rawRef);
      if (!hit || alreadyInDraft(hit)) continue;
      const url = paperUrlFor(hit);
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      out.push({
        kind: ['seminal', 'counter', 'replication'].includes(raw.kind) ? raw.kind : 'seminal',
        title: String(hit.title).slice(0, 140),
        year: hit.year ?? null,
        venue: String(hit.venue || '').slice(0, 80),
        doi: normDoi(hit.doi ?? hit.identifiers?.doi) || null,
        url,
        note: bounded(raw.note, 180) ? normalized(raw.note) : '',
      });
    }
    return out;
  }

  const counterRe = /\b(?:fail(?:ed|s)? to replicate|replication failure|null result|contradict(?:s|ed|ory)?|inconsistent with|no significant (?:effect|association|difference)|confound(?:ed|ing|er)|overestimat(?:e|ed|es)|unsuitable (?:as|for)|poor loading control|signal saturation)\b/i;
  const ranked = [];
  for (const hit of sessionHits) {
    if (!hit?.title || alreadyInDraft(hit)) continue;
    const url = paperUrlFor(hit);
    if (!url || seenUrls.has(url)) continue;
    const hitTerms = topicTerms(`${hit.title} ${hit.summary ?? ''}`);
    let overlap = 0;
    for (const t of draftTerms) if (hitTerms.has(t)) overlap++;
    if (draftTerms.size === 0 || overlap === 0) continue;

    const sig = hit.study_signals ?? {};
    const txt = `${hit.title} ${hit.summary ?? ''}`;
    let kind = null;
    let note = '';
    if (counterRe.test(txt)) {
      kind = 'counter';
      note = '本轮检索命中同主题反向结果或限制条件，核稿前建议确认适用边界。';
    } else if (sig.study_type === 'replication') {
      kind = 'replication';
      note = '本轮检索命中的独立复验研究，可补充对照依据。';
    } else if (sig.study_type === 'meta_analysis' || sig.study_type === 'systematic_review') {
      kind = 'seminal';
      note = '本轮检索命中的系统综述 / Meta 分析，可作为高等级背景文献补充。';
    }
    if (!kind) continue;
    seenUrls.add(url);
    ranked.push({
      score: (kind === 'counter' ? 3 : kind === 'replication' ? 2 : 1) + Math.min(overlap, 3) * 0.1,
      item: {
        kind,
        title: String(hit.title).slice(0, 140),
        year: hit.year ?? null,
        venue: String(hit.venue || '').slice(0, 80),
        doi: normDoi(hit.doi ?? hit.identifiers?.doi) || null,
        url,
        note,
      },
    });
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, 2).map(r => r.item);
}

function finalizeReviewSize(review, errorMsg) {
  if (Buffer.byteLength(JSON.stringify(review)) <= 7500) return review;
  if (review.patch_preview?.unified_diff) {
    review.patch_preview = { ...review.patch_preview, unified_diff: '' };
    if (Buffer.byteLength(JSON.stringify(review)) <= 7500) return review;
  }
  if (review.patch_preview) {
    delete review.patch_preview;
    if (Buffer.byteLength(JSON.stringify(review)) <= 7500) return review;
  }
  for (const row of review.items) for (const ref of row.evidence) { ref.before = ''; ref.after = ''; }
  if (Buffer.byteLength(JSON.stringify(review)) <= 7500) return review;
  if (review.related_clues || review.deep_review_handoff) {
    delete review.related_clues;
    delete review.deep_review_handoff;
    if (Buffer.byteLength(JSON.stringify(review)) <= 7500) return review;
  }
  return { ok: false, error: errorMsg };
}

function manuscriptReview(args, cards, sessionHits = []) {
  const { draft, sentences } = args;
  if (!bounded(draft, 4200) || !Array.isArray(sentences) || !sentences.length || sentences.length > 8)
    return { ok: false, error: 'Supply the original draft and one to eight sentences.' };
  const items = [];
  let cursor = 0;
  for (const row of sentences) {
    const original = row?.original ?? (sentences.length === 1 ? draft : '');
    if (!bounded(original, 4200)) return { ok: false, error: 'Identify each original sentence in the paragraph.' };
    const at = draft.indexOf(original, cursor);
    if (at < 0 || draft.slice(cursor, at).trim()) return { ok: false, error: 'Keep the original sentences in order.' };
    cursor = at + original.length;
    const keys = Array.isArray(row?.excerpts) ? [...new Set(row.excerpts)] : [];
    const refs = keys.map(key => sourceForSentence(key, cards));
    const hasProposedText = typeof row?.text === 'string' && Boolean(row.text.trim());
    if (hasProposedText && !row?.uncertainty) {
      if (!keys.length) {
        return { ok: false, error: 'Supply at least one verbatim bear_read excerpt for a verified sentence, or leave text empty and set uncertainty.' };
      }
      const unboundIdx = refs.findIndex(r => !r);
      if (unboundIdx >= 0) {
        return { ok: false, error: `Excerpt not found verbatim in this session's bear_read cards: ${JSON.stringify(String(keys[unboundIdx]).slice(0, 140))}. Call bear_read({ doi/url, quote }) to verify it first or pass an exact excerpt ID/quote from bear_read; if unverified, leave text empty and set uncertainty.` };
      }
    }
    const evidence = refs.filter(Boolean);
    const strippedProposal = hasProposedText ? row.text.replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/gu, '$1') : '';
    if (hasProposedText && !row?.uncertainty && /https?:\/\//iu.test(strippedProposal)) {
      return { ok: false, error: 'Write plain manuscript prose without bare URLs; cite papers only through bear_read excerpt IDs.' };
    }
    const unitMismatch = (text, evRefs) => {
      for (const m of text.matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(?:×|倍|times\b|-?fold\b|x\b)/giu)) {
        const esc = m[1].replaceAll('.', '\\.');
        const hasPct = evRefs.some(r => new RegExp(`(?<![\\d.])${esc}\\s*(?:%|％|percent|百分)`, 'iu').test(r.quote));
        const hasMul = evRefs.some(r => new RegExp(`(?<![\\d.])${esc}\\s*(?:×|x|倍|times\\b|-?fold\\b)`, 'iu').test(r.quote));
        if (hasPct && !hasMul) return '百分比与倍率单位不可混淆，请按原文单位改写或标为待核实。';
      }
      for (const m of text.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*(?:%|％|percent|百分)/giu)) {
        const esc = m[1].replaceAll('.', '\\.');
        const hasMul = evRefs.some(r => new RegExp(`(?<![\\d.])${esc}\\s*(?:×|x|倍|times\\b|-?fold\\b)`, 'iu').test(r.quote));
        const hasPct = evRefs.some(r => new RegExp(`(?<![\\d.])${esc}\\s*(?:%|％|percent|百分)`, 'iu').test(r.quote));
        if (hasMul && !hasPct) return '百分比与倍率单位不可混淆，请按原文单位改写或标为待核实。';
      }
      return null;
    };
    const issue = (!row?.uncertainty && bounded(strippedProposal, 1600) && evidence.length && evidence.length === refs.length && evidence.every(ref => ref.layout !== 'region'))
      ? (unitMismatch(strippedProposal, evidence) ?? checkBaselineFactors(strippedProposal, evidence))
      : null;
    const usable = !row?.uncertainty && !issue && bounded(strippedProposal, 1600) && evidence.length && evidence.length === refs.length && evidence.every(ref => ref.layout !== 'region');
    const revision = usable ? strippedProposal : '';
    const decision = usable ? (original === revision ? 'keep' : 'revise') : 'unverified';
    const reason = usable ? '' : issue ? issue : evidence.some(ref => ref.layout === 'region') ? '此处包含公式或复杂排版，请打开原页人工核对。' : bounded(row?.uncertainty, 360) ? row.uncertainty : '暂未在开放原文中定位到直接依据，建议核对原论文或补充链接。';
    items.push({ original, at, revision, decision, reason, evidence });
  }
  if (draft.slice(cursor).trim()) return { ok: false, error: 'Include every original sentence.' };
  const relatedClues = resolveRelatedClues(draft, args.related_clues, sessionHits);
  const hasCounter = relatedClues.some(c => c.kind === 'counter');
  const patchPreview = buildPatchPreview(draft, items);
  const review = {
    ok: true,
    format: 'crosscheck.review.v1',
    draft,
    items,
    done: args.done === true,
    patch_preview: patchPreview,
    ...(relatedClues.length ? { related_clues: relatedClues } : {}),
    ...(hasCounter ? { deep_review_handoff: 'bear-counter / bear-review' } : {}),
    id: digest([draft, items, relatedClues, args.done === true]),
  };
  return finalizeReviewSize(review, 'Split the paragraph or select shorter decisive passages.');
}

// Only the host can decide whether two reported quantities describe the same
// measurement. Once identified, the qualified wording must survive every export.
function numbers(text) {
  return normalized(text).match(/[+−-]?\d+(?:[.,]\d+)?/gu) ?? [];
}
function numericLiteral(value, clause, quote) {
  const multiple = typeof value === 'string' && /^(\d+(?:\.\d+)?)\s*(?:×|x|倍)$/iu.exec(value.trim());
  if (!multiple) return value;
  const magnitude = multiple[1], escaped = magnitude.replace('.', '\\.');
  const notation = new RegExp('(?<![\\d.])' + escaped + '\\s*(?:×|倍|times\\b|x\\b)', 'iu');
  return notation.test(clause) && notation.test(quote) ? magnitude : value;
}
function checkQualifications(item, revision, refs, cards) {
  if (!['consistent', 'different', 'unresolved'].includes(item.reporting) || (item.qualifications !== undefined && !Array.isArray(item.qualifications)))
    return 'Compare the sources and provide reporting and qualifications for this sentence.';
  if (item.reporting === 'unresolved') return 'Use decision unverified while source attribution is unresolved.';
  const bindings = item.qualifications ?? [];
  if (bindings.length > 12) return 'Use only decisive qualifications.';
  const wording = normalized(revision);
  for (const binding of bindings) {
    if (!Number.isInteger(binding?.evidence) || !bounded(binding.clause, 1000) || !bounded(binding.source, 120))
      return 'Each qualification needs an exact clause, source label and one-based evidence index.';
    const ref = refs[binding.evidence - 1], clause = normalized(binding.clause);
    if (!ref || !wording.includes(clause) || !clause.includes(normalized(binding.source)))
      return 'Put each source label and its finding together in the adoptable sentence, and bind that clause to its own quote.';
    if (binding.value !== undefined && (!bounded(binding.value, 48) ||
        !numbers(ref.quote).includes(binding.value) || !numbers(clause).includes(binding.value)))
      return 'The attributed numeric literal must occur in its own quoted passage and its manuscript clause.';
  }
  if (item.reporting === 'different') {
    const quantified = bindings.filter(binding => binding.value !== undefined);
    if (new Set(quantified.map(b => b.value)).size < 2 || new Set(quantified.map(b => normalized(b.source))).size < 2 ||
        new Set(quantified.map(b => refs[b.evidence - 1].quote)).size < 2)
      return 'Report each different value with its own named source and a distinct supporting excerpt, or mark the claim unverified.';
  }
  for (const [index, ref] of refs.entries()) {
    const caption = cards.get(ref.id)?.quote?.match(captionPattern);
    if (!caption) continue;
    const manuscriptValues = new Set(numbers(wording));
    const values = numbers(ref.quote.replace(caption[0], '')).filter(n => manuscriptValues.has(n));
    if (!values.length) continue;
    const label = /^(?:Table)/iu.test(caption[0]) ? '(?:table|表)' : '(?:figure|fig\\.?|图)';
    const sourceLabel = new RegExp(label + '\\s*' + caption[2] + '(?![a-z0-9])', 'iu');
    const attributed = bindings.filter(b => sourceLabel.test(b.source) && (b.evidence === index + 1 ||
      (refs[b.evidence - 1]?.url?.split('#')[0] === ref.url.split('#')[0] &&
       numbers(refs[b.evidence - 1].quote).some(n => values.includes(n) && numbers(b.clause).includes(n)))));
    // A table row can include control groups and other endpoints. Its entire
    // set of numbers need not be attributed again in a different clause.
    if (!attributed.some(b => numbers(b.clause).some(value => values.includes(value))))
      return 'Name the numbered table or figure in the manuscript clause containing its values and bind the clause to that excerpt.';
  }
  return null;
}

// Serialize only the requested measurements. The explanation remains in
// reason, and each comparator travels with its value through every export.
function comparisonWording(item, cards) {
  const c = item.comparison;
  if (item.decision !== 'revise' || item.reporting !== 'consistent' || item.wording !== undefined ||
      item.revision !== undefined || (item.evidence !== undefined && !Array.isArray(item.evidence)) || !bounded(c?.subject, 240) ||
      !Array.isArray(c.results) || !c.results.length || c.results.length > 6) return null;
  const zh = /\p{Script=Han}/u.test(c.subject);
  const wording = [{ text: c.subject.trim().replace(/[，,。.:：；;]+$/u, '') + (zh ? '：' : ': ') }];
  for (const [i, r] of c.results.entries()) {
    if (!bounded(r?.baseline, 140) || !bounded(r.result, 70) || !bounded(r.cite, 32) ||
        (r.anchor !== undefined && !bounded(r.anchor, 140)) || (r.quote !== undefined && !bounded(r.quote, 360)) ||
        /[；;。!?！？]/u.test(r.baseline + r.result) || numbers(r.result).length !== 1) return null;
    const clause = zh ? '相对 ' + r.baseline.trim() + ' ' + r.result.trim() : r.result.trim() + ' relative to ' + r.baseline.trim();
    const end = i + 1 === c.results.length ? (zh ? '。' : '.') : (zh ? '；' : '; ');
    const value = numbers(r.result)[0];
    let cite = r.cite;
    const quote = r.quote ?? item.evidence?.find(e => e?.id === cite && e.quote)?.quote;
    const card = cards?.get(cite);
    if (card && !quote) {
      const spans = reviewExcerpts(card.quote);
      const matches = spans.flatMap((s, index) => numbers(s).includes(value) ? [index] : []);
      if (matches.length === 1) cite += '.' + (matches[0] + 1);
    }
    wording.push({ text: clause + end, cite, quote, value });
  }
  return { ...item, evidence: [], wording };
}

// Inline IDs bind a clause without making the host write the same reference
// again in a separate array. Existing structured callers can still use indices.
function inlineEvidence(input) {
  if (!Array.isArray(input?.wording) || !input.wording.some(p => p?.cite)) return input;
  if (input.evidence !== undefined && !Array.isArray(input.evidence)) return null;
  const evidence = [...(input.evidence ?? [])], wording = [];
  for (const part of input.wording) {
    if (!part?.cite) { wording.push(part); continue; }
    if (!bounded(part.cite, 32)) return null;
    let index = evidence.findIndex(ref => ref?.id === part.cite && ref.quote === part.quote);
    if (index < 0) index = evidence.push({ id: part.cite, quote: part.quote }) - 1;
    if (part.evidence !== undefined && part.evidence !== index + 1) return null;
    wording.push({ ...part, evidence: index + 1 });
  }
  return { ...input, wording, evidence };
}

// Assemble the manuscript from the same parts that carry the evidence bindings.
// A shared label need not be copied into every parallel clause by the model.
function assembleWording(item, refs, cards) {
  if (item.wording === undefined) return item;
  if (!Array.isArray(item.wording) || !item.wording.length || item.wording.length > 16 ||
      item.qualifications?.length || item.revision) return null;
  const qualifications = [], clauses = [];
  for (const part of item.wording) {
    if (!bounded(part?.text, 1000)) return null;
    let clause = part.text;
    if (part.source !== undefined || part.value !== undefined || part.evidence !== undefined) {
      if (!Number.isInteger(part.evidence) || part.evidence < 1 || part.evidence > refs.length) return null;
      const ref = refs[part.evidence - 1];
      const caption = ref && cards?.get(ref.id)?.quote?.match(captionPattern);
      let source = part.source;
      if (source === undefined && caption) {
        const prefix = /^table$/iu.test(caption[1]) ? '表' : '图';
        source = /\p{Script=Han}/u.test(clause) ? prefix + ' ' + caption[2] : caption[1] + ' ' + caption[2];
      } else if (source === undefined && item.reporting === 'different') {
        source = clause.match(/(?:第?\s*\d+(?:\.\d+)*\s*节\s*)?正文|摘要|main text|abstract|results section/iu)?.[0]?.trim();
      }
      if (source !== undefined) {
        if (!bounded(source, 120)) return null;
        if (!normalized(clause).includes(normalized(source))) {
          const label = /\p{Script=Han}/u.test(clause + source) ? '（' + source + '）' : ' (' + source + ')';
          clause = clause.replace(/([。，、；：,.!?:;！？\s]*)$/u, (_, end) => label + end);
        }
        let value = numericLiteral(part.value, clause, ref?.quote ?? '');
        if (value === undefined && item.reporting === 'different' && ref) {
          const reported = numbers(ref.quote);
          const common = new Set(numbers(clause.replace(source, '')).filter(n => reported.includes(n)));
          if (common.size === 1) value = [...common][0];
        }
        qualifications.push({ clause, source, value, evidence: part.evidence });
      } else if (part.value !== undefined && ref && (!bounded(part.value, 48) ||
        !numbers(clause).includes(part.value) || !numbers(ref.quote).includes(part.value))) return null;
    }
    clauses.push(clause);
  }
  const revision = clauses.join('');
  if (item.decision === 'keep' && revision !== item.original) return null;
  return { ...item, revision, qualifications };
}

// A reader window may end mid-sentence. Complete an indexed excerpt only
// from a second, overlapping verbatim passage at the exact same document
// position and URL. A matching number elsewhere on the page is insufficient.
function completeExcerpt(ref, cards, value) {
  if (!ref || !value || numbers(ref.quote).includes(value)) return ref;
  const original = cards.get(ref.id);
  if (!Number.isSafeInteger(original.char_start) || !normalized(original.quote).endsWith(ref.quote)) return ref;
  const end = original.char_start + original.quote.length;
  for (const [id, card] of cards) {
    if (id === ref.id || card.open_url !== ref.url || !Number.isSafeInteger(card.char_start) ||
        card.char_start <= original.char_start || card.char_start >= end - 40) continue;
    const overlap = end - card.char_start;
    if (card.quote.slice(0, overlap) !== original.quote.slice(-overlap)) continue;
    const first = reviewExcerpts(card.quote)[0];
    if (!first || !numbers(first).includes(value) ||
        !normalized(ref.quote).endsWith(normalized(card.quote.slice(0, overlap)))) continue;
    return resolveEvidence({ id, quote: first, focus: ref.focus }, cards);
  }
  return ref;
}

// The host model supplies its judgment. Source text and locations are always
// resolved from a bounded, session-local ledger of actual reader returns.
export function createReviewLedger() {
  const owners = new Map();
  const comparisonsByCard = new WeakMap();
  function remember(owner, result) {
    if (!owner || !['ready', 'partial', 'abstract_only'].includes(result.status)) return result;
    const cards = owners.get(owner) ?? new Map();
    owners.delete(owner);
    owners.set(owner, cards);
    if (owners.size > 64) owners.delete(owners.keys().next().value);
    const marked = result.evidence_cards.map(card => {
      const trustedLocal = card.origin === 'local_project' && Boolean(card.source_sha256)
        && /^bear-local:\/\/[A-Za-z0-9_.-]+#page=[1-9]\d*$/.test(String(card.open_url || ''));
      if ((!card.open_url?.startsWith('https://') && !trustedLocal) || (!card.quote && card.layout !== 'region')) return card;
      const id = digest([card.open_url, card.char_start, card.quote, card.read_scope]);
      cards.delete(id);
      const stable = annotateEvidenceCard({ ...card, evidence_id: id });
      cards.set(id, stable);
      if (cards.size > 96) cards.delete(cards.keys().next().value);
      return stable;
    });
    const comparisons = result.wording_check ? numericComparisons(marked) : [];
    if (comparisons.length) {
      for (const card of marked) {
        const original = cards.get(card.evidence_id);
        if (original) comparisonsByCard.set(original, comparisons);
      }
    }
    return { ...result, evidence_cards: marked, ...(comparisons.length ? { numeric_comparisons: comparisons } : {}) };
  }

  function finish(owner, args, sessionHits = []) {
    if (args?.sentences !== undefined) return manuscriptReview(args, owners.get(owner), sessionHits);
    const reject = error => ({ ok: false, error });
    if (!bounded(args?.draft, 4200) || !Array.isArray(args.items) || !args.items.length || args.items.length > 8)
      return reject('Provide draft with sentences (sentence mode) or set audit_mode="batch_citations" for .md/.tex/.bib citation checking.');
    const rows = [];
    let cursor = 0;
    for (const raw of args.items) {
      const single = args.items.length === 1 && !/[。！？!?]\s*\S|\.\s+[A-Z]/u.test(args.draft);
      let row = single && raw && raw.original === undefined ? { ...raw, original: args.draft } : raw;
      if (row?.comparison !== undefined) {
        row = comparisonWording(row, owners.get(owner));
        if (!row) return reject('Use one subject, then baseline/result/cite for each comparison. Copy ONE magnitude with its original unit from the passage; do not convert between percent and a ratio. Omit wording and revision.');
      }
      if (row?.decision === 'revise' && row.reporting === 'consistent' && Array.isArray(row.wording) && !row.evidence?.length) {
        const parts = row.wording;
        // Punctuation cannot constitute evidence or invalidate an otherwise
        // well-supported correction when an incidental citation is stale.
        row = { ...row, wording: parts.map(p => typeof p?.text === 'string' && /^[\s\p{P}]+$/u.test(p.text) ? { text: p.text } : p) };
      }
      const input = inlineEvidence(row);
      if (!Array.isArray(input?.evidence) || input.evidence.length > 6) return reject('Use zero to six decisive quotations per sentence.');
      const evidence = input.evidence.map(ref => resolveEvidence(ref, owners.get(owner)));
      if (Array.isArray(input.wording)) {
        for (const part of input.wording) {
          const index = part?.evidence - 1;
          if (typeof input.evidence[index]?.id === 'string' && input.evidence[index].id.includes('.') && typeof part?.value === 'string') {
            evidence[index] = completeExcerpt(evidence[index], owners.get(owner), part.value);
          }
        }
      }
      if (input.comparison) {
        for (const [i, measure] of input.comparison.results.entries()) {
          const ref = evidence[input.wording[i + 1].evidence - 1];
          if (!ref) continue;
          const magnitude = numbers(measure.result)[0];
          const otherRows = input.comparison.results.filter((r, j) => j !== i);
          const shared = otherRows.filter(r => r.cite === measure.cite);
          const competing = otherRows.filter(r => numbers(r.result)[0] !== magnitude &&
            numbers(ref.quote).includes(numbers(r.result)[0]));
          if (shared.length || competing.length) {
            const label = normalized(measure.anchor ?? measure.baseline).toLowerCase();
            const clauses = ref.quote.toLowerCase().split(/[;；。!?！？]|\band\b/iu);
            const anchored = clauses.some(c => c.includes(label) && numbers(c).includes(magnitude) &&
              competing.every(r => !numbers(c).includes(numbers(r.result)[0])) &&
              shared.every(r => !c.includes(normalized(r.anchor ?? r.baseline).toLowerCase()) ||
                (numbers(r.result)[0] === magnitude && numbers(c).every(v => v === magnitude))));
            if (!anchored) return reject('Multiple comparisons share an excerpt. Give its short verbatim clause for each pair and the original comparator spelling (anchor if translated), or leave it unverified.');
          }
          const n = numbers(measure.result)[0].replaceAll('.', '\\.');
          const percent = /%|％|percent|百分/u.test(measure.result.toLowerCase());
          const reportedPercent = new RegExp('(?<![\\d.])' + n + '\\s*(?:%|％|percent)', 'iu').test(ref.quote);
          // OCR may lose a multiply sign, but a percent is still a different unit.
          if (percent !== reportedPercent) return reject('Use the magnitude and unit reported for this comparator in its cited excerpt.');
        }
      }
      const item = assembleWording(input, evidence, owners.get(owner));
      if (!item) return reject('Use wording parts only, each with text; attributed parts need source and evidence. For a change use revise.');
      if (!bounded(item?.original, 1000) || !decisions.has(item.decision) || !bounded(item.reason, 300))
        return reject('Each item needs an original sentence, decision and short reason.');
      const at = args.draft.indexOf(item.original, cursor);
      if (at < 0 || args.draft.slice(cursor, at).trim()) return reject('Cover the original draft in order; copy each original sentence exactly, including punctuation and citation markers.');
      cursor = at + item.original.length;
      let decision = item.decision, reason = item.reason, revision = '';
      if (decision !== 'unverified' && (!evidence.length || evidence.includes(null))) {
        decision = 'unverified';
        reason = '这项判断缺少能与本会话阅读记录逐字核对的原句。';
      }
      if (decision === 'revise' && !bounded(item.revision, 1000)) return reject('A revision needs one replacement sentence.');
      if (decision === 'keep') revision = item.original;
      if (decision === 'revise') {
        // Render all outbound citations from the ledger. The proposed prose
        // sometimes repeats Markdown citations that the client already adds.
        revision = item.revision.replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/gu, '$1');
        if (/https?:\/\//iu.test(revision)) return reject('Write plain manuscript prose. Supply links only through evidence IDs.');
      }
      const refs = evidence.filter(Boolean);
      if (revision) {
        const issue = checkQualifications(item, revision, refs, owners.get(owner)) ?? checkBaselineFactors(revision, refs);
        if (issue) return reject(issue);
        const manuscriptNumbers = numbers(revision);
        for (const ref of refs) {
          const rawCard = owners.get(owner)?.get(ref.id);
          const pairs = comparisonsByCard.get(rawCard) ?? [];
          for (const pair of pairs) {
            if (ref.url.split('#')[0] !== pair.version) continue;
            const included = pair.reports.filter(r => manuscriptNumbers.includes(r.value));
            if (included.length !== 1 || !numbers(ref.quote).includes(included[0].value)) continue;
            if (!pair.reports.some(r => r.id.startsWith(ref.id + '.')) && !captionPattern.test(rawCard.quote)) continue;
            const ruledOut = bounded(item.scope_note, 240) && revision.includes(item.scope_note) &&
              pair.reports.every(r => refs.some(e => e.id === r.id.split('.')[0] && numbers(e.quote).includes(r.value)));
            if (!ruledOut) return reject('Check both reported values before adoption: ' + JSON.stringify(pair.reports) +
              '. For the same endpoint include both attributed values in this sentence. For different populations or conditions bind both excerpts and give scope_note verbatim in the sentence. Otherwise mark unverified.');
          }
        }
      }
      for (const ref of refs) if (!item.original.includes(ref.focus) && !revision.includes(ref.focus)) ref.focus = '';
      rows.push({ original: item.original, at, decision, reason, revision, evidence: refs });
    }
    if (args.draft.slice(cursor).trim()) return reject('The end of the draft has no decision. Include an unverified item if needed.');
    const relatedClues = resolveRelatedClues(args.draft, args.related_clues, sessionHits);
    const hasCounter = relatedClues.some(c => c.kind === 'counter');
    const review = {
      ok: true,
      format: 'crosscheck.review.v1',
      id: digest([args.draft, rows, relatedClues, args.done === true]),
      draft: args.draft,
      items: rows,
      patch_preview: buildPatchPreview(args.draft, rows),
      ...(relatedClues.length ? { related_clues: relatedClues } : {}),
      ...(hasCounter ? { deep_review_handoff: 'bear-counter / bear-review' } : {}),
    };
    return finalizeReviewSize(review, 'Review exceeds the host display limit. Split the paragraph or use shorter exact quotations.');
  }
  function getCards(owner) {
    return [...(owners.get(owner)?.values() ?? [])];
  }

  return { remember, finish, getCards };
}
