import { visualLocatorText } from './passage-link.mjs';
import { createHash } from 'node:crypto';
import { checkBaselineFactors, numericComparisons, reviewExcerpts } from './review-excerpts.mjs';
import { alignSentenceInDraft, isSafeFormattingGap } from './sentence-align.mjs';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  annotateEvidenceCard,
  calculationGate,
  evaluateSemanticClaimGates,
  identifierSubsetGate,
  identifiersFromRecords,
  identifiersFromText,
  stableEvidenceKey,
} from './workflow-gates.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const normalized = text => text.replace(/\s+/gu, ' ').trim();
const compact = text => text.replace(/\s+/gu, '');
const captionPattern = /^\s*(Table|Figure|Fig\.)\s*([A-Z]?\d+[a-z]?)\s*[:.]/iu;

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

export function userReferencedPath(messages, rawPath) {
  const s = String(rawPath ?? '').trim();
  if (!s || !Array.isArray(messages)) return false;
  const base = s.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || '';
  return messages.some(message => {
    if (message.role !== 'user' || message.source?.kind !== 'user') return false;
    const body = message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    return body.includes(s) || (base.length >= 3 && body.includes(base));
  });
}

function bounded(value, limit) {
  return typeof value === 'string' && value.trim() && value.length <= limit;
}

function numbers(text) {
  return normalized(String(text ?? '')).match(/[+−-]?\d+(?:[.,]\d+)?/gu) ?? [];
}

function claimNumbers(text) {
  const clean = String(text ?? '')
    .replace(/https?:\/\/\S+|10\.\d{4,9}\/\S+|\b(?:pmid|arxiv)\s*[:：#]?\s*\S+/giu, ' ')
    .replace(/\b(?:table|figure|fig\.?|section|page|p\.)\s*[A-Z]?\d+[a-z]?\b|[表图]\s*\d+/giu, ' ');
  const all = numbers(clean);
  const nonYear = all.filter(n => !/^(?:19|20)\d{2}$/.test(n));
  return nonYear.length ? nonYear : all;
}

const STOP_WORDS = new Set([
  'that', 'this', 'with', 'from', 'study', 'using', 'were', 'have', 'which', 'vs',
  'and', 'the', 'for', 'into', 'between', 'than', 'also', 'after', 'before', 'found', 'showed',
]);

function contentTerms(text) {
  return new Set(
    String(text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .match(/[a-z]{4,}|[\u3400-\u9fff]{2,}/gu)
      ?.filter(w => !STOP_WORDS.has(w)) ?? [],
  );
}

function resolveEvidence(ref, cards) {
  const match = typeof ref?.id === 'string' && /^([a-f0-9]{16})(?:\.([1-9]\d{0,3}))?$/u.exec(ref.id);
  const card = match && cards?.get(match[1]);
  if (!card) return null;
  const indexed = match[2] ? reviewExcerpts(card.quote)[Number(match[2]) - 1] : undefined;
  if (match[2] && !indexed) return null;
  const selected = ref.quote ?? indexed ?? (typeof card.quote === 'string' ? normalized(card.quote) : undefined);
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
  return {
    id, evidence_key: card.evidence_key ?? stableEvidenceKey(card), quote: '', layout: 'region',
    region: card.region, url: card.open_url, page: card.page,
    title: card.title?.slice(0, 180) || '', scope: card.read_scope,
  };
}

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
      const phrase = wanted.slice(i, i + 5);
      if (!phrase.some(w => /^\d/u.test(w)) || !phrase.some(w => /^\p{L}{4}/u.test(w))) continue;
      if (actual.includes(' ' + phrase.join(' ') + ' ')) {
        documents.add(card.open_url.split('#')[0]);
        let n = 5;
        while (i + n < wanted.length && actual.includes(' ' + wanted.slice(i, i + n + 1).join(' ') + ' ')) n++;
        if (n > length || (n === length && card.page < best.page)) {
          best = manualReference(id, card);
          length = n;
        }
      }
    }
  }
  return documents.size === 1 ? best : null;
}

