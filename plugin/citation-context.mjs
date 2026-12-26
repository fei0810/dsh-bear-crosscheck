/**
 * @fileoverview 引文—正文主张对位核查（Citation-Claim Alignment / 识别「真文献 + 假归属」张冠李戴）。
 *
 * 零额外外部请求：直接复用批量验引已拉回的官方 `title + summary (abstract)`，
 * 将用户正文中引用 `\cite{key}` 或 `[n]` 的原句与对应文献核对两类高置信度错配：
 *   1. 显著性/效应方向反转（polarity_conflict）：如文献摘要明确报告“无显著差异/未能改善”，正文单独引用该文献却宣称“显著降低/显著有效”；
 *   2. 领域主题完全脱节（topic_disjoint）：正文针对单一引文做出具体实证陈述，但与该文献题名+完整摘要零学科词根重叠。
 */
import { isCrossLingualTopicDisjoint } from './crosslingual-stems.mjs';
import { evaluateSemanticClaimGates } from './workflow-gates.mjs';

const cleanText = s => String(s ?? '')
  .replace(/<(?:h[1-6]|title|strong|b)\b[^>]*>\s*(background|objective|objectives|methods?|results?|findings?|conclusions?|interpretation|summary)\s*:?\s*<\/(?:h[1-6]|title|strong|b)>/giu, ' $1: ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
const REF_HEADING_RE = /^\s*(?:#{1,6}\s*|\*{1,2})?(?:references|bibliography|works cited|literature cited|参考文献|引用文献)(?:\*{1,2})?\s*[:：]?\s*$/imu;

const DOMAIN_STOP_WORDS = new Set([
  'that', 'this', 'with', 'from', 'were', 'have', 'been', 'which', 'their', 'these', 'those',
  'than', 'into', 'between', 'after', 'before', 'under', 'over', 'among', 'across', 'through',
  'study', 'studies', 'paper', 'papers', 'article', 'work', 'works', 'research', 'results', 'result',
  'method', 'methods', 'approach', 'approaches', 'analysis', 'analyses', 'data', 'dataset', 'model', 'models',
  'based', 'using', 'used', 'show', 'shows', 'showed', 'shown', 'demonstrate', 'demonstrated', 'demonstrates',
  'confirm', 'confirmed', 'report', 'reported', 'reports', 'find', 'found', 'suggest', 'suggested', 'observed',
  'significant', 'significantly', 'higher', 'lower', 'increase', 'increased', 'decrease', 'decreased', 'improved',
  'reduced', 'effect', 'effects', 'rate', 'rates', 'level', 'levels', 'group', 'groups', 'compared', 'control',
  'previous', 'prior', 'recent', 'recently', 'similar', 'standard', 'follow', 'followed', 'according', 'al', 'et',
]);

const GENERIC_FRAMING_ZH = new Set(['研究', '表明', '显示', '证实', '发现', '报道', '方法', '分析', '结果', '数据', '模型', '显著', '提高', '降低', '增加', '减少', '改善', '相比', '对照', '文献', '此前', '既往']);

function extractDomainStems(str) {
  const folded = String(str ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const enWords = (folded.match(/[a-z]{4,}/gu) ?? [])
    .filter(w => !DOMAIN_STOP_WORDS.has(w))
    .map(w => (w.length >= 6 ? w.slice(0, 5) : w));
  const zhChunks = [];
  for (const seg of (folded.match(/[\u4e00-\u9fff]{2,}/gu) ?? [])) {
    if (GENERIC_FRAMING_ZH.has(seg)) continue;
    if (seg.length <= 4) {
      zhChunks.push(seg);
    } else {
      for (let i = 0; i + 2 <= seg.length; i++) {
        const bi = seg.slice(i, i + 2);
        if (!GENERIC_FRAMING_ZH.has(bi)) zhChunks.push(bi);
      }
    }
  }
  return {
    en: new Set(enWords),
    zh: new Set(zhChunks),
  };
}

function splitManuscriptProse(rawDraft) {
  const raw = String(rawDraft ?? '');
  // Strip @entry{...} BibTeX blocks, \bibitem{...} blocks, and everything after a References heading
  let prose = raw;
  const headingMatch = REF_HEADING_RE.exec(prose);
  if (headingMatch) prose = prose.slice(0, headingMatch.index);
  prose = prose
    .replace(/@[a-zA-Z]+\s*\{[\s\S]*?\n\s*\}/g, ' ')
    .replace(/\\begin\{thebibliography\}[\s\S]*?\\end\{thebibliography\}/g, ' ')
    .replace(/\\bibitem(?:\[[^\]]*\])?\{[^}]+\}[\s\S]*?(?=\\bibitem|$)/g, ' ');

  const bodyLines = prose
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^(?:\[\d{1,3}\]|\d{1,3}[.)]\s+)/.test(l) && !/^%/.test(l));

  return bodyLines
    .join(' ')
    .split(/(?<=[.!?])\s+|(?<=[。！？])\s*/u)
    .map(s => cleanText(s))
    .filter(s => s.length >= 16);
}

