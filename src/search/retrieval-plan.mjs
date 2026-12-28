import {
  SUPPORTED_SEARCH_MODES,
  normalizeDoi,
  politeContactEmail,
  safeReasonCode,
  uniqueDegradations,
} from './federated-transport.mjs';

export const RETRIEVAL_DEPTHS = Object.freeze(['quick', 'standard', 'deep']);
export const CLAIM_SCOPES = Object.freeze(['fulltext', 'abstract', 'structured_registry', 'metadata_only', 'discovery_only']);

const DEPTH_POLICY = Object.freeze({
  quick: { variants: 2, initial_providers: 2, max_rounds: 1, batch_size: 1 },
  standard: { variants: 3, initial_providers: 3, max_rounds: 2, batch_size: 2 },
  deep: { variants: 4, initial_providers: 4, max_rounds: 3, batch_size: 3 },
});

// Bounded, deterministic CJK -> English concept expansion. This is deliberately
// not a model call: it preserves the original query and never invents a source.
const CJK_CONCEPT_EXPANSIONS = Object.freeze([
  ['固态电解质', 'solid state electrolyte'], ['固体氧化物燃料电池', 'solid oxide fuel cell'],
  ['锂离子电池', 'lithium ion battery'], ['钠离子电池', 'sodium ion battery'],
  ['正极材料', 'cathode material'], ['负极材料', 'anode material'],
  ['离子导电', 'ionic conductivity'], ['电导率', 'conductivity'], ['电解质', 'electrolyte'],
  ['界面', 'interface'], ['机制', 'mechanism'], ['机理', 'mechanism'], ['稳定性', 'stability'],
  ['电催化', 'electrocatalysis'], ['钙钛矿', 'perovskite'], ['光伏', 'photovoltaic'],
  ['太阳能电池', 'solar cell'], ['蛋白质', 'protein'], ['基因编辑', 'gene editing'],
  ['基因', 'gene'], ['肿瘤', 'tumor'], ['癌症', 'cancer'], ['免疫治疗', 'immunotherapy'],
  ['临床试验', 'clinical trial'], ['随机对照', 'randomized controlled'], ['系统综述', 'systematic review'],
  ['荟萃分析', 'meta analysis'], ['元分析', 'meta analysis'], ['队列', 'cohort'],
  ['生物标志物', 'biomarker'], ['微生物组', 'microbiome'], ['催化', 'catalysis'],
  ['电池', 'battery'], ['储能', 'energy storage'], ['电化学', 'electrochemical'],
  ['机器学习', 'machine learning'], ['深度学习', 'deep learning'], ['大语言模型', 'large language model'],
  ['人工智能', 'artificial intelligence'], ['神经网络', 'neural network'], ['碳排放', 'carbon emissions'],
  ['政策评估', 'policy evaluation'], ['双重差分', 'difference in differences'],
  ['工具变量', 'instrumental variable'], ['断点回归', 'regression discontinuity'],
  ['密度泛函', 'density functional theory'], ['第一性原理', 'first principles'],
  ['生命周期', 'life cycle'], ['光催化', 'photocatalysis'], ['水分解', 'water splitting'],
  ['二氧化碳', 'carbon dioxide'], ['联邦学习', 'federated learning'], ['检索增强', 'retrieval augmented'],
  ['强化学习', 'reinforcement learning'], ['迁移学习', 'transfer learning'],
  ['自监督', 'self supervised'], ['多模态', 'multimodal'], ['自动驾驶', 'autonomous driving'],
  ['计算机视觉', 'computer vision'], ['自然语言', 'natural language'], ['量子计算', 'quantum computing'],
  ['量子比特', 'qubit'], ['暗物质', 'dark matter'], ['暗能量', 'dark energy'],
  ['超导', 'superconductivity'], ['集成电路', 'integrated circuit'], ['区块链', 'blockchain'],
  ['边缘计算', 'edge computing'], ['云计算', 'cloud computing'], ['公共关系', 'public relations'],
  ['公共卫生', 'public health'], ['心血管', 'cardiovascular'], ['流行病', 'epidemiology'],
  ['新陈代谢', 'metabolism'], ['代谢', 'metabolism'], ['细胞', 'cell'], ['小鼠', 'mouse'],
  ['患者', 'patients'], ['儿童', 'children'], ['疫苗', 'vaccine'], ['病毒', 'virus'],
  ['细菌', 'bacteria'], ['真菌', 'fungus'], ['寄生虫', 'parasite'], ['传感器', 'sensor'],
  ['质谱', 'mass spectrometry'], ['核磁', 'NMR'], ['衍射', 'diffraction'],
  ['半导体', 'semiconductor'], ['复合材料', 'composite'], ['聚合物', 'polymer'],
  ['分离', 'separation'], ['吸附', 'adsorption'], ['提取', 'extraction'], ['纯化', 'purification'],
  ['选择性', 'selectivity'], ['效率', 'efficiency'], ['反应', 'reaction'], ['通路', 'pathway'],
  ['表达', 'expression'], ['诊断', 'diagnosis'], ['治疗', 'treatment'], ['风险', 'risk'],
  ['影响', 'effect'], ['比较', 'comparison'], ['对比', 'comparison'], ['综述', 'review'],
  ['研究', 'research'], ['进展', 'advances'], ['挑战', 'challenges'], ['应用', 'applications'],
  ['性能', 'performance'], ['设计', 'design'], ['制备', 'synthesis'], ['表征', 'characterization'],
  ['材料', 'material'], ['能源', 'energy'], ['化学', 'chemical'], ['分子', 'molecule'],
  ['化合物', 'compound'], ['金属', 'metal'], ['合金', 'alloy'], ['陶瓷', 'ceramic'],
  ['表面', 'surface'], ['缺陷', 'defect'], ['纳米', 'nano'], ['薄膜', 'thin film'],
  ['气候', 'climate'], ['环境', 'environment'], ['污染', 'pollution'], ['海洋', 'ocean'],
  ['生态', 'ecology'], ['进化', 'evolution'], ['基因组', 'genome'], ['转录', 'transcription'],
  ['统计', 'statistical'], ['概率', 'probability'], ['数学', 'mathematical'], ['物理', 'physics'],
  ['天文', 'astronomy'], ['宇宙', 'universe'], ['星系', 'galaxy'], ['引力', 'gravity'],
  ['相对论', 'relativity'], ['拓扑', 'topology'], ['光子', 'photon'], ['光学', 'optics'],
  ['激光', 'laser'], ['通信', 'communication'], ['数据库', 'database'], ['密码', 'cryptography'],
  ['加密', 'encryption'], ['问答', 'question answering'], ['推荐', 'recommendation'],
  ['语音', 'speech'], ['芯片', 'chip'], ['纠错', 'error correction'], ['机器人', 'robot'],
  ['制造', 'manufacturing'], ['农业', 'agriculture'], ['作物', 'crop'], ['土壤', 'soil'],
  ['食品', 'food'], ['营养', 'nutrition'], ['肥胖', 'obesity'], ['神经', 'neural'],
  ['大脑', 'brain'], ['认知', 'cognition'], ['心理', 'psychology'], ['社会', 'social'],
  ['城市', 'urban'], ['水', 'water'], ['空气', 'air'], ['生物', 'biological'],
  ['药物', 'drug'], ['临床', 'clinical'], ['数据', 'data'], ['模型', 'model'],
  ['算法', 'algorithm'], ['优化', 'optimization'], ['预测', 'prediction'], ['检测', 'detection'],
  ['成像', 'imaging'], ['网络', 'network'], ['图', 'graph'], ['安全', 'security'],
  ['隐私', 'privacy'], ['系统', 'system'], ['控制', 'control'], ['专利', 'patent'],
  ['标准', 'standard'], ['法规', 'regulation'], ['政策', 'policy'], ['经济', 'economic'],
  ['贫困', 'poverty'], ['教育', 'education'], ['健康', 'health'],
].map(([cjk, en]) => [cjk, en.toLowerCase()]).sort((a, b) => b[0].length - a[0].length));