function selectUniqueSubExcerpt(cardId, card, sentenceText, cards) {
  const spans = reviewExcerpts(card.quote);
  if (!spans.length) return null;
  if (spans.length === 1) return resolveEvidence({ id: `${cardId}.1` }, cards);
  const wantedNums = claimNumbers(sentenceText);
  const wantedTerms = contentTerms(sentenceText);
  const termOverlap = span => {
    const st = contentTerms(span);
    let hits = 0;
    for (const t of wantedTerms) if (st.has(t)) hits++;
    return hits;
  };
  let candidates = [];
  if (wantedNums.length) {
    const allNum = spans.flatMap((s, idx) => wantedNums.every(n => numbers(s).includes(n)) ? [idx] : []);
    if (allNum.length === 1) return resolveEvidence({ id: `${cardId}.${allNum[0] + 1}` }, cards);
    if (allNum.length > 1) {
      candidates = allNum;
    } else {
      const anyNum = spans.flatMap((s, idx) => wantedNums.some(n => numbers(s).includes(n)) ? [idx] : []);
      if (anyNum.length === 1) return resolveEvidence({ id: `${cardId}.${anyNum[0] + 1}` }, cards);
      candidates = anyNum;
    }
  } else {
    candidates = spans.map((_, idx) => idx);
  }
  if (!candidates.length || !wantedTerms.size) return null;
  const scored = candidates.map(idx => ({ idx, score: termOverlap(spans[idx]) })).filter(r => r.score > 0);
  if (scored.length === 1) return resolveEvidence({ id: `${cardId}.${scored[0].idx + 1}` }, cards);
  if (scored.length > 1) {
    scored.sort((a, b) => b.score - a.score);
    if (wantedNums.length && scored[0].score > scored[1].score) {
      return resolveEvidence({ id: `${cardId}.${scored[0].idx + 1}` }, cards);
    }
  }
  return null;
}

function sourceForSentence(key, cards, sentenceText = '') {
  if (!bounded(key, 360) || !cards) return null;
  if (/^[a-f0-9]{16}(?:\.\d+)?$/u.test(key)) {
    if (!key.includes('.')) {
      const card = cards.get(key);
      if (!card) return null;
      if (card.layout === 'region') return manualReference(key, card);
      const whole = typeof card.quote === 'string' ? normalized(card.quote) : '';
      if (whole && whole.length <= 360) return resolveEvidence({ id: key, quote: whole }, cards);
      return selectUniqueSubExcerpt(key, card, sentenceText, cards);
    }
    return resolveEvidence({ id: key }, cards);
  }
  const matches = new Map();
  for (const id of cards.keys()) {
    const ref = resolveEvidence({ id, quote: key }, cards);
    if (ref) matches.set(ref.url, ref);
  }
  return matches.size === 1 ? matches.values().next().value : matches.size ? null : locateManualRegion(key, cards);
}

const VALID_DOI_RE = /^10\.\d{4,9}\/\S+$/i;
const normDoi = raw => {
  let s = String(raw ?? '').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi\s*[:：]?\s*/i, '').replace(/[.,;:\]]+$/, '').toLowerCase();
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
  const fitsBytes = () => Buffer.byteLength(JSON.stringify(review)) <= 7400;
  const fitsChars = () => JSON.stringify(review).length < 7800;
  if (fitsBytes()) return review;
  if (review.patch_preview?.unified_diff) {
    review.patch_preview = { ...review.patch_preview, unified_diff: '' };
    if (fitsBytes()) return review;
  }
  for (const row of review.items) for (const ref of row.evidence) { ref.before = ''; ref.after = ''; }
  if (fitsBytes()) return review;
  if (review.patch_preview?.revised_paragraph) {
    review.patch_preview = { ...review.patch_preview, revised_paragraph: '' };
    if (fitsBytes()) return review;
  }
  if (review.related_clues || review.deep_review_handoff) {
    delete review.related_clues;
    delete review.deep_review_handoff;
    if (fitsBytes()) return review;
  }
  if (fitsChars()) return review;
  return { ok: false, error: errorMsg };
}

const GATE_CODE_BY_SIGNAL = Object.freeze({
  g1_untraced_number: 'G1_untraced_number',
  g2_subgroup_cue_dropped: 'G2_subgroup_dropped',
  g3_polarity_divergence: 'G3_polarity_flip',
  g4_causal_upgrade: 'G4_causal_upgrade',
});

