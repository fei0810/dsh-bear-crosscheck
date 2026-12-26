import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);
const text = value => String(value ?? '');
const normalizeDoi = raw => text(raw).trim()
  .replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, '')
  .replace(/^doi\s*[:：]\s*/iu, '')
  .replace(/[.,;:，；。》】)\]]+$/u, '')
  .toLowerCase();

function identifierKey(kind, value) {
  return `${kind}:${String(value).trim().toLowerCase()}`;
}

function addIdentifier(set, raw) {
  const value = text(raw).trim();
  if (!value) return;
  const doi = normalizeDoi(value);
  if (/^10\.\d{4,9}\/\S+$/iu.test(doi)) {
    set.add(identifierKey('doi', doi));
    set.add(identifierKey('url', `https://doi.org/${doi}`));
    return;
  }
  const pmid = value.match(/^(?:pmid\s*[:：]?\s*)?(\d{5,10})$/iu)?.[1];
  if (pmid) {
    set.add(identifierKey('pmid', pmid));
    set.add(identifierKey('url', `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`));
    return;
  }
  const arxiv = value.match(/^(?:arxiv\s*[:：]?\s*)?(\d{4}\.\d{4,5})(?:v\d+)?$/iu)?.[1];
  if (arxiv) {
    set.add(identifierKey('arxiv', arxiv.toLowerCase()));
    set.add(identifierKey('url', `https://arxiv.org/abs/${arxiv}`));
    return;
  }
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      set.add(identifierKey('url', url.href.replace(/#.*$/u, '')));
    }
  } catch { /* Ignore prose that is not a URL. */ }
}

export function identifiersFromText(value) {
  const source = text(value);
  const out = new Set();
  for (const match of source.matchAll(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*[:：]\s*)(10\.\d{4,9}\/[^\s\]})>"'，；。]+)/giu)) addIdentifier(out, match[1]);
  for (const match of source.matchAll(/\b(10\.\d{4,9}\/[^\s\]})>"'，；。]+)/giu)) addIdentifier(out, match[1]);
  for (const match of source.matchAll(/\bPMID\s*[:：#]?\s*(\d{5,10})\b/giu)) addIdentifier(out, match[1]);
  for (const match of source.matchAll(/\barXiv\s*[:：]?\s*(\d{4}\.\d{4,5})(?:v\d+)?\b/giu)) addIdentifier(out, match[1]);
  for (const match of source.matchAll(/https?:\/\/[^\s\]})>"'，；。]+/giu)) addIdentifier(out, match[0]);
  return [...out];
}

export function identifiersFromRecords(records = []) {
  const out = new Set();
  const visit = record => {
    if (!record || typeof record !== 'object') return;
    for (const value of [record.doi, record.published_doi, record.url, record.canonical_url, record.open_url, record.document_url, record.pmid]) addIdentifier(out, value);
    for (const value of [record.identifiers, record.canonical, record.evidence]) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  };
  records.forEach(visit);
  return [...out];
}

export function stableEvidenceKey(card = {}) {
  return `E${digest([
    text(card.open_url || card.url).replace(/#.*$/u, ''),
    Number.isSafeInteger(card.char_start) ? card.char_start : null,
    Number.isSafeInteger(card.char_end) ? card.char_end : null,
    text(card.quote),
    text(card.source_sha256),
    text(card.read_scope),
  ])}`;
}

export function annotateEvidenceCard(card = {}) {
  return card?.evidence_key ? card : { ...card, evidence_key: stableEvidenceKey(card) };
}

export function identifierSubsetGate(outputText, allowed = []) {
  const found = identifiersFromText(outputText);
  if (!found.length) return { status: 'not_applicable', passed: true, checked: 0, unknown: [], action: 'allow' };
  const allow = new Set(allowed);
  const unknown = found.filter(value => !allow.has(value));
  return {
    status: unknown.length ? 'blocked' : 'passed',
    passed: unknown.length === 0,
    checked: found.length,
    unknown,
    action: unknown.length ? 'block_adoption' : 'allow',
  };
}

function closeEnough(actual, expected) {
  const tolerance = Math.max(0.01, Math.abs(expected) * 0.02);
  return Math.abs(actual - expected) <= tolerance;
}

export function calculationGate(value) {
  const source = text(value).normalize('NFKC');
  const checks = [];
  const issues = [];
  const formula = /(-?\d+(?:\.\d+)?)\s*(\/|÷|[×x*＋+−-])\s*(-?\d+(?:\.\d+)?)\s*(?:=|≈|约(?:为|等于)?|equals)\s*(-?\d+(?:\.\d+)?)(?:\s*(%|％))?/giu;
  for (const match of source.matchAll(formula)) {
    const left = Number(match[1]);
    const right = Number(match[3]);
    const reportedRaw = Number(match[4]);
    const actual = match[5] ? reportedRaw / 100 : reportedRaw;
    const op = match[2].replace('×', '*').replace('x', '*').replace('÷', '/').replace('＋', '+').replace('−', '-');
    let expected = null;
    if (op === '/' && right === 0) {
      issues.push(`division_by_zero:${match[0]}`);
      continue;
    }
    if (op === '/') expected = left / right;
    if (op === '*') expected = left * right;
    if (op === '+') expected = left + right;
    if (op === '-') expected = left - right;
    if (expected === null) continue;
    const passed = closeEnough(actual, expected);
    checks.push({ expression: match[0], expected, actual, passed });
    if (!passed) issues.push(`formula_mismatch:${match[0]}`);
  }
  const change = /(?:从|from)\s*(-?\d+(?:\.\d+)?)\s*(?:到|to)\s*(-?\d+(?:\.\d+)?)[^。.!?\n]{0,80}?(增加|下降|升高|降低|increase|decrease)\s*(-?\d+(?:\.\d+)?)\s*(%|％)/giu;
  for (const match of source.matchAll(change)) {
    const before = Number(match[1]);
    const after = Number(match[2]);
    const reported = Number(match[4]);
    if (before === 0) {
      issues.push(`relative_change_zero_baseline:${match[0]}`);
      continue;
    }
    const expected = Math.abs((after - before) / before * 100);
    const direction = /下降|降低|decrease/iu.test(match[3]) ? after <= before : after >= before;
    const passed = closeEnough(reported, expected) && direction;
    checks.push({ expression: match[0], expected, actual: reported, passed });
    if (!passed) issues.push(`relative_change_mismatch:${match[0]}`);
  }
  return {
    status: checks.length ? (issues.length ? 'blocked' : 'passed') : 'not_applicable',
    passed: issues.length === 0,
    checked: checks.length,
    checks,
    issues,
    action: issues.length ? 'block_adoption' : 'allow',
  };
}

export function deliveryGate(tool, result = {}) {
  const issues = [];
  let action = 'allow';
  if (result.ok === false) {
    issues.push('tool_result_not_ok');
    action = 'block_adoption';
  }
  if (tool === 'search' && result.ok !== false) {
    const status = result.retrieval_assessment?.status;
    const missing = Array.isArray(result.retrieval_assessment?.sufficiency?.missing)
      ? result.retrieval_assessment.sufficiency.missing
      : [];
    const citableHits = Number.isInteger(result.citable_hits)
      ? result.citable_hits
      : (Array.isArray(result.results) ? result.results.filter(h => h?.citable !== false).length : null);
    if (citableHits === 0 || missing.length > 0 || ['insufficient', 'failed'].includes(status)) {
      issues.push(`retrieval_${status || (citableHits === 0 ? 'empty' : 'partial')}`);
      action = 'report_partial';
    }
  }
  if (tool === 'read') {
    if (result.next || result.status === 'partial' || result.evidence_cards?.some(card => card.quality_flags?.includes?.('truncated'))) {
      issues.push('read_window_incomplete');
      action = 'continue_read';
    }
  }
  if (result.format === 'crosscheck.batch_audit.v1') {
    const summary = result.summary ?? {};
    if (summary.truncated_entries > 0) issues.push('batch_entries_truncated');
    if (summary.unprocessed > 0) issues.push('batch_entries_unprocessed');
    if (summary.omitted_for_size > 0) issues.push('batch_output_omitted_for_size');
    if (issues.length) action = 'complete_remaining_batch';
  }
  if (result.format === 'crosscheck.review.v1') {
    if (!Array.isArray(result.items) || !result.items.length) issues.push('review_items_missing');
    if (result.patch_preview && result.patch_preview.total_sentences !== result.items?.length) issues.push('review_delivery_matrix_mismatch');
    if (issues.length) action = 'block_adoption';
  }
  return { status: issues.length ? 'incomplete' : 'complete', passed: issues.length === 0, issues, action };
}

export function buildWorkflowGates({ tool, result = {}, outputText = '', allowedIdentifiers = [], cards = [] } = {}) {
  const annotated = cards.map(annotateEvidenceCard);
  const identifier_subset = identifierSubsetGate(outputText, allowedIdentifiers);
  const calculation = calculationGate(outputText);
  const stable_evidence_keys = {
    status: annotated.length ? (annotated.every(card => Boolean(card.evidence_key)) ? 'passed' : 'blocked') : 'not_applicable',
    passed: annotated.every(card => Boolean(card.evidence_key)),
    checked: annotated.length,
    action: annotated.every(card => Boolean(card.evidence_key)) ? 'allow' : 'block_adoption',
  };
  const delivery = deliveryGate(tool, result);
  const passed = identifier_subset.passed && calculation.passed && stable_evidence_keys.passed && delivery.passed;
  return {
    gate_version: 'crosscheck.workflow-gates.v1',
    mode: 'shadow',
    passed,
    adoption_allowed: passed,
    identifier_subset,
    stable_evidence_keys,
    calculation,
    delivery,
  };
}

const EN_NUM_WORDS = Object.freeze({
  one: [1], single: [1], two: [2], both: [2], pair: [2], double: [2], twice: [2],
  three: [3], triple: [3], four: [4], five: [5], six: [6], seven: [7], eight: [8],
  nine: [9], ten: [10], eleven: [11], twelve: [12], dozen: [12], thirteen: [13],
  fourteen: [14], fifteen: [15], sixteen: [16], seventeen: [17], eighteen: [18],
  nineteen: [19], twenty: [20], thirty: [30], forty: [40], fifty: [50], sixty: [60],
  seventy: [70], eighty: [80], ninety: [90], hundred: [100], thousand: [1000],
  half: [0.5, 50], quarter: [0.25, 25],
});

const ZH_NUM_WORDS = Object.freeze([
  ['二十', [20]], ['十九', [19]], ['十八', [18]], ['十七', [17]], ['十六', [16]],
  ['十五', [15]], ['十四', [14]], ['十三', [13]], ['十二', [12]], ['十一', [11]],
  ['三十', [30]], ['四十', [40]], ['五十', [50]], ['六十', [60]], ['七十', [70]],
  ['八十', [80]], ['九十', [90]], ['一半', [0.5, 50]], ['半数', [0.5, 50]],
  ['十', [10]], ['九', [9]], ['八', [8]], ['七', [7]], ['六', [6]],
  ['五', [5]], ['四', [4]], ['三', [3]], ['两', [2]], ['双', [2]], ['二', [2]], ['单', [1]], ['一', [1]],
]);

const METRIC_UNIT_RE = /^(?:\s*(?:k?g|mg|μg|ug|ng|pg|m?L|μL|uL|km|cm|mm|μm|um|nm|ms|μs|us|ns|kDa|Da|mM|μM|uM|nM|pM|M|GHz|MHz|kHz|Hz|MW|kW|W|mV|kV|V|mA|A|Pa|kPa|MPa|mol|mmol|μmol)(?![A-Za-z])|\s*(?:千克|毫克|微克|克|毫升|微升|升|千米|公里|厘米|毫米|微米|纳米|毫秒))/iu;
const TIME_UNIT_RE = /^(?:\s*(?:s|sec(?:onds?)?|min(?:utes?)?|h|hrs?|hours?|d|days?|wks?|weeks?|mos?|months?|yrs?|years?)(?![A-Za-z])|\s*(?:秒|分钟|小时|天|日|周|星期|个月|月|年))/iu;
const MYRIAD_UNIT_RE = /^\s*(?:万|亿)/u;
const METRIC_FACTORS = Object.freeze([1000, 0.001, 1000000, 0.000001, 100, 0.01, 10, 0.1]);
const TIME_FACTORS = Object.freeze([1000, 0.001, 60, 1 / 60, 24, 1 / 24, 12, 1 / 12, 7, 1 / 7, 365, 1 / 365, 30, 1 / 30]);
const MYRIAD_FACTORS = Object.freeze([10000, 0.0001, 100000000, 0.00000001]);
const APPROX_CUE_RE = /(?:~|≈|±|\b(?:about|approx(?:imately)?|nearly|around|roughly|almost|over|more than|at least|up to)\b|约|近|大约|左右|逾|超过|至少|将近)\s*$/iu;
const INEQ_LT_CUE_RE = /(?:<\s*=?\s*|≤\s*|\b(?:less than|below|under|fewer than)\s+|小于\s*|低于\s*|不足\s*)$/iu;
const INEQ_GT_CUE_RE = /(?:>\s*=?\s*|≥\s*|\b(?:greater than|above|more than|over|exceeding)\s+|大于\s*|高于\s*|超过\s*)$/iu;
const PVAL_CTX_RE = /\bp\s*(?:[-_]?val(?:ue)?s?)?\s*(?:[=<>≤≥]|is|was|were|of)?\s*$/iu;

function stripNonClaimNumericContexts(raw) {
  return String(raw ?? '')
    .replace(/https?:\/\/\S+|10\.\d{4,9}\/\S+|\b(?:pmid|arxiv|nct)\s*[:：#]?\s*\S+|\bNCT\d{8}\b/giu, ' ')
    .replace(/\b(?:table|figure|fig\.?|section|sec\.?|supplement(?:ary)?|appendix|page|pp?\.?|phase|stage|grade|type|step|model|version|tier)\s*[A-Z]?\d+(?:[./-]\d+|[a-z])?\b/giu, ' ')
    .replace(/(?:[表图节页]|阶段)\s*\d+(?:\.\d+)?|\b\d+\s*型(?:糖尿病|呼吸衰竭)/gu, ' ')
    .replace(/\[\s*\d+(?:\s*[,–-]\s*\d+)*\s*\]/gu, ' ')
    .replace(/\b(?:COVID|SARS-CoV|IL|CD|MMP|STAT|BRCA|HER|FGFR|EGFR|KRAS|TP|CYP|HLA|AAV|Cas|CRISPR|GPT|Qwen|Gemma|Llama|DeepSeek)[- ]?\d+[A-Za-z0-9.-]*\b/giu, ' ')
    .replace(/\b[A-Za-z]{1,8}\d+[A-Za-z0-9-]*\b/gu, ' ')
    .replace(/\b\d+(?:st|nd|rd|th)\b|第[一二三四五六七八九十\d]+/giu, ' ');
}

function extractSourceNumbers(sourceText) {
  const clean = stripNonClaimNumericContexts(sourceText).replace(/(\d),(?=\d{3}(?!\d))/gu, '$1');
  const nums = new Set();
  const pValues = [];
  for (const m of clean.matchAll(/((?<![\d.])[+−-]?\d+(?:\.\d+)?)/gu)) {
    const val = Number(m[1].replace('−', '-'));
    if (!Number.isFinite(val)) continue;
    nums.add(val);
    const before = clean.slice(Math.max(0, m.index - 20), m.index);
    if (PVAL_CTX_RE.test(before) && val >= 0 && val <= 1) pValues.push(val);
  }
  for (const m of clean.toLowerCase().matchAll(/\b([a-z]+)\b/gu)) {
    const mapped = EN_NUM_WORDS[m[1]];
    if (mapped) for (const v of mapped) nums.add(v);
  }
  for (const [word, vals] of ZH_NUM_WORDS) {
    if (clean.includes(word)) for (const v of vals) nums.add(v);
  }
  return { values: [...nums].slice(0, 28), pValues };
}

function extractClaimNumberTokens(claimText) {
  const clean = stripNonClaimNumericContexts(claimText).replace(/(\d),(?=\d{3}(?!\d))/gu, '$1');
  const tokens = [];
  for (const m of clean.matchAll(/((?<![\d.])[+−-]?\d+(?:\.\d+)?)/gu)) {
    const rawStr = m[1].replace('−', '-');
    if (/^(?:19|20)\d{2}$/u.test(rawStr)) continue;
    const after = clean.slice(m.index + m[0].length, m.index + m[0].length + 24);
    const before = clean.slice(Math.max(0, m.index - 28), m.index);
    const val = Number(rawStr);
    if (!Number.isFinite(val)) continue;
    const decimals = rawStr.includes('.') ? rawStr.split('.')[1].length : 0;
    const isPercent = /^\s*(?:%|％|percent(?:age)?|百分点)/iu.test(after) || /百分之\s*$/u.test(before);
    const unitFactors = isPercent
      ? null
      : MYRIAD_UNIT_RE.test(after)
        ? MYRIAD_FACTORS
        : METRIC_UNIT_RE.test(after)
          ? METRIC_FACTORS
          : TIME_UNIT_RE.test(after)
            ? TIME_FACTORS
            : null;
    const isApprox = APPROX_CUE_RE.test(before) || /^\s*(?:左右|上下)/u.test(after);
    const isLt = INEQ_LT_CUE_RE.test(before);
    const isGt = INEQ_GT_CUE_RE.test(before);
    const isPval = PVAL_CTX_RE.test(before.replace(/(?:<\s*=?\s*|≤\s*|>\s*=?\s*|≥\s*)$/, ''));
    const isDurationLabel = /^-(?:day|week|month|year|hour|point)\b/iu.test(after);
    tokens.push({ raw: rawStr, val, decimals, isPercent, unitFactors, isApprox, isLt, isGt, isPval, isDurationLabel });
  }
  return tokens;
}

function isNumberTraceable(tok, sourcePool) {
  const { values, pValues } = sourcePool;
  if (!values.length) return false;
  const y = tok.val;
  const absY = Math.abs(y);

  // 1. Threshold inequality checks (e.g. p < 0.05 vs source p = 0.032; must reject source p = 0.14)
  if (tok.isPval && tok.isLt) {
    if (pValues.length) return pValues.some(p => p <= y + 1e-9);
    return values.some(x => x > 0 && x <= y + 1e-9);
  }
  if (tok.isLt && !tok.isPval && values.some(x => x >= 0 && x < y && x >= y * 0.1)) return true;
  if (tok.isGt && !tok.isPval && values.some(x => x > y && x <= y * 10)) return true;

  const step = 10 ** (-tok.decimals);
  const roundTol = step * 0.5001 + 1e-9;
  const approxTol = tok.isApprox
    ? Math.max(roundTol, absY >= 100 ? absY * 0.05 : absY >= 10 ? 1.05 : step * 0.6)
    : roundTol;
  const matchesTarget = candidate => {
    if (!Number.isFinite(candidate)) return false;
    if (Math.abs(candidate - y) <= approxTol) return true;
    if (tok.decimals >= 1 && absY > 0 && Math.abs(candidate - y) / absY <= 0.015) return true;
    return false;
  };

  // 2. Single-value direct, rounding, decimal<->percent, complement, HR/OR risk delta, and domain-typed unit scaling
  for (const x of values) {
    if (matchesTarget(x) || matchesTarget(Math.abs(x))) return true;
    if (tok.isPercent && Math.abs(x) <= 10 && matchesTarget(x * 100)) return true;
    if (!tok.isPercent && absY <= 1 && Math.abs(x) <= 100 && matchesTarget(x / 100)) return true;
    if (x > 0 && x < 100 && matchesTarget(100 - x)) return true;
    if (x > 0 && x < 1 && tok.isPercent && matchesTarget((1 - x) * 100)) return true;
    if (x > 1 && x < 10 && tok.isPercent && matchesTarget((x - 1) * 100)) return true;
    if (!tok.isPercent && absY > 0 && absY < 1 && x > 0 && x < 1 && matchesTarget(1 - x)) return true;
    if (tok.unitFactors) {
      for (const factor of tok.unitFactors) {
        if (matchesTarget(x * factor)) return true;
      }
    }
  }

  // 3. Endpoint label grace (e.g. "28-day" vs "day 29" or "1-month" when other numbers match)
  if (tok.isDurationLabel && values.some(x => Math.abs(x - y) <= 2)) return true;

  // 4. Pairwise derivations: sum (a+b), difference (|a-b|), fraction/ratio (a/b, a/b*100), relative change (|a-b|/b*100)
  for (let i = 0; i < values.length; i++) {
    const a = values[i];
    for (let j = 0; j < values.length; j++) {
      if (i === j) continue;
      const b = values[j];
      if (a > 0 && b > 0 && matchesTarget(a + b)) return true;
      if (matchesTarget(Math.abs(a - b))) return true;
      if (b > 0) {
        const ratio = a / b;
        if (!tok.isPercent && ratio > 0.01 && ratio < 1000 && matchesTarget(ratio)) return true;
        if (tok.isPercent && ratio > 0 && ratio <= 10 && matchesTarget(ratio * 100)) return true;
        const relPct = (Math.abs(a - b) / b) * 100;
        if (tok.isPercent && relPct > 0 && relPct <= 1000 && matchesTarget(relPct)) return true;
      }
    }
  }
  return false;
}

const CROSS_SUBGROUP_CONSISTENCY_RE = /\b(?:consistent across (?:all )?(?:subgroups?|strata)|across all (?:subgroups?|strata)|regardless of (?:subgroup|baseline|stratum)|independent of subgroup|similar across (?:all )?subgroups?|in both [a-z-]+ and [a-z-]+)\b|各亚组(?:趋势|结果|疗效|获益)?(?:均|基本)?(?:一致|相似)|所有亚组(?:均|一致)|无论(?:基线|亚组)/iu;
const SOURCE_RESTRICTIVE_SUBGROUP_RE = /\b(?:only (?:among|in|for|when|within)|restricted to|confined to|limited to|exclusively (?:in|among)|specifically in|in the [a-z0-9_-]+(?:\s+[a-z0-9_-]+){0,3} (?:subgroup|sub-sample|stratum|subset)|subgroup of|sub-sample of|post-?hoc subgroup|(?:among|in|for) unfamiliar)\b|仅在|仅限(?:于)?|只(?:在|对|见于)|局限于|仅见于|在[^，。；,\n]{1,22}亚组中|不熟悉(?:组|亚组|受试者|面孔|目标|条件下)/iu;
const EN_GROUP_NOUN = '(?:patients?|participants?|subjects?|individuals|adults|children|women|men|cases|those|carriers|responders|completers|dyads|hosts|speakers|recipients|tumors|devices|group|cohort|arm|population)';
const CLAIM_QUALIFIER_PRESERVED_RE = new RegExp(
  `\\b(?:only (?:among|in|for|when|within)|restricted to|confined to|limited to|exclusively|specifically|subgroup|sub-sample|subset|stratum|strata|unfamiliar|(?:among|for|in) (?:the )?(?:[a-z0-9_-]+\\s+){0,3}${EN_GROUP_NOUN}\\b|within the [a-z0-9_-]+|under [a-z0-9_-]+ conditions?)\\b|仅在|仅限|限于|只在|局限于|仅见于|亚组|分层|子集|不熟悉|陌生|(?:针对|对于)[^，。；,\\n]{1,26}(?:患者|受试者|人群|群体|病例|个体|亚组|组|条件)|在[^，。；,\\n]{1,28}(?:患者|受试者|人群|群体|病例|队列|分层|组|条件|情形|状态)(?:中|内|下)`,
  'iu',
);
const CLAIM_OVERALL_ASSERTION_RE = /\b(?:overall|across all (?:patients|participants|subjects)|in the (?:entire|full|whole|total) (?:cohort|sample|population)|all patients|universally|in general)\b|总体(?:上|而言|患者|人群)?|全样本|全部(?:患者|受试者)|所有(?:患者|受试者)|普遍/iu;

const SAFETY_ABSENCE_RE = /\b(?:no (?:serious |severe |grade [345] |treatment-related )?(?:adverse events?|toxicity|toxicities|complications?|deaths?|side effects?)|non-?inferior(?:ity)?|did not fail)\b|无(?:严重|明显)?(?:不良事件|不良反应|毒性|并发症)|非劣效/iu;
const NULL_EFFECT_RE = /\b(?:no (?:statistically )?significant (?:difference|effect|association|correlation|benefit|reduction|increase|improvement|change|impact|advantage)|did not (?:significantly )?(?:differ|improve|reduce|increase|decrease|change|alter|affect|outperform|replicate|prevent|lower)|does not (?:significantly )?(?:differ|improve|reduce|increase|prevent)|failed to (?:replicate|show|demonstrate|improve|reduce|prevent|reach (?:statistical )?significance)|not statistically significant|null (?:result|effect|finding|association)|statistically indistinguishable|neither [^,.;]{1,32} nor [^,.;]{1,32} (?:improved|reduced|differed|prolonged|outperformed))\b|(?:未见|无|没有|未发现|未观察到)[^，。；,\n]{0,22}(?:统计学上?)?(?:显著|明显)(?:差异|差别|关联|相关性|疗效|获益|改善|降低|提高|提升|变化|影响|优势)|(?:未见|无|没有)(?:差异|差别|关联|疗效|获益|改善)|未能(?:显著)?(?:复现|证明|显示|改善|降低|提高|提升|达到(?:统计学)?显著)|差异无统计学意义/iu;
const EQUIV_NULL_CLAIM_RE = /\b(?:comparable|similar|equivalent|unchanged|indistinguishable|consistent between (?:the )?groups|no (?:clear |meaningful |apparent )?(?:difference|benefit|effect|advantage)|lack(?:ed|s)? (?:efficacy|benefit|statistical significance))\b|相当|相近|相似|持平|无明显差别|无差别|基本一致|并无(?:显著)?优势|缺乏(?:显著)?疗效/iu;
const POSITIVE_EFFICACY_RE = /(?<!\b(?:not|no|never|neither|nor|without|failed to|fails to|unable to)\s+(?:statistically\s+)?)\b(?:significantly (?:improved|reduced|increased|decreased|lowered|enhanced|prolonged|shortened|elevated|suppressed|outperformed|higher|lower|greater|faster)|(?:demonstrated|showed|achieved|produced|yielded|conferred) (?:a )?(?:statistically )?significant (?:benefit|reduction|improvement|increase|decrease|survival advantage|efficacy|gain)|markedly (?:improved|reduced|increased|enhanced)|effectively (?:reduced|improved|prevented|reversed))\b|(?<!(?:未|未能|未见|未观察到|未发现|没有|无|并未|尚无|不能|无法)[^，。；,\n]{0,6})(?:(?:显著|明显|大幅|有效)(?:改善|降低|提高|提升|增加|减少|延长|缩短|抑制|逆转|优于|高于|低于)|具有显著(?:疗效|获益|优势|促进作用))/iu;

const INTERVENTION_OR_CAUSAL_SOURCE_RE = /\b(?:randomi[sz]ed|rct|placebo(?:-controlled)?|double-blind|assigned to|allocated to|clinical trial|phase [1234i]{1,3}|intervention|knockout|knockdown|crispr|shRNA|siRNA|deletion|overexpression|ablated|inhibited|treated with|administered|injected|stimulated|induced|(?<!all-)caus(?:e|es|ed|ing)|led to|leads to|drove|drives|triggered|triggers|abolished|restored|mechanis\w*)\b|随机(?:对照|分配|双盲)?|安慰剂|临床试验|干预|敲除|敲低|过表达|抑制剂|给药|注射|诱导|刺激|处理后|导致|引起|造成|诱发|阻断|恢复|机制/iu;
const OBSERVATIONAL_ASSOC_SOURCE_RE = /\b(?:associat(?:ed|ion|ions)|correlat(?:ed|es|ion|ions)|linked to|observational|cross-sectional|retrospective|case-control|longitudinal cohort|ecological(?: [\w-]+){0,3}|epidemiological survey)\b|相关|关联|观察性|横断面|回顾性|病例对照|问卷调查/iu;
const UNHEDGED_CAUSAL_CLAIM_RE = /(?<![-\w])(?:directly\s+(?:caus(?:es|ed|ing)|leads?\s+to|led\s+to|drives?|drove|induces?|induced|triggers?|triggered|produces?|produced)|caus(?:es|ed|ing)(?!\s+of\b)|(?:is|as|serves\s+as)\s+(?:a|the)\s+(?:direct\s+)?cause\s+of|causally\s+(?:drives?|leads?\s+to|induces?|determines?|explains?)|proves?\s+that\s+[^.]{1,40}\b(?:causes?|leads?\s+to|drives?))(?![-\w])|(?:直接)?(?:导致|引起|造成|诱发|决定了)|证明[^，。；]{1,20}(?:导致|引起|造成)|是[^，。；]{1,18}的(?:直接)?原因/iu;
const CAUSAL_HEDGE_RE = /\b(?:may|might|could|potentially|possibly|hypothesi[sz]ed to|suggested to|whether|(?:cannot|can\s*not|could not|unable to|insufficient to|do(?:es)? not)\s+(?:establish|prove|demonstrate|confirm|infer)|not prove causality)\b|可能|或许|或可|潜在|提示可能|尚不能证明|不能证明因果|未必导致/iu;

function splitClauses(str) {
  return String(str ?? '')
    .split(/(?<=[.!?])\s+|(?<=[。！？;；])\s*|(?:\s*,\s*|\s+)(?:whereas|while|although|however|but)\s+|，(?:但|而|然而|不过)/iu)
    .map(s => s.trim())
    .filter(Boolean);
}

function clauseTokens(str) {
  const stop = new Set(['that', 'this', 'with', 'from', 'were', 'have', 'which', 'than', 'between', 'into', 'after', 'before', 'group', 'groups', 'study', 'patients', 'participants']);
  return new Set(
    String(str ?? '').toLowerCase()
      .match(/[a-z]{4,}|[\u4e00-\u9fff]{2,}|\d+(?:\.\d+)?/gu)
      ?.filter(w => !stop.has(w)) ?? [],
  );
}

function bestAlignedClauses(excerptText, claimText) {
  const clauses = splitClauses(excerptText);
  if (clauses.length <= 1) return clauses;
  const target = clauseTokens(claimText);
  if (!target.size) return clauses;
  const scored = clauses.map(c => {
    const ct = clauseTokens(c);
    let score = 0;
    for (const tok of target) {
      if (ct.has(tok)) score += /^\d/.test(tok) ? 2.5 : 1;
    }
    return { clause: c, score };
  });
  const maxScore = Math.max(...scored.map(s => s.score));
  if (maxScore <= 0) return clauses;
  return scored.filter(s => s.score >= Math.max(1, maxScore * 0.5)).map(s => s.clause);
}

/**
 * Calibrated semantic & numerical claim verification gates (G1..G4).
 * Designed for < 3% false-positive rate on legitimate scientific paraphrasing,
 * unit conversions, rounding, multi-endpoint clauses, and clinical compound terms.
 */
export function evaluateSemanticClaimGates(claimText, evidenceRefs = [], { sentenceIndex = 0, numericEvidenceRefs = null } = {}) {
  const claim = text(claimText).trim();
  const numRefs = Array.isArray(numericEvidenceRefs) && numericEvidenceRefs.length ? numericEvidenceRefs : evidenceRefs;
  const quotes = (Array.isArray(numRefs) ? numRefs : [])
    .map(r => (typeof r === 'string' ? r : [r?.before ?? r?.context?.before ?? '', r?.quote ?? '', r?.after ?? r?.context?.after ?? ''].join(' ')))
    .filter(s => s && s.trim());
  const strictQuotes = (Array.isArray(evidenceRefs) ? evidenceRefs : [])
    .map(r => (typeof r === 'string' ? r : (r?.quote ?? '')))
    .filter(s => s && s.trim());
  if (!claim || !strictQuotes.length) return { passed: true, signals: [] };

  const joinedStrict = strictQuotes.join(' ');
  const joinedWithContext = quotes.join(' ');
  const signals = [];

  // G1: Semantic numeric provenance check
  const sourcePool = extractSourceNumbers(joinedWithContext);
  const claimTokens = extractClaimNumberTokens(claim);
  for (const tok of claimTokens) {
    if (!isNumberTraceable(tok, sourcePool)) {
      signals.push({
        sentence: sentenceIndex + 1,
        signal: 'g1_untraced_number',
        value: tok.raw,
        detail: `Sentence ${sentenceIndex + 1} states an untraced number (${tok.raw}) not derivable from bound bear_read excerpts.`,
        downgradeReason: `稿句数值（${tok.raw}）无法从所绑定的原文摘录推导或核实，已自动降为待核实。`,
      });
      break;
    }
  }

  // G2: Subgroup-to-population overgeneralization check
  if (!CROSS_SUBGROUP_CONSISTENCY_RE.test(joinedStrict) && SOURCE_RESTRICTIVE_SUBGROUP_RE.test(joinedStrict)) {
    const aligned = bestAlignedClauses(joinedStrict, claim);
    const alignedAllRestricted = aligned.length > 0 && aligned.every(c => SOURCE_RESTRICTIVE_SUBGROUP_RE.test(c));
    const alignedAnyUnrestricted = aligned.some(c => !SOURCE_RESTRICTIVE_SUBGROUP_RE.test(c));
    const explicitOverallClaim = CLAIM_OVERALL_ASSERTION_RE.test(claim);
    if ((alignedAllRestricted || (explicitOverallClaim && !alignedAnyUnrestricted)) && !CLAIM_QUALIFIER_PRESERVED_RE.test(claim)) {
      signals.push({
        sentence: sentenceIndex + 1,
        signal: 'g2_subgroup_cue_dropped',
        detail: `Sentence ${sentenceIndex + 1} generalizes a subgroup-restricted finding without preserving its population or condition qualifier.`,
        downgradeReason: '原文结论受特定亚组或限定条件约束，稿句抹除了该限定范围并泛化为一般结论，已自动降为待核实。',
      });
    }
  }

  // G3: Clause-aligned polarity / null-result flip check
  const alignedForPolarity = bestAlignedClauses(joinedStrict, claim);
  const nonSafetyAligned = alignedForPolarity.filter(c => !SAFETY_ABSENCE_RE.test(c));
  if (nonSafetyAligned.length > 0 && !SAFETY_ABSENCE_RE.test(claim)) {
    const allAlignedNull = nonSafetyAligned.every(c => NULL_EFFECT_RE.test(c) && !POSITIVE_EFFICACY_RE.test(c));
    const allAlignedPositive = nonSafetyAligned.every(c => POSITIVE_EFFICACY_RE.test(c) && !NULL_EFFECT_RE.test(c) && !EQUIV_NULL_CLAIM_RE.test(c));
    const claimPositive = POSITIVE_EFFICACY_RE.test(claim) && !NULL_EFFECT_RE.test(claim) && !EQUIV_NULL_CLAIM_RE.test(claim);
    const claimExplicitNull = NULL_EFFECT_RE.test(claim);
    if ((allAlignedNull && claimPositive) || (allAlignedPositive && claimExplicitNull)) {
      signals.push({
        sentence: sentenceIndex + 1,
        signal: 'g3_polarity_divergence',
        detail: `Sentence ${sentenceIndex + 1} reverses the statistical effect polarity (null vs. significant positive effect) reported in the bound excerpt.`,
        downgradeReason: '稿句的显著性或效应方向与所绑定原文摘录相反（如将阴性/无显著差异改写为显著有效），已自动降为待核实。',
      });
    }
  }

  // G4: Observational correlation-to-causation upgrade check
  if (
    OBSERVATIONAL_ASSOC_SOURCE_RE.test(joinedStrict)
    && !INTERVENTION_OR_CAUSAL_SOURCE_RE.test(joinedStrict)
    && UNHEDGED_CAUSAL_CLAIM_RE.test(claim)
    && !CAUSAL_HEDGE_RE.test(claim)
  ) {
    signals.push({
      sentence: sentenceIndex + 1,
      signal: 'g4_causal_upgrade',
      detail: `Sentence ${sentenceIndex + 1} upgrades an observational association/correlation into an unhedged direct causal claim.`,
      downgradeReason: '原文为观察性相关/关联结论，稿句将其直接拔高为无限定因果论断，已自动降为待核实。',
    });
  }

  return { passed: signals.length === 0, signals };
}