const RELEVANCE_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into', 'is', 'it', 'of', 'on', 'or',
  'that', 'the', 'this', 'to', 'was', 'were', 'with', 'study', 'studies', 'analysis', 'method', 'methods',
  'review', 'paper', 'research', 'evidence', 'result', 'results', 'approach', 'application', 'applications',
  'performance', 'effect', 'effects', 'using', 'based', 'new', 'novel', 'report', 'reports',
]);

const CLAIM_SCOPE_RANK = Object.freeze({ discovery_only: 1, metadata_only: 2, abstract: 3, structured_registry: 4, fulltext: 5 });
const ACQUISITION_CLAIM_SCOPE = Object.freeze({
  bibliographic_abstract: 'abstract',
  structured_registry: 'structured_registry',
  bibliographic_metadata: 'metadata_only',
  discovery_only: 'discovery_only',
  fulltext: 'fulltext',
  open_access_fulltext: 'fulltext',
  open_access_pdf: 'fulltext',
  fetched_text: 'fulltext',
  parsed_fulltext: 'fulltext',
  firecrawl_fulltext: 'fulltext',
  pdf_text: 'fulltext',
  jats_fulltext: 'fulltext',
  article_body: 'fulltext',
});

function uniqueBounded(values, limit) {
  const out = [];
  const seen = new Set();
  for (const raw of values) {
    const value = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value.slice(0, 1200));
    if (out.length >= limit) break;
  }
  return out;
}

function queryTerms(text) {
  const source = String(text ?? '').normalize('NFKC').toLowerCase();
  const latin = source.match(/[a-z0-9]+(?:[-_][a-z0-9]+)*/g) ?? [];
  const cjkRuns = source.match(/[\u3400-\u9fff]+/g) ?? [];
  const cjk = cjkRuns.flatMap(run => {
    const grams = [];
    for (let i = 0; i + 1 < run.length; i++) grams.push(run.slice(i, i + 2));
    return grams;
  });
  return uniqueBounded([...latin, ...cjk], 24).filter(term => term.length > 1 && !RELEVANCE_STOPWORDS.has(term));
}

function identifierQueries(query) {
  const text = String(query ?? '');
  const directDoi = normalizeDoi(text);
  const rawDois = (text.match(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi(?:\s*:|\s+))?10\.\d{4,9}\/\S+/gi) ?? [])
    .map(v => normalizeDoi(v))
    .filter(Boolean);
  const values = [
    ...(directDoi ? [directDoi] : []),
    ...rawDois,
    ...(text.match(/\bNCT\d{8}\b/gi) ?? []),
    ...(text.match(/\bPMID\s*:?\s*\d{1,9}\b/gi) ?? []),
    ...(text.match(/\b(?:arxiv:)?\d{4}\.\d{4,5}(?:v\d+)?\b/gi) ?? []),
  ].map(value => value.replace(/[.,;:)\]>]+$/, '').trim());
  return uniqueBounded(values, 4);
}