function diagnosticSignalsForSentence(index, text, evidence) {
  return evaluateSemanticClaimGates(text, evidence, {
    sentenceIndex: index,
  }).signals.map(({ sentence, signal, value }) => ({ sentence, signal, ...(value !== undefined ? { value } : {}) }));
}

function allowedIdentifiersForSentence(evidence, cards, sessionHits) {
  const boundCards = evidence.map(ref => cards?.get(ref.id) ?? ref).filter(Boolean);
  const cardIds = new Set(identifiersFromRecords(boundCards));
  const matchedSessionRecords = [];
  for (const hit of sessionHits) {
    const hitIds = identifiersFromRecords([hit]);
    if (hitIds.some(id => cardIds.has(id))) {
      matchedSessionRecords.push(hit);
      if (Array.isArray(hit.structured_fields?.related_versions)) {
        for (const rel of hit.structured_fields.related_versions) {
          if (rel?.doi) matchedSessionRecords.push({ doi: rel.doi });
          if (rel?.arxiv) matchedSessionRecords.push({ identifiers: { arxiv: rel.arxiv } });
        }
      }
    }
  }
  return identifiersFromRecords([...boundCards, ...matchedSessionRecords]);
}

function checkSentenceHardGates(index, rawText, strippedProposal, evidence, cards, comparisonsByCard, sessionHits) {
  // G5: Sentence-level bound evidence & session-confirmed version identifier attribution check
  const foundIds = identifiersFromText(rawText);
  if (foundIds.length) {
    const allowedIds = allowedIdentifiersForSentence(evidence, cards, sessionHits);
    const idGate = identifierSubsetGate(rawText, allowedIds);
    if (!idGate.passed) {
      return {
        index,
        code: 'G5_identifier_mismatch',
        detail: `Sentence ${index + 1} cites unverified or unbound identifier(s) (${idGate.unknown.join(', ')}); bind an excerpt from that paper or remove the unverified identifier.`,
        downgradeReason: `稿句包含未绑定至所引原文摘录的标识符（${idGate.unknown.join(', ')}），已自动降为待核实。`,
      };
    }
  }
  // Calculation gate: explicit equation or relative percentage change mismatch
  const calc = calculationGate(strippedProposal);
  if (!calc.passed) {
    return {
      index,
      code: 'calculation_mismatch',
      detail: `Sentence ${index + 1} contains an inconsistent explicit calculation (${calc.issues.join('; ')}); fix the calculation or leave text empty with uncertainty.`,
      downgradeReason: `稿句显式算式或相对变化幅度与数值不一致（${calc.issues[0]}），已自动降为待核实。`,
    };
  }
  // G6: Competing dual-value conflict for the same endpoint phrase within the same paper
  const manuscriptNumbers = numbers(strippedProposal);
  for (const ref of evidence) {
    const rawCard = cards?.get(ref.id);
    const pairs = (rawCard && comparisonsByCard?.get(rawCard)) ?? [];
    for (const pair of pairs) {
      if (ref.url?.split('#')[0] !== pair.version) continue;
      const included = pair.reports.filter(r => manuscriptNumbers.includes(r.value));
      if (included.length !== 1 || !numbers(ref.quote).includes(included[0].value)) continue;
      if (!pair.reports.some(r => r.id.startsWith(ref.id + '.')) && !captionPattern.test(rawCard?.quote ?? '')) continue;
      const bothBound = pair.reports.every(r => evidence.some(e => e.id === r.id.split('.')[0] && numbers(e.quote).includes(r.value)));
      if (!bothBound) {
        return {
          index,
          code: 'G6_competing_values',
          detail: `Sentence ${index + 1} reports only one of competing values for "${pair.phrase}" (${JSON.stringify(pair.reports)}); bind both excerpts and state the qualifying condition, or leave text empty with uncertainty.`,
          downgradeReason: `原文同一指标存在多处不同数值（${pair.reports.map(r => r.value).join(' vs ')}），未同时绑定并交代限定条件，已自动降为待核实。`,
        };
      }
    }
  }
  // Calibrated G1~G4 semantic & numerical gates: strictly check directly bound excerpts (no silent cross-card numeric pass!)
  const semantic = evaluateSemanticClaimGates(strippedProposal, evidence, {
    sentenceIndex: index,
  });
  if (!semantic.passed && semantic.signals.length > 0) {
    const first = semantic.signals[0];
    if (first.signal === 'g1_untraced_number' && cards?.size) {
      const boundIds = new Set(evidence.map(r => r.id));
      const boundBaseUrls = new Set(evidence.map(r => r?.url?.split('#')[0]).filter(Boolean));
      const otherSamePaper = [...cards.values()].filter(c => c?.quote && !boundIds.has(c.evidence_id) && boundBaseUrls.has(c.open_url?.split('#')[0]));
      if (otherSamePaper.length) {
        const relaxed = evaluateSemanticClaimGates(strippedProposal, evidence, {
          sentenceIndex: index,
          numericEvidenceRefs: [...evidence, ...otherSamePaper],
        });
        if (!relaxed.signals.some(s => s.signal === 'g1_untraced_number')) {
          const hitCardIds = otherSamePaper
            .filter(c => !evaluateSemanticClaimGates(String(first.value ?? ''), [{ quote: c.quote }]).signals.some(s => s.signal === 'g1_untraced_number'))
            .map(c => c.evidence_id)
            .slice(0, 3);
          const hintIds = hitCardIds.length ? hitCardIds.join(', ') : otherSamePaper[0].evidence_id;
          return {
            index,
            code: 'G1_untraced_number',
            detail: `Sentence ${index + 1} states a number (${first.value}) that is not in the bound excerpt(s), though it appears in another read card (${hintIds}) from the same paper. Verify that it belongs to the same endpoint/group and explicitly bind that excerpt ID in excerpts, or fix the number / leave text empty with uncertainty.`,
            downgradeReason: `稿句数值（${first.value}）未出现在当前绑定的原文摘录中（仅见于同篇其他段落，可能属于不同指标或分组），已自动降为待核实。`,
          };
        }
      }
    }
    return {
      index,
      code: GATE_CODE_BY_SIGNAL[first.signal] || first.signal,
      detail: `${first.detail} Fix the sentence to match the bound excerpt or leave text empty with uncertainty.`,
      downgradeReason: first.downgradeReason,
    };
  }
  return null;
}