function expandNumericBracketSpec(spec) {
  const nums = [];
  for (const part of String(spec ?? '').split(/[,，;；\s]+/)) {
    const range = /^(\d{1,3})\s*[–—-]\s*(\d{1,3})$/.exec(part.trim());
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (b >= a && b - a <= 15) {
        for (let k = a; k <= b; k++) nums.push(k);
      }
    } else if (/^\d{1,3}$/.test(part.trim())) {
      nums.push(Number(part.trim()));
    }
  }
  return nums;
}

function normAuthorSurname(rawAuthor) {
  const cleaned = String(rawAuthor ?? '').replace(/[{}]/g, '').trim();
  if (!cleaned) return '';
  const first = cleaned.split(/\s+and\s+|[;；、]/i)[0]?.replace(/\s*(?:\bet\.?\s*al\.?|等)\s*$/iu, '').trim() || '';
  if (!first) return '';
  if (/^[\u4e00-\u9fff]{2,4}$/u.test(first)) return first;
  if (/[,，]/.test(first)) {
    const head = first.split(/[,，]/)[0].trim();
    if (/^[\u4e00-\u9fff]{2,4}$/u.test(head)) return head;
    const w = head.split(/\s+/).filter(Boolean);
    const isVanc = w.length === 2 && /^[A-Z][a-z'-]+$/.test(w[0]) && /^[A-Z]{1,4}$/.test(w[1]);
    return (isVanc ? w[0] : (w.at(-1) || '')).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }
  const words = first.replace(/[.,]+$/, '').split(/\s+/).filter(Boolean);
  const isVanc = words.length === 2 && /^[A-Z][a-z'-]+$/.test(words[0]) && /^[A-Z]{1,4}$/.test(words[1]);
  return (isVanc ? words[0] : (words.at(-1) || '')).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function buildAuthorYearIndex(entries) {
  const map = new Map();
  for (const e of entries) {
    const surname = normAuthorSurname(e.author);
    const yr = e.year ? String(e.year) : '';
    if (!surname || surname.length < 2 || !yr) continue;
    const k = `${surname}:${yr}`;
    const prev = map.get(k);
    if (!prev) map.set(k, e.key);
    else if (prev !== e.key) map.set(k, 'AMBIGUOUS');
  }
  return map;
}

/**
 * 从草稿正文中建立 `entry.key -> [{ sentence, soleCitation }]` 映射。
 * 覆盖 `\cite{key}`、`[1]`、Pandoc `[@key]` / `@key` 以及中英文 `(Author et al., Year)`。
 * `soleCitation === true` 仅在该句引用的全部引用标记唯一指向同一篇文献（无多引、无同姓同年歧义、无未解析同句引文）时成立。
 */
export function extractInTextCitationContexts(rawDraft, entries = [], { withStats = false } = {}) {
  const byKey = new Map();
  const stats = { cited_sentences_total: 0, sole_citation_sentences_checked: 0, skipped_multi_citation_sentences: 0 };
  if (!rawDraft || !Array.isArray(entries) || !entries.length) {
    return withStats ? { byKey, stats } : byKey;
  }

  const keySet = new Set(entries.map(e => e.key));
  const numToKey = new Map();
  entries.forEach((e, idx) => {
    const m = /^ref_(\d+)$/i.exec(e.key);
    const n = m ? Number(m[1]) : (idx + 1);
    if (!numToKey.has(n)) numToKey.set(n, e.key);
  });
  const authorYearMap = buildAuthorYearIndex(entries);

  const sentences = splitManuscriptProse(rawDraft);
  for (const sent of sentences) {
    const citedKeysInSent = new Set();
    let totalCitationsInSent = 0;
    let sawAmbiguous = false;

    // 1. LaTeX \cite{k1, k2}
    for (const cm of sent.matchAll(/\\[a-z]*cite[a-z]*\*?(?:\[[^\]]*\])*\{([^}]+)\}/giu)) {
      for (const k of cm[1].split(',').map(s => s.trim()).filter(Boolean)) {
        totalCitationsInSent += 1;
        if (keySet.has(k)) citedKeysInSent.add(k);
        else sawAmbiguous = true;
      }
    }

    // 2. Bracketed numbered citations [1] or [1, 3] or [2-4]
    for (const bm of sent.matchAll(/\[(\d{1,3}(?:\s*[,，;；–—-]\s*\d{1,3})*)\]/gu)) {
      for (const num of expandNumericBracketSpec(bm[1])) {
        totalCitationsInSent += 1;
        const mapped = numToKey.get(num);
        if (mapped) citedKeysInSent.add(mapped);
        else sawAmbiguous = true;
      }
    }

    // 3. Pandoc / Quarto [@key1; @key2] and inline narrative @key
    for (const pm of sent.matchAll(/\[([^\[\]]*@[a-zA-Z0-9_][a-zA-Z0-9_.:-]*[^\[\]]*)\]/gu)) {
      for (const km of pm[1].matchAll(/@([a-zA-Z0-9_][a-zA-Z0-9_.:-]*)/gu)) {
        const k = km[1].replace(/[.,;:]+$/, '');
        totalCitationsInSent += 1;
        if (keySet.has(k)) citedKeysInSent.add(k);
        else sawAmbiguous = true;
      }
    }
    const withoutBrackets = sent.replace(/\[[^\[\]]*\]/g, ' ');
    for (const im of withoutBrackets.matchAll(/(?:^|[\s(（])@([a-zA-Z0-9_][a-zA-Z0-9_.:-]*)/gu)) {
      const k = im[1].replace(/[.,;:)+]+$/, '');
      if (keySet.has(k)) {
        totalCitationsInSent += 1;
        citedKeysInSent.add(k);
      }
    }

    // 4. Author-Year parenthetical & narrative (English & Chinese)
    if (authorYearMap.size > 0) {
      // Parenthetical: (Smith et al., 2020; Wang & Li, 2021a) or （张三 等，2022）
      for (const paren of sent.matchAll(/[（(]([^()（）]{4,120}\b(?:19|20)\d{2}[a-z]?[^()（）]{0,20})[)）]/gu)) {
        const clauses = paren[1].split(/[;；]/);
        for (const cl of clauses) {
          const enM = /([A-Z][A-Za-z'-]{1,28})(?:\s+(?:et\s+al\.?|(?:&|and)\s+[A-Z][A-Za-z'-]+))?\s*[,，]?\s*((?:19|20)\d{2})[a-z]?/u.exec(cl);
          const zhM = !enM ? /([\u4e00-\u9fff]{2,4})\s*(?:等|和[\u4e00-\u9fff]{2,4})?\s*[,，]?\s*((?:19|20)\d{2})[a-z]?/u.exec(cl) : null;
          const m = enM || zhM;
          if (!m) continue;
          const normS = enM ? m[1].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '') : m[1];
          const mapped = authorYearMap.get(`${normS}:${m[2]}`);
          if (mapped === 'AMBIGUOUS') { totalCitationsInSent += 1; sawAmbiguous = true; }
          else if (mapped) { totalCitationsInSent += 1; citedKeysInSent.add(mapped); }
        }
      }
      // Narrative: Smith et al. (2020) / Smith and Lee (2020) / 张三等（2021）
      for (const nar of sent.matchAll(/(?:\b([A-Z][A-Za-z'-]{1,28})(?:\s+(?:et\s+al\.?|(?:&|and)\s+[A-Z][A-Za-z'-]+))?|([\u4e00-\u9fff]{2,4})(?:\s*等)?)\s*[（(]\s*((?:19|20)\d{2})[a-z]?\s*[)）]/gu)) {
        const normS = nar[1]
          ? nar[1].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
          : nar[2];
        const mapped = authorYearMap.get(`${normS}:${nar[3]}`);
        if (mapped === 'AMBIGUOUS') { totalCitationsInSent += 1; sawAmbiguous = true; }
        else if (mapped) { totalCitationsInSent += 1; citedKeysInSent.add(mapped); }
      }
    }

    if (!citedKeysInSent.size) continue;
    stats.cited_sentences_total += 1;
    const soleCitation = !sawAmbiguous && citedKeysInSent.size === 1 && totalCitationsInSent <= 2;
    if (soleCitation) stats.sole_citation_sentences_checked += 1;
    else stats.skipped_multi_citation_sentences += 1;

    const cleanSentence = cleanText(
      sent
        .replace(/\\[a-z]*cite[a-z]*\*?(?:\[[^\]]*\])*\{[^}]+\}/giu, '')
        .replace(/\[\d{1,3}(?:\s*[,，;；–—-]\s*\d{1,3})*\]/gu, '')
        .replace(/\[[^\[\]]*@[a-zA-Z0-9_][a-zA-Z0-9_.:-]*[^\[\]]*\]/gu, ''),
    );
    if (cleanSentence.length < 10) continue;

    for (const k of citedKeysInSent) {
      const list = byKey.get(k) ?? [];
      if (list.length < 8) list.push({ sentence: cleanSentence, soleCitation });
      byKey.set(k, list);
    }
  }
  return withStats ? { byKey, stats } : byKey;
}