/** Build a bounded bilingual query plan without replacing the caller's query. */
export function buildRetrievalQueryPlan({ query, mode = 'auto', depth = 'standard', inferMode = inferSearchMode } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 1200) {
    throw new Error('Provide a search query of 1 to 1200 characters');
  }
  if (!RETRIEVAL_DEPTHS.includes(depth)) throw new Error(`Invalid retrieval depth "${depth}"`);
  if (!SUPPORTED_SEARCH_MODES.includes(mode)) throw new Error(`Invalid search mode "${mode}"`);
  const original = query;
  const clean = query.trim();
  const effectiveMode = mode === 'auto' ? inferMode(clean) : mode;
  const cjkDetected = /[\u3400-\u9fff]/.test(clean);
  const translated = [];
  let strongCjkChars = 0;
  let remainder = clean;
  for (const [cjk, en] of CJK_CONCEPT_EXPANSIONS) {
    if (!remainder.includes(cjk)) continue;
    const enTokens = en.split(/\s+/).filter(Boolean);
    translated.push(...enTokens);
    if (enTokens.some(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()) && !WEAK_METHOD_TERMS.has(t.toLowerCase()))) {
      strongCjkChars += (cjk.match(/[\u4e00-\u9fff]/g) ?? []).length;
    }
    remainder = remainder.replaceAll(cjk, ' ');
  }
  const existingLatin = (clean.match(/[A-Za-z0-9][A-Za-z0-9._:+/#-]*/g) ?? [])
    .filter(token => token.length > 1 && !RELEVANCE_STOPWORDS.has(token.toLowerCase()));
  const strongTranslated = uniqueBounded(translated, 12)
    .filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()) && !WEAK_METHOD_TERMS.has(t.toLowerCase()));
  const totalHanChars = (clean.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const hasMeaningfulEnglishCore = strongTranslated.length > 0 && (
    existingLatin.length > 0
    || strongTranslated.length >= 2
    || (totalHanChars > 0 && strongCjkChars / totalHanChars >= 0.35)
  );
  const englishCore = hasMeaningfulEnglishCore ? uniqueBounded(translated, 12).join(' ') : '';
  const allowTranslatedTerms = !cjkDetected || hasMeaningfulEnglishCore || existingLatin.length > 0;
  const coreTerms = allowTranslatedTerms
    ? uniqueBounded([...translated, ...existingLatin, ...queryTerms(remainder)], 12)
    : uniqueBounded([...queryTerms(clean)], 12);
  const ids = identifierQueries(clean);
  const isPureIdentifier = Boolean(
    normalizeDoi(clean)
    || /^(?:PMID\s*[:#]?\s*[1-9]\d{0,8}|NCT\d{8}|(?:arXiv:\s*)?\d{4}\.\d{4,5}(?:v\d+)?)$/i.test(clean),
  );
  const review = /\b(?:systematic\s+review|meta[- ]analysis|literature\s+review|scoping\s+review|umbrella\s+review|state\s+of\s+the\s+art)\b|综述|荟萃|元分析|系统评价/i.test(clean);
  const numeric = /\b(?:how\s+much|how\s+many|percentage|percent|rate|ratio|number|value)\b|多少|数值|比例|百分比|增长率|吞吐量|含量/i.test(clean);
  const intent = review ? 'review' : numeric ? 'fact' : 'exploratory';
  const facets = [{ id: 'core', label: '核心概念', terms: coreTerms, required: true }];
  if (/\b(?:mechanism|pathway|why|how)\b|机制|机理|原理|通路/i.test(clean)) {
    facets.push({ id: 'mechanism', label: '机制或通路', terms: uniqueBounded([...coreTerms, 'mechanism', 'pathway'], 12), required: false });
  }
  if (/\b(?:recent|latest|advances?|202[4-6])\b|最近|近期|最新|进展/i.test(clean)) {
    facets.push({ id: 'recent', label: '近期进展', terms: uniqueBounded([...coreTerms, 'recent', 'advances'], 12), required: false });
  }
  if (ids.length) facets.push({ id: 'identifiers', label: '标识符定位', terms: ids, required: true });

  const policy = DEPTH_POLICY[depth];
  const core = coreTerms.length ? coreTerms.join(' ') : clean;
  const intentTerm = review ? 'review' : numeric ? 'evidence' : 'research';
  const candidates = [];
  if (!isPureIdentifier) {
    if (englishCore && englishCore.toLowerCase() !== clean.toLowerCase()) candidates.push(englishCore);
    if (core.toLowerCase() !== clean.toLowerCase()) candidates.push(core);
    candidates.push(`${core} ${intentTerm}`);
    if (ids.length) candidates.push(ids.join(' '));
    candidates.push(`${core} evidence`);
    if (coreTerms.length > 3) {
      const middle = Math.ceil(coreTerms.length / 2);
      candidates.push(coreTerms.slice(0, middle).join(' '));
      candidates.push(coreTerms.slice(middle).join(' '));
    }
  }
  const variants = isPureIdentifier
    ? []
    : uniqueBounded(candidates, policy.variants)
        .filter(value => value.toLowerCase() !== clean.toLowerCase())
        .slice(0, policy.variants);
  if (!isPureIdentifier) {
    while (variants.length < 2) {
      const suffix = variants.length === 0 ? intentTerm : 'evidence';
      const candidate = `${clean} ${suffix}`;
      if (variants.some(value => value.toLowerCase() === candidate.toLowerCase())) break;
      variants.push(candidate.slice(0, 1200));
    }
  }
  return {
    original_query: original,
    effective_query: clean,
    mode: effectiveMode,
    depth,
    intent,
    variants,
    queries: [clean, ...variants].slice(0, 5),
    facets,
    identifiers: ids,
    expansion: {
      cjk_detected: cjkDetected,
      english_core: englishCore,
      limited: cjkDetected && !englishCore,
    },
    bounds: { max_variants: 4, max_queries: 5, max_query_chars: 1200 },
  };
}

/** Normalize claim scope and make citable/claim_ready mechanically consistent. */
export function normalizeHitClaimScope(hit = {}, { allowMetadataCitable = false } = {}) {
  const inferred = hit?.citable === false
    ? 'discovery_only'
    : String(hit?.summary ?? '').trim().length >= 120 ? 'abstract' : 'metadata_only';
  const explicitCandidates = [
    ACQUISITION_CLAIM_SCOPE[hit?.acquisition_level],
    hit?.claim_scope,
    hit?.evidence_scope === 'abstract_only' ? 'abstract' : undefined,
  ].filter(scope => CLAIM_SCOPES.includes(scope));
  const candidates = explicitCandidates.length ? explicitCandidates : [inferred];
  const claimScope = candidates.sort((a, b) => CLAIM_SCOPE_RANK[a] - CLAIM_SCOPE_RANK[b])[0] ?? 'discovery_only';
  const identifiers = hit?.identifiers ?? {};
  const hasIdentity = Boolean(hit?.title && (hit?.canonical_url || identifiers.doi || identifiers.pmid || identifiers.arxiv || identifiers.nct));
  const citableByScope = ['fulltext', 'abstract', 'structured_registry'].includes(claimScope)
    || (allowMetadataCitable && claimScope === 'metadata_only');
  const allowScopePromotion = allowMetadataCitable
    && claimScope === 'metadata_only'
    && hit?.acquisition_level === 'bibliographic_metadata'
    && hit?.evidence_scope === 'metadata_only_do_not_cite_claims';
  const citable = citableByScope
    && (hit?.citable !== false || allowScopePromotion)
    && hit?.kind !== 'web_discovery'
    && hasIdentity;
  return {
    ...hit,
    claim_scope: claimScope,
    claim_ready: citable && (claimScope === 'fulltext' || claimScope === 'structured_registry'),
    citable,
  };
}

const WEAK_METHOD_TERMS = new Set([
  'total', 'protein', 'proteins', 'control', 'controls', 'linear', 'range', 'model', 'models',
  'level', 'levels', 'change', 'changes', 'altered', 'human', 'humans', 'mouse', 'mice',
  'rat', 'rats', 'cell', 'cells', 'tissue', 'tissues', 'sample', 'samples', 'assay',
  'detection', 'quantification', 'quantitative', 'quantify', 'analysis', 'method', 'methods',
  'western', 'blot', 'blots', 'blotting', 'immunoblot', 'immunoblotting',
  'stain', 'stains', 'staining', 'normalization', 'normalized', 'normalize',
  'mechanism', 'mechanisms', 'pathway', 'pathways', 'regulation', 'activation',
  'function', 'functions', 'role', 'roles', 'clinical', 'treatment', 'therapy',
  'diagnosis', 'risk', 'expression', 'disease', 'diseases', 'system', 'systems',
  'data', 'process', 'advances', 'challenges', 'comparison', 'design', 'synthesis',
  'characterization', 'efficiency', 'stability', 'selectivity', 'reaction',
  'biological', 'patient', 'patients', 'research',
]);

function hitRelevance(hit, queryPlan) {
  const title = String(hit?.title ?? '').toLowerCase();
  const summary = String(hit?.summary ?? '').toLowerCase();
  const identifiers = Object.values(hit?.identifiers ?? {}).filter(Boolean).map(value => String(value).toLowerCase());
  const text = `${title} ${summary} ${identifiers.join(' ')}`;
  for (const identifier of queryPlan.identifiers ?? []) {
    if (text.includes(identifier.toLowerCase())) return { relevant: true, score: 1, reason: 'identifier_match' };
  }
  const terms = queryPlan.facets?.find(facet => facet.id === 'core')?.terms ?? queryTerms(queryPlan.effective_query);
  if (!terms.length) return { relevant: true, score: null, reason: 'no_assessable_core_terms' };
  const matched = terms.filter(term => text.includes(term.toLowerCase()));
  const titleMatched = terms.filter(term => title.includes(term.toLowerCase()));
  const coverage = matched.length / terms.length;
  const titleCoverage = titleMatched.length / terms.length;
  const weightedScore = Number((0.65 * coverage + 0.35 * titleCoverage).toFixed(3));
  const genericOnly = matched.length > 0 && matched.every(term => RELEVANCE_STOPWORDS.has(term.toLowerCase()));
  const strongMatched = matched.filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()) && !WEAK_METHOD_TERMS.has(t.toLowerCase()));
  const strongTitleMatched = titleMatched.filter(t => !RELEVANCE_STOPWORDS.has(t.toLowerCase()) && !WEAK_METHOD_TERMS.has(t.toLowerCase()));
  const relevant = terms.length >= 4
    ? (!genericOnly && strongMatched.length >= 1 && (strongTitleMatched.length > 0 || coverage >= 0.36))
    : (!genericOnly && (titleMatched.length > 0 || coverage >= 0.5 || (coverage >= 0.25 && summary.length >= 120)));
  if (!relevant && (hit?.sources_matched ?? []).some(s => s === 'bohr_paid' || s === 'exa_paid' || s === 'parallel_paid') && hit?.citable !== false) {
    const upstream = hit?.upstream_relevance_score;
    if ((Number.isFinite(upstream) && upstream >= 60) || (queryPlan?.expansion?.cjk_detected && summary.length >= 80)) {
      return {
        relevant: true,
        score: Number.isFinite(upstream) ? Number(Math.min(1, upstream / 100).toFixed(3)) : 0.75,
        reason: 'bohr_semantic_match',
      };
    }
  }
  return {
    relevant,
    score: weightedScore,
    reason: genericOnly ? 'generic_terms_only' : relevant ? 'core_concept_match' : 'core_concept_missing',
  };
}

export function retrievalThresholds(queryPlan) {
  const depth = queryPlan?.depth ?? 'standard';
  const review = queryPlan?.intent === 'review';
  const table = review
    ? {
        quick: { relevant: 3, substantive: 2, independent: 3, source_families: 2 },
        standard: { relevant: 5, substantive: 3, independent: 5, source_families: 2 },
        deep: { relevant: 8, substantive: 5, independent: 8, source_families: 3 },
      }
    : {
        quick: { relevant: 1, substantive: 1, independent: 1, source_families: 1 },
        standard: { relevant: 2, substantive: 1, independent: 2, source_families: 1 },
        deep: { relevant: 3, substantive: 2, independent: 3, source_families: 2 },
      };
  return {
    ...table[depth],
    facets: (queryPlan?.facets ?? []).filter(facet => facet.required).length || 1,
  };
}

function independentEvidenceCount(hits) {
  const families = new Set();
  for (const hit of hits) {
    const ids = hit.identifiers ?? {};
    const titleKey = String(hit.title ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const key = ids.doi || ids.pmid || ids.arxiv || ids.nct || titleKey || hit.canonical_url || hit.hit_id;
    if (key) families.add(String(key).toLowerCase());
  }
  return families.size;
}

function diagnosticToDegradation(diagnostic) {
  const status = safeReasonCode(diagnostic.status, 'provider_failed');
  const retryable = /timeout|429|5\d\d|network|cooldown|busy|transient|rejected_promise/i.test(status);
  return {
    capability: `retrieval.${safeReasonCode(diagnostic.provider, 'provider')}`,
    reason_code: safeReasonCode(diagnostic.reason_code ?? status),
    impact: `${safeReasonCode(diagnostic.provider, 'Provider')} returned no usable evidence (${status})`,
    retryable,
  };
}

export function assessRetrieval({ queryPlan, results = [], diagnostics = [], providersQueried = [], degradations = [], transportStatus = 'completed', filterRelevance = true, exactIdentity = false } = {}) {
  const plan = queryPlan ?? buildRetrievalQueryPlan({ query: 'retrieval', depth: 'standard' });
  const normalized = (Array.isArray(results) ? results : []).map(hit => normalizeHitClaimScope(hit, { allowMetadataCitable: exactIdentity }));
  const scored = normalized.map(hit => ({ hit, relevance: hitRelevance(hit, plan) }));
  const relevant = filterRelevance ? scored.filter(row => row.relevance.relevant) : scored;
  const excluded = filterRelevance ? scored.filter(row => !row.relevance.relevant) : [];
  const relevantHits = relevant.map(row => ({
    ...row.hit,
    relevance_score: row.relevance.score,
    relevance_reason: row.relevance.reason,
  }));
  const sourceResults = (Array.isArray(diagnostics) ? diagnostics : []).map(diagnostic => {
    const provider = safeReasonCode(diagnostic.provider, 'provider');
    const status = safeReasonCode(diagnostic.status, 'unknown');
    const successful = status === 'completed' || status === 'empty' || status === 'early_exit_cancelled';
    const matched = relevantHits.filter(hit => (hit.sources_matched ?? []).includes(provider));
    const relevantCount = matched.length || (providersQueried.length === 1 && provider === providersQueried[0] ? relevantHits.length : 0);
    return {
      provider,
      status,
      query: typeof diagnostic.query === 'string' ? diagnostic.query.slice(0, 400) : null,
      hit_count: Number.isSafeInteger(diagnostic.hit_count) ? diagnostic.hit_count : 0,
      relevant_count: relevantCount,
      successful,
      ...(typeof diagnostic.fallback === 'boolean' ? { fallback: diagnostic.fallback } : {}),
      ...(Number.isSafeInteger(diagnostic.http_status) ? { http_status: diagnostic.http_status } : {}),
      ...(Number.isSafeInteger(diagnostic.retry_after_ms) ? { retry_after_ms: diagnostic.retry_after_ms } : {}),
      ...(diagnostic.reason_code ? { reason_code: safeReasonCode(diagnostic.reason_code) } : {}),
      ...(diagnostic.error_code ? { error_code: safeReasonCode(diagnostic.error_code) } : {}),
      ...(typeof diagnostic.error_detail === 'string' && diagnostic.error_detail ? { error_detail: diagnostic.error_detail.slice(0, 300) } : {}),
      ...(typeof diagnostic.task_id === 'string' && diagnostic.task_id ? { task_id: diagnostic.task_id.slice(0, 80) } : {}),
    };
  });
  for (const provider of uniqueBounded(providersQueried, 40)) {
    if (sourceResults.some(row => row.provider === provider)) continue;
    sourceResults.push({ provider, status: 'completed', query: null, hit_count: relevantHits.length, relevant_count: relevantHits.length, successful: true });
  }
  const failedProviders = [...new Set(sourceResults.filter(row => !row.successful).map(row => row.provider))];
  const successfulProviders = [...new Set(sourceResults.filter(row => row.successful).map(row => row.provider))];
  const contributingProviders = [...new Set(sourceResults.filter(row => row.relevant_count > 0).map(row => row.provider))];
  const matchedSources = [...new Set(relevantHits.flatMap(hit => hit.sources_matched ?? []))];
  const sourceFamilies = contributingProviders.length || matchedSources.length || (relevantHits.length ? 1 : 0);
  const substantiveHits = relevantHits.filter(hit => hit.citable && ['fulltext', 'abstract', 'structured_registry'].includes(hit.claim_scope)).length;
  const counts = {
    total_hits: normalized.length,
    returned_hits: relevantHits.length,
    relevant_hits: relevantHits.length,
    citable_hits: relevantHits.filter(hit => hit.citable).length,
    substantive_hits: substantiveHits,
    claim_ready_hits: relevantHits.filter(hit => hit.claim_ready).length,
    abstract_hits: relevantHits.filter(hit => hit.claim_scope === 'abstract').length,
    fulltext_hits: relevantHits.filter(hit => hit.claim_scope === 'fulltext').length,
    registry_hits: relevantHits.filter(hit => hit.claim_scope === 'structured_registry').length,
    metadata_only_hits: relevantHits.filter(hit => hit.claim_scope === 'metadata_only').length,
    discovery_only_hits: relevantHits.filter(hit => hit.claim_scope === 'discovery_only').length,
    excluded_hits: excluded.length,
    independent_evidence: independentEvidenceCount(relevantHits),
    source_families: sourceFamilies,
    successful_sources: successfulProviders.length,
    failed_sources: failedProviders.length,
    facets_covered: 0,
    facets_required: 0,
  };
  const facetCoverage = (plan.facets ?? []).map(facet => {
    const terms = facet.terms ?? [];
    const matching = terms.length
      ? relevantHits.filter(hit => {
        const text = `${hit.title ?? ''} ${hit.summary ?? ''} ${Object.values(hit.identifiers ?? {}).join(' ')}`.toLowerCase();
        return terms.some(term => text.includes(String(term).toLowerCase()));
      }).length
      : relevantHits.length;
    return { facet_id: facet.id, required: facet.required !== false, covered: matching > 0, matching_hits: matching };
  });
  counts.facets_covered = facetCoverage.filter(facet => facet.required && facet.covered).length;
  counts.facets_required = facetCoverage.filter(facet => facet.required).length || 1;
  const baseThresholds = retrievalThresholds(plan);
  const thresholds = exactIdentity
    ? { relevant: 1, substantive: 1, independent: 1, source_families: 1, facets: 1 }
    : baseThresholds;
  const missing = [];
  if (counts.relevant_hits < thresholds.relevant) missing.push('relevant_hits');
  // Ordinary searches require substantive evidence (abstract/fulltext/registry), never metadata_only;
  // exact identity lookups (DOI/exact_title) accept authoritative metadata identity hits.
  const effectiveSubstantive = exactIdentity ? counts.citable_hits : substantiveHits;
  if (effectiveSubstantive < thresholds.substantive) missing.push('substantive_evidence');
  if (counts.independent_evidence < thresholds.independent) missing.push('independent_evidence');
  if (counts.source_families < thresholds.source_families) missing.push('source_families');
  if (counts.facets_covered < thresholds.facets) missing.push('facet_coverage');
  if (thresholds.claim_ready && counts.claim_ready_hits < thresholds.claim_ready) missing.push('claim_ready_evidence');
  const providerDegradations = sourceResults.filter(row => !row.successful).map(diagnosticToDegradation);
  let status = 'sufficient';
  if (transportStatus === 'rejected') status = 'rejected';
  else if (transportStatus === 'cancelled') status = 'cancelled';
  else if (transportStatus === 'failed' || (failedProviders.length > 0 && successfulProviders.length === 0 && relevantHits.length === 0)) status = 'failed';
  else if (counts.relevant_hits === 0 || counts.citable_hits === 0) status = 'insufficient';
  else if (missing.length > 0) status = 'partial';
  const reasons = [];
  if (counts.relevant_hits === 0) reasons.push('no_relevant_hits');
  if (counts.citable_hits === 0) reasons.push('no_citable_hits');
  if (missing.length) reasons.push(`below_threshold:${missing.join(',')}`);
  if (providerDegradations.length) reasons.push('provider_degradations');
  if (status === 'failed') reasons.push('transport_or_all_providers_failed');
  if (status === 'rejected') reasons.push('retrieval_rejected');
  if (status === 'cancelled') reasons.push('retrieval_cancelled');
  const sufficiencyDegradation = ['insufficient', 'partial'].includes(status)
    ? [{
        capability: 'retrieval.sufficiency',
        reason_code: status === 'insufficient' ? 'evidence_insufficient' : 'evidence_partial',
        impact: status === 'insufficient'
          ? 'No relevant citable evidence met the retrieval floor; do not present a cited answer as established'
          : 'Some relevant evidence was found, but the configured depth floor was not fully met',
        retryable: true,
      }]
    : [];
  const allDegradations = uniqueDegradations([...degradations, ...providerDegradations, ...sufficiencyDegradation]);
  const assessment = {
    status,
    query_plan: plan,
    source_results: sourceResults,
    counts,
    sufficiency: {
      sufficient: status === 'sufficient',
      thresholds,
      missing,
      reasons,
      facet_coverage: facetCoverage,
      excluded_hits: excluded.map(row => ({
        hit_id: row.hit.hit_id ?? null,
        title: String(row.hit.title ?? '').slice(0, 300),
        reason: row.relevance.reason,
        relevance_score: row.relevance.score,
      })),
    },
    degradations: allDegradations,
  };
  return { assessment, diagnostics: sourceResults, degradations: allDegradations, normalized_results: relevantHits, excluded_results: excluded.map(row => row.hit) };
}

export function inferSearchMode(query) {
  const q = String(query ?? '');
  if (/\bNCT\d{8}\b|\b(?:clinical\s+trial|phase\s+(?:i|ii|iii|iv|1|2|3|4)\b|randomized\s+controlled\s+trial|placebo-controlled)\b/i.test(q)) {
    return 'clinical_trial';
  }
  if (/\b(?:inchikey|smiles|chembl\d+|pubchem|iupac\s+name|molecular\s+formula|cas\s+\d{2,7}-\d{2}-\d)\b/i.test(q)) {
    return 'chemical';
  }
  if (/\b(?:rfc\s*[-#]?\s*\d{3,5}|ietf|internet-draft|us\d{7,}[ab]\d?|wo20\d{2}\d+|patent\s+application)\b/i.test(q)) {
    return 'patents_standards';
  }
  if (/\b(?:world\s+bank|gdp\s+growth|monetary\s+policy|fiscal\s+multiplier|sovereign\s+debt|carbon\s+tax|poverty\s+headcount|tariff\s+passthrough)\b/i.test(q)) {
    return 'econ_policy';
  }
  if (/\b(?:consort|prisma|strobe|grade\s+framework|cochrane\s+risk|arrives?\s+guideline|tafel\s+slope|faradaic\s+efficiency|isos\s+protocol|gum\s+uncertainty|krippendorff|spiec-easi|difference-in-differences|weak\s+instrument|sample\s+size\s+calculation|experimental\s+rigor)\b/i.test(q)) {
    return 'methodology';
  }
  const hasExplicitAcademicPaperCue = /\b(?:doi|pmid|pmcid|arxiv|pubmed|journal|peer-reviewed|meta-analysis|systematic\s+review|in\s+vitro|in\s+vivo|dft\s+calculation|crystal\s+structure)\b/i.test(q);
  const webDiscoveryCueRe = /(?:\b(?:site:|https?:\/\/|\.gov\b|\.int\b|fda|ema|epa|cdc|who|sec|ftc|nist|osha|noaa|nasa|dot|faa|nhtsa|echa|eia|iea|ipcc|iso\s*\/?\s*iec|iso\s+\d+|iec\s+\d+|astm\s*[a-z]?\d*|ansi|fips\s*\d+|gb\/t|yy\/t|jjf|regulation|regulatory|directive|compliance|statute|legislation|executive\s+order|federal\s+register|press\s+release|news\s+release|white\s*paper|technical\s+monograph|technical\s+report|official\s+report|annual\s+report|statistical\s+bulletin|census|bureau\s+of|department\s+of|ministry\s+of|clinical\s+report|approval\s+summary|pricing|market\s+share|release\s+notes|benchmark\s+results|official\s+documentation)\b|(?:白皮书|国家标准|行业标准|法规|监管|管理办法|条例|法案|征求意见稿|政府工作报告|统计公报|统计年鉴|新闻发布|官方公告|官网|政策解读|技术规范|指导原则|审批|行业报告|临床报告|发布公告))|(?:^|\s)202[4-6]\b.*?\b(?:release|launch|announcement|rule|policy|guidance|approval|standard|statistics|survey|report|pricing|benchmark|model|version|update|ban|recall)\b/i;
  if (!hasExplicitAcademicPaperCue && webDiscoveryCueRe.test(q)) {
    return 'web_discovery';
  }
  if (/\b(?:arxiv|transformer|self-attention|large\s+language\s+model|quantum\s+computing|hamiltonian|complexity\s+bound|neural\s+network|mosfet|subthreshold|compiler)\b/i.test(q)) {
    return 'cs_physics';
  }
  if (/\b(?:perovskite|electrocatal\w*|lithium[- ]ion|solid[- ]state\s+electrolyte|zeolite|metal[- ]organic\s+framework|xps\s+spectra|xrd\s+rietveld|calcination|catalytic\s+selectivity)\b/i.test(q)) {
    return 'materials_chem';
  }
  if (/\b(?:crispr|mrna|gene\s+editing|oncology|immunotherapy|cytokine|kinase|biomarker|pharmacokinetic|cohort|preclinical|apoptosis|microbiome)\b/i.test(q)) {
    return 'biomed';
  }
  if (/\b202[4-6]\b/.test(q) && /\b(?:news|agency|entity|company|organization|framework|guideline|report|policy|standard|data|statistics)\b/i.test(q)) {
    return 'web_discovery';
  }
  return 'auto';
}

export function planProvidersForMode(effectiveMode, { hasOpenAlexKey = false, hasBohrKey = false, hasExaKey = false, hasParallelKey = false, hasCjkQuery = false } = {}) {
  const hasPoliteEmail = Boolean(politeContactEmail());
  const hasAnyPaidSearch = Boolean(hasBohrKey || hasExaKey || hasParallelKey);
  const tierScore = p => {
    if (p === 'bohr_paid') return hasBohrKey ? 110 : 10;
    if (p === 'exa_paid') return hasExaKey ? 100 : 10;
    if (p === 'parallel_paid') return hasParallelKey ? 98 : 10;
    if (p === 'openalex') return (hasOpenAlexKey || hasAnyPaidSearch) ? 95 : 15;
    if (p === 'crossref' || p === 'ncbi_eutils') return hasPoliteEmail ? 70 : 60;
    return 40;
  };
  const orderWithKeylessOpenAlex = list => (
    hasOpenAlexKey
      ? list
      : [...list.filter(p => p !== 'openalex'), ...list.filter(p => p === 'openalex')]
  );
  let plan;
  if (hasBohrKey) {
    const secondaryPaid = hasExaKey ? ['exa_paid'] : hasParallelKey ? ['parallel_paid'] : [];
    const extraPaid = hasExaKey && hasParallelKey ? ['parallel_paid'] : [];
    switch (effectiveMode) {
      case 'clinical_trial':
        plan = { primary: ['bohr_paid', 'clinicaltrials_v2'], fallback: [...secondaryPaid, ...extraPaid, 'openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'] };
        break;
      case 'cs_physics':
        plan = { primary: ['bohr_paid', hasOpenAlexKey ? 'openalex' : 'arxiv'], fallback: [...secondaryPaid, ...extraPaid, 'openalex', 'crossref', 'arxiv'] };
        break;
      default:
        plan = {
          primary: ['bohr_paid', ...(secondaryPaid.length ? secondaryPaid : [hasOpenAlexKey ? 'openalex' : 'crossref'])],
          fallback: [...extraPaid, 'openalex', 'ncbi_eutils', 'crossref', 'europe_pmc', 'arxiv'],
        };
        break;
    }
  } else if (hasExaKey && hasParallelKey) {
    switch (effectiveMode) {
      case 'clinical_trial':
        plan = { primary: ['clinicaltrials_v2', 'exa_paid'], fallback: ['parallel_paid', 'openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'] };
        break;
      case 'web_discovery':
      case 'patents_standards':
        plan = { primary: ['parallel_paid', 'exa_paid'], fallback: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc'] };
        break;
      case 'cs_physics':
        plan = { primary: ['exa_paid', 'parallel_paid'], fallback: ['openalex', 'crossref', 'arxiv'] };
        break;
      default:
        plan = { primary: ['exa_paid', 'parallel_paid'], fallback: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv'] };
        break;
    }
  } else if (hasExaKey || hasParallelKey) {
    const paid = hasExaKey ? 'exa_paid' : 'parallel_paid';
    switch (effectiveMode) {
      case 'clinical_trial':
        plan = { primary: ['clinicaltrials_v2', paid], fallback: ['openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'] };
        break;
      case 'biomed':
      case 'chemical':
        plan = { primary: [paid, hasOpenAlexKey ? 'openalex' : 'ncbi_eutils'], fallback: ['openalex', 'ncbi_eutils', 'crossref', 'europe_pmc'] };
        break;
      case 'cs_physics':
        plan = { primary: [paid, hasOpenAlexKey ? 'openalex' : 'arxiv'], fallback: ['openalex', 'crossref', 'arxiv'] };
        break;
      default:
        plan = { primary: [paid, hasOpenAlexKey ? 'openalex' : 'crossref'], fallback: ['openalex', 'crossref', 'ncbi_eutils', 'europe_pmc', 'arxiv'] };
        break;
    }
  } else {
    switch (effectiveMode) {
      case 'biomed':
      case 'chemical':
        plan = {
          primary: hasOpenAlexKey ? ['openalex', 'ncbi_eutils'] : ['ncbi_eutils', 'crossref', 'europe_pmc'],
          fallback: ['crossref', 'europe_pmc', 'openalex'],
        };
        break;
      case 'cs_physics':
        plan = {
          primary: ['arxiv', 'openalex'],
          fallback: ['crossref', 'europe_pmc'],
        };
        break;
      case 'clinical_trial':
        plan = {
          primary: ['clinicaltrials_v2', 'ncbi_eutils', 'europe_pmc', 'crossref'],
          fallback: ['openalex', 'europe_pmc', 'crossref'],
        };
        break;
      default:
        plan = {
          primary: hasCjkQuery ? ['crossref', 'openalex', 'europe_pmc'] : ['openalex', 'crossref'],
          fallback: ['ncbi_eutils', 'europe_pmc', 'arxiv'],
        };
        break;
    }
  }
  let primaryList = [...plan.primary];
  if (!hasBohrKey && !(hasExaKey && hasParallelKey) && hasCjkQuery) {
    if (hasParallelKey) {
      const firstFree = hasOpenAlexKey ? 'openalex' : 'crossref';
      primaryList = ['parallel_paid', firstFree, ...primaryList.filter(p => p !== 'parallel_paid' && p !== firstFree)];
    } else if (hasExaKey) {
      const firstFree = hasOpenAlexKey ? 'openalex' : 'crossref';
      primaryList = ['exa_paid', firstFree, ...primaryList.filter(p => p !== 'exa_paid' && p !== firstFree)];
    }
  } else if (hasBohrKey && hasCjkQuery) {
    primaryList = ['bohr_paid', ...primaryList.filter(p => p !== 'bohr_paid')];
  }
  if (!hasAnyPaidSearch) {
    primaryList = orderWithKeylessOpenAlex(primaryList);
  }
  const primarySet = new Set(primaryList);
  let fallbackList = [...new Set(plan.fallback)].filter(p => !primarySet.has(p));
  if (hasBohrKey || hasExaKey || hasParallelKey || hasOpenAlexKey) {
    fallbackList = [...fallbackList].sort((a, b) => tierScore(b) - tierScore(a));
  } else {
    fallbackList = orderWithKeylessOpenAlex(fallbackList);
  }
  return {
    primary: primaryList,
    fallback: fallbackList,
    includeAnchors: false,
  };
}


export { ACQUISITION_CLAIM_SCOPE, DEPTH_POLICY, RELEVANCE_STOPWORDS, diagnosticToDegradation };