function unitMismatch(text, evRefs) {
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
}

function manuscriptReview({ owner, args, cards, sessionHits = [], comparisonsByCard, gateAttempts }) {
  const { draft, sentences } = args;
  if (!bounded(draft, 4200) || !Array.isArray(sentences) || !sentences.length || sentences.length > 8) {
    return { ok: false, error: 'Supply the original draft and one to eight sentences.' };
  }
  const items = [];
  const hardViolations = [];
  const diagnosticsSignals = [];
  let cursor = 0;
  for (const [i, row] of sentences.entries()) {
    const submittedOriginal = row?.original ?? (sentences.length === 1 ? draft : '');
    if (!bounded(submittedOriginal, 4200)) return { ok: false, error: 'Identify each original sentence in the paragraph.' };
    const aligned = alignSentenceInDraft(draft, cursor, submittedOriginal);
    if (!aligned) return { ok: false, error: 'Keep the original sentences in order.' };
    const { at, end: nextCursor, rawOriginal, fuzzyAligned } = aligned;
    cursor = nextCursor;
    const hasProposedText = typeof row?.text === 'string' && Boolean(row.text.trim());
    const hintText = hasProposedText ? row.text : rawOriginal;
    const keys = Array.isArray(row?.excerpts) ? [...new Set(row.excerpts)] : [];
    const refs = keys.map(key => sourceForSentence(key, cards, hintText));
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
    const canVerify = !row?.uncertainty && bounded(strippedProposal, 1600) && evidence.length && evidence.length === refs.length && evidence.every(ref => ref.layout !== 'region');
    const issue = canVerify ? (unitMismatch(strippedProposal, evidence) ?? checkBaselineFactors(strippedProposal, evidence)) : null;
    const usable = Boolean(canVerify && !issue);
    if (usable) {
      const violation = checkSentenceHardGates(i, row.text, strippedProposal, evidence, cards, comparisonsByCard, sessionHits);
      if (violation) hardViolations.push(violation);
      diagnosticsSignals.push(...diagnosticSignalsForSentence(i, strippedProposal, evidence));
    }
    const unchanged = rawOriginal === strippedProposal || (fuzzyAligned && normalized(submittedOriginal) === normalized(strippedProposal));
    const decision = usable ? (unchanged ? 'keep' : 'revise') : 'unverified';
    const revision = decision === 'unverified' ? '' : (unchanged ? rawOriginal : strippedProposal);
    const abstractOnlyContext = evidence.some(ref => ref.scope === 'abstract_only')
      || (!evidence.length && sessionHits.some(h => h?.open_access === false || ['abstract', 'metadata_only'].includes(h?.claim_scope)));
    const reason = usable
      ? ''
      : issue
        ? issue
        : evidence.some(ref => ref.layout === 'region')
          ? '此处包含公式或复杂排版，请打开原页人工核对。'
          : bounded(row?.uncertainty, 360)
            ? row.uncertainty
            : abstractOnlyContext
              ? '该文献未开放全文（仅公开摘要/题录，无法核对正文或分表）；若已下载原 PDF，放入本地文献库目录即可免联网定位原页核查。'
              : '暂未在开放原文中定位到直接依据，建议核对原论文或补充链接。';
    items.push({ original: rawOriginal, at, revision, decision, reason, evidence });
  }
  if (!isSafeFormattingGap(draft.slice(cursor))) return { ok: false, error: 'Include every original sentence.' };

  const attemptKey = `${String(owner ?? 'default')}:${digest(normalized(draft))}`;
  if (hardViolations.length) {
    const attempt = (gateAttempts.get(attemptKey) ?? 0) + 1;
    gateAttempts.delete(attemptKey);
    gateAttempts.set(attemptKey, attempt);
    if (gateAttempts.size > 128) gateAttempts.delete(gateAttempts.keys().next().value);
    if (attempt === 1) {
      return { ok: false, error: hardViolations.map(v => v.detail).join(' ') };
    }
    for (const v of hardViolations) {
      const target = items[v.index];
      if (target) {
        target.decision = 'unverified';
        target.revision = '';
        target.reason = v.downgradeReason;
      }
    }
  } else {
    gateAttempts.delete(attemptKey);
  }

  for (const item of items) {
    if (item.decision === 'unverified') item.revision = '';
  }

  const relatedClues = resolveRelatedClues(draft, args.related_clues, sessionHits);
  const hasCounter = relatedClues.some(c => c.kind === 'counter');
  const patchPreview = buildPatchPreview(draft, items);
  const sectionId = typeof args.section_id === 'string' && /^[a-zA-Z0-9_.:-]{1,48}$/.test(args.section_id.trim())
    ? args.section_id.trim()
    : '';
  const chunkIndex = Number.isInteger(args.chunk_index) && args.chunk_index >= 1 && args.chunk_index <= 50
    ? args.chunk_index
    : null;
  const chunkTotal = Number.isInteger(args.chunk_total) && args.chunk_total >= (chunkIndex ?? 1) && args.chunk_total <= 50
    ? args.chunk_total
    : null;
  const sourceFile = typeof args.source_file === 'string' && args.source_file.trim()
    ? args.source_file.trim()
    : '';
  const review = {
    ok: true,
    format: 'crosscheck.review.v1',
    draft,
    items,
    done: args.done === true,
    patch_preview: patchPreview,
    ...(sectionId ? { section_id: sectionId } : {}),
    ...(chunkIndex !== null ? { chunk_index: chunkIndex } : {}),
    ...(chunkTotal !== null ? { chunk_total: chunkTotal } : {}),
    ...(sourceFile ? { source_file: sourceFile } : {}),
    ...(relatedClues.length ? { related_clues: relatedClues } : {}),
    ...(hasCounter ? { deep_review_handoff: 'bear-counter / bear-review' } : {}),
    ...(diagnosticsSignals.length ? { diagnostics_signals: diagnosticsSignals } : {}),
    id: digest([draft, items, relatedClues, args.done === true, sectionId, chunkIndex, chunkTotal]),
  };
  return finalizeReviewSize(review, 'Split the paragraph or select shorter decisive passages.');
}