const STRUCTURED_CONCLUSION_RE = /\b(?:CONCLUSIONS?|INTERPRETATION|SUMMARY)\s*:\s*([\s\S]+)$/iu;
const CLINICAL_NULL_CONCLUSION_RE = /\b(?:did not (?:have|result in|lead to|show|yield|confer|produce) (?:a )?(?:significantly )?(?:lower|higher|better|greater|improved|reduced|longer)|was not associated with (?:a )?(?:significantly )?(?:lower|higher|better|greater|reduced|improved)|there was (?:a )?lack of efficacy|no (?:significant )?(?:benefit|improvement|reduction|difference|advantage) (?:was|were) (?:observed|seen|found|noted))\b/iu;
const POSITIVE_CLAIM_RE = /(?<!\b(?:not|no|never|neither|nor|without|failed to|fails to|unable to)\s+(?:statistically\s+)?)\b(?:significantly (?:improved|reduced|increased|decreased|lowered|enhanced|prolonged|shortened|outperformed)|(?:demonstrated|showed|achieved|confirmed|proved) (?:a )?(?:statistically )?significant (?:benefit|reduction|improvement|increase|decrease|survival advantage|efficacy)|effectively (?:reduced|improved|prevented))\b|(?<!(?:未|未能|未见|没有|无|并未|不能|无法)[^，。；,\n]{0,6})(?:显著(?:改善|降低|提高|提升|增加|减少|延长)|具有显著(?:疗效|获益))/iu;
const POSITIVE_CONCLUSION_GUARD_RE = /\b(?:significantly (?:lower|higher|better|greater|improved|reduced|prolonged)|superior to|effective in reducing)\b|显著(?:改善|降低|提高|优于)/iu;

