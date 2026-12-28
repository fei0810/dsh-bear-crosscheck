/**
 * @fileoverview 核稿纯辅助函数：用户消息归属校验、补丁预览生成与未引相关线索解析。
 */
const normalized = text => String(text ?? '').replace(/\s+/gu, ' ').trim();
const compact = text => String(text ?? '').replace(/\s+/gu, '');
const bounded = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;

/**
 * 判定消息是否为真实用户输入：
 * 兼容 DSH 0.2/0.3 (`source.kind === 'user'`) 与 DSH 0.4 可能省略普通用户消息 `source` 的情形；
 * 任何显式非 `'user'` 的 `source.kind`（如 system/tool/injected）均严格拒绝。
 */
function isRealUserMessage(message) {
  if (!message || message.role !== 'user') return false;
  if (message.source != null && message.source.kind !== 'user') return false;
  return Array.isArray(message.content);
}

function userMessageText(message) {
  return message.content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

export function userSuppliedDraft(messages, draft) {
  if (typeof draft !== 'string' || !draft.trim() || !Array.isArray(messages)) return false;
  const needle = normalized(draft);
  const compactNeedle = compact(draft);
  return messages.some(message => {
    if (!isRealUserMessage(message)) return false;
    const body = userMessageText(message);
    return normalized(body).includes(needle)
      || (compactNeedle.length >= 16 && compact(body).includes(compactNeedle));
  });
}

export function userReferencedPath(messages, rawPath) {
  const s = String(rawPath ?? '').trim();
  if (!s || !Array.isArray(messages)) return false;
  const base = s.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || '';
  return messages.some(message => {
    if (!isRealUserMessage(message)) return false;
    const body = userMessageText(message);
    return body.includes(s) || (base.length >= 3 && body.includes(base));
  });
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