export function createReviewLedger({ stateRoot = null, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  const owners = new Map();
  const comparisonsByCard = new WeakMap();
  const gateAttempts = new Map();
  const ledgerDir = stateRoot ? join(stateRoot, 'review-ledger') : '';
  const flushTimers = new Map();

  const recomputeComparisonsForCards = cardsMap => {
    const byPaper = new Map();
    for (const c of cardsMap.values()) {
      const base = c?.open_url?.split('#')[0];
      if (!base) continue;
      const arr = byPaper.get(base) ?? [];
      arr.push(c);
      byPaper.set(base, arr);
    }
    for (const group of byPaper.values()) {
      if (group.length > 1) {
        const comps = numericComparisons(group);
        if (comps.length) for (const c of group) comparisonsByCard.set(c, comps);
      }
    }
  };

  const hydrateReady = ledgerDir
    ? (async () => {
        const now = Date.now();
        for (const name of await readdir(ledgerDir).catch(() => [])) {
          if (!name.endsWith('.json')) continue;
          const fp = join(ledgerDir, name);
          const st = await stat(fp).catch(() => null);
          if (!st || now - st.mtimeMs > ttlMs) { await unlink(fp).catch(() => {}); continue; }
          const doc = JSON.parse(await readFile(fp, 'utf8').catch(() => 'null'));
          if (!doc?.owner || !Array.isArray(doc.cards)) continue;
          const existing = owners.get(doc.owner) ?? new Map();
          for (const card of doc.cards) {
            if (card?.evidence_id && !existing.has(card.evidence_id)) existing.set(card.evidence_id, card);
          }
          owners.set(doc.owner, existing);
          recomputeComparisonsForCards(existing);
        }
      })().catch(() => {})
    : Promise.resolve();

  let disposed = false;
  function schedulePersist(owner) {
    if (!ledgerDir || disposed || flushTimers.has(owner)) return;
    const t = setTimeout(() => {
      flushTimers.delete(owner);
      if (disposed || (stateRoot && !existsSync(stateRoot))) return;
      const cards = owners.get(owner);
      if (!cards) return;
      const fp = join(ledgerDir, `${digest(String(owner))}.json`);
      const tmp = `${fp}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
      const payload = JSON.stringify({ owner, updated_at: Date.now(), cards: [...cards.values()] });
      void mkdir(ledgerDir, { recursive: true })
        .then(() => { if (!disposed && existsSync(stateRoot)) return writeFile(tmp, payload, 'utf8'); })
        .then(() => { if (!disposed && existsSync(tmp)) return rename(tmp, fp); })
        .catch(() => unlink(tmp).catch(() => {}));
    }, 35);
    t.unref?.();
    flushTimers.set(owner, t);
  }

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
      if (cards.size > 256) cards.delete(cards.keys().next().value);
      return stable;
    });
    const baseUrls = new Set(marked.map(c => c.open_url?.split('#')[0]).filter(Boolean));
    const samePaperCards = baseUrls.size
      ? [...cards.values()].filter(c => baseUrls.has(c.open_url?.split('#')[0]))
      : marked;
    const poolComparisons = (result.wording_check || samePaperCards.length > 1)
      ? numericComparisons(samePaperCards)
      : [];
    if (poolComparisons.length) {
      for (const card of samePaperCards) {
        const original = cards.get(card.evidence_id);
        if (original) comparisonsByCard.set(original, poolComparisons);
      }
    }
    const immediateComparisons = result.wording_check ? numericComparisons(marked) : [];
    schedulePersist(owner);
    return {
      ...result,
      evidence_cards: marked,
      ...(immediateComparisons.length ? { numeric_comparisons: immediateComparisons } : {}),
    };
  }

  function finish(owner, args, sessionHits = []) {
    if (args?.sentences === undefined) {
      return { ok: false, error: 'Provide draft with sentences (sentence mode) or set audit_mode="batch_citations" for .md/.tex/.bib citation checking.' };
    }
    return manuscriptReview({
      owner,
      args,
      cards: owners.get(owner),
      sessionHits,
      comparisonsByCard,
      gateAttempts,
    });
  }

  function getCards(owner) {
    return [...(owners.get(owner)?.values() ?? [])];
  }

  function close() {
    disposed = true;
    for (const t of flushTimers.values()) clearTimeout(t);
    flushTimers.clear();
  }

  return { remember, finish, getCards, ready: hydrateReady, close };
}