function extractConclusionFocus(abstractText) {
  const m = STRUCTURED_CONCLUSION_RE.exec(abstractText);
  if (!m) return '';
  return cleanText(m[1].replace(/\(\s*(?:Funded by|Trial registration|ClinicalTrials\.gov)[\s\S]*?\)\.?\s*$/iu, ''));
}

/**
 * 核对单条已核实文献（`hit`）与其在正文中的引述句（`contexts`）是否存在高置信度张冠李戴。
 * 返回 `null`（未检出高危冲突）或 `{ kind: 'polarity_conflict' | 'topic_disjoint', reason, sentence }`。
 */
export function detectCitationClaimMismatch(entry, hit, contexts = []) {
  if (!hit || !Array.isArray(contexts) || !contexts.length) return null;
  const soleContexts = contexts.filter(c => c.soleCitation);
  if (!soleContexts.length) return null;

  const paperTitle = cleanText(hit.title || '');
  const paperAbstract = cleanText(hit.summary || '');
  const paperEvidenceText = [paperTitle, paperAbstract].filter(Boolean).join('. ');
  if (paperEvidenceText.length < 24) return null;
  const conclusionSlice = paperAbstract.length >= 120 ? extractConclusionFocus(paperAbstract) : '';

  for (const { sentence } of soleContexts) {
    // 1. Statistical Polarity Flip against Abstract/Conclusions (reuses calibrated G3 gate + structured clinical conclusion slice)
    if (paperAbstract.length >= 60) {
      const gateFull = evaluateSemanticClaimGates(sentence, [{ quote: paperAbstract }]);
      const gateConc = conclusionSlice.length >= 40
        ? evaluateSemanticClaimGates(sentence, [{ quote: conclusionSlice }])
        : { signals: [] };
      const effectiveConclusion = conclusionSlice.length >= 40 ? conclusionSlice : paperAbstract;
      const clinicalConcNullFlip = effectiveConclusion.length >= 60
        && CLINICAL_NULL_CONCLUSION_RE.test(effectiveConclusion)
        && !POSITIVE_CONCLUSION_GUARD_RE.test(effectiveConclusion)
        && POSITIVE_CLAIM_RE.test(sentence);
      if (
        gateFull.signals.some(s => s.signal === 'g3_polarity_divergence')
        || gateConc.signals.some(s => s.signal === 'g3_polarity_divergence')
        || clinicalConcNullFlip
      ) {
        return {
          kind: 'polarity_conflict',
          sentence: sentence.slice(0, 140),
          reason: `疑似引文张冠李戴（效应方向相反）：文献真实存在，但该文献摘要报告的显著性/结论方向与正文引述句「${sentence.slice(0, 56)}${sentence.length > 56 ? '…' : ''}」相反，请调用 bear_read 核对原文。`,
        };
      }
    }

    // 2. Severe Domain / Topic Disjointness (requires full abstract >= 120 chars & same-script rich terms & 0 stem overlap)
    if (paperAbstract.length >= 120) {
      const sentStems = extractDomainStems(sentence);
      const paperStems = extractDomainStems(paperEvidenceText);
      // Compare in English when both sentence and paper have substantive English domain vocabulary
      if (sentStems.en.size >= 5 && paperStems.en.size >= 12) {
        let shared = 0;
        for (const st of sentStems.en) {
          if (paperStems.en.has(st)) { shared += 1; break; }
        }
        if (shared === 0) {
          return {
            kind: 'topic_disjoint',
            sentence: sentence.slice(0, 140),
            reason: `疑似引文张冠李戴（主题无关）：文献本身真实存在（「${paperTitle.slice(0, 52)}${paperTitle.length > 52 ? '…' : ''}」），但其题名与摘要同正文引述句毫无学科交集，请核查是否引错序号或键名。`,
          };
        }
      }
      // Compare in Chinese when both sentence and paper abstract are Chinese
      if (sentStems.zh.size >= 5 && paperStems.zh.size >= 12) {
        let shared = 0;
        for (const st of sentStems.zh) {
          if (paperStems.zh.has(st)) { shared += 1; break; }
        }
        if (shared === 0) {
          return {
            kind: 'topic_disjoint',
            sentence: sentence.slice(0, 140),
            reason: `疑似引文张冠李戴（主题无关）：文献真实存在（「${paperTitle.slice(0, 44)}」），但题名与摘要同正文引述句无主题交集，请核查引文序号。`,
          };
        }
      }
      // Cross-lingual check: Chinese prose sentence citing an English paper (e.g. NSFC grant / Chinese thesis)
      if (sentStems.zh.size >= 3 && paperStems.en.size >= 10 && isCrossLingualTopicDisjoint(sentence, paperEvidenceText, paperAbstract.length)) {
        return {
          kind: 'topic_disjoint',
          sentence: sentence.slice(0, 140),
          reason: `疑似跨语种引文张冠李戴（主题无关）：英文文献真实存在（「${paperTitle.slice(0, 52)}${paperTitle.length > 52 ? '…' : ''}」），但其研究领域与中文引述句毫无学科交集，请核查引文序号或键名。`,
        };
      }
    }
  }
  return null;
}
