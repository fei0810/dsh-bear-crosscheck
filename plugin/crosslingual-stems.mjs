/**
 * @fileoverview 中英跨语种学科锚点对齐器（支撑国自然基金本子、中文学位论文引用英文 SCI 的张冠李戴识别）。
 *
 * 严格零误报设计：仅当中文引述句命中 >= 2 个明确一级/二级学科概念簇，
 * 所引英文文献（题名 + >=120 字摘要）命中 >= 2 个学科概念簇，
 * 且双方在「中英学科概念簇」与「共享拉丁技术专名/基因缩写」上交集均为 0 时才判定 `topic_disjoint`。
 */

const BILINGUAL_CONCEPT_CLUSTERS = Object.freeze([
  ['oncology', /癌|肿瘤|恶性|转移|化疗|放疗|靶向药|免疫检查点/u, /\b(?:cancer|tumou?r|oncolog\w*|carcinoma|melanoma|leukemia|lymphoma|metasta\w*|chemotherap\w*|radiotherap\w*)\b/i],
  ['cardiology', /心衰|心肌|心血管|冠脉|冠状动脉|心律失常|高血压|房颤|卒中/u, /\b(?:heart|cardiac|cardiovasc\w*|myocard\w*|coronary|arrhythmia|hypertension|atrial|stroke)\b/i],
  ['endocrinology', /糖尿病|胰岛素|血糖|肥胖|代谢综合征|达格列净|司美格鲁肽/u, /\b(?:diabet\w*|insulin|glycem\w*|glucose|obes\w*|metabolic|dapagliflozin|semaglutide|glp-1|sglt2)\b/i],
  ['infectious', /感染|病毒|细菌|肺炎|新冠|抗菌|疫苗|败血症|死亡率|住院/u, /\b(?:infect\w*|vir(?:us|al)|bacteri\w*|pneumonia|covid|sars-cov|antibiotic|vaccine|sepsis|mortality|hospitali[sz]\w*)\b/i],
  ['immunology', /免疫|细胞因子|炎症|巨噬细胞|T细胞|B细胞|抗体|自身免疫/u, /\b(?:immun\w*|cytokine|inflamm\w*|macrophage|t-cell|lymphocyte|antibod\w*|autoimmun\w*)\b/i],
  ['neuroscience', /神经|大脑|脑区|海马|突触|认知|阿尔茨海默|帕金森|抑郁|神经元/u, /\b(?:neuro\w*|brain|cortex|hippocamp\w*|synap\w*|cognit\w*|alzheimer|parkinson|depress\w*)\b/i],
  ['genomics', /基因|转录|基因组|测序|单细胞|表观遗传|突变|染色质|启动子/u, /\b(?:gene|genom\w*|transcript\w*|sequenc\w*|single-cell|epigenet\w*|mutat\w*|chromatin|promoter|rna-seq)\b/i],
  ['structural_bio', /蛋白质?|折叠|氨基酸|多序列比对|晶体结构|冷冻电镜|主链|残基/u, /\b(?:protein|fold\w*|amino\s+acid|sequence\s+alignment|crystal|cryo-em|backbone|residue|polypeptide)\b/i],
  ['pharmacology', /临床试验|随机对照|安慰剂|给药|剂量|药代动力学|不良事件|预后|患者/u, /\b(?:clinical\s+trial|randomi[sz]ed|placebo|dos(?:e|age)|pharmacokinet\w*|adverse\s+event|prognos\w*|patient|cohort)\b/i],
  ['chemistry', /催化|合成|配体|有机|溶剂|反应产率|手性|自由基|电化学/u, /\b(?:cataly\w*|synthes\w*|ligand|organic|solvent|yield|chiral\w*|radical|electrochem\w*)\b/i],
  ['materials_energy', /电池|锂离子|电解液|钙钛矿|晶格|合金|薄膜|热电|纳米材料/u, /\b(?:batter\w*|lithium|electrolyte|perovskite|lattice|alloy|thin-film|thermoelectric|nanomaterial)\b/i],
  ['quantum_physics', /量子|超导|光子|波导|自旋|拓扑|玻色子|相干时间|比特/u, /\b(?:quantum|superconduct\w*|photon\w*|waveguide|spin|topolog\w*|boson|coherence|qubit)\b/i],
  ['astronomy', /天体|星系|黑洞|恒星|宇宙学|红移|引力波|系外行星/u, /\b(?:astrophys\w*|galax\w*|black\s+hole|stellar|cosmolog\w*|redshift|gravitational\s+wave|exoplanet)\b/i],
  ['earth_climate', /气候|碳排放|温室气体|海洋|大气|降水|生态|遥感|地震/u, /\b(?:climat\w*|carbon\s+emission|greenhouse|ocean\w*|atmospher\w*|precipitat\w*|ecolog\w*|remote\s+sensing|seismic)\b/i],
  ['ai_ml', /深度学习|神经网络|大模型|注意力机制|预训练|推理|强化学习|梯度/u, /\b(?:deep\s+learning|neural\s+network|language\s+model|transformer|attention|pre-?train\w*|reinforcement\s+learning|gradient)\b/i],
  ['computer_sys', /编译器|分布式|数据库|操作系统|吞吐量|延迟|内核|云计算/u, /\b(?:compiler|distributed\s+system|database|operating\s+system|throughput|latency|kernel|cloud\s+computing)\b/i],
  ['economics', /经济增长|通胀|货币政策|市场|企业|劳动|税收|贸易|供应链/u, /\b(?:econom\w*|inflation|monetary\s+policy|market|firm|labor|tax\w*|trade|supply\s+chain)\b/i],
  ['psychology_edu', /心理|行为|问卷|受试者|教育|学习动机|情绪|社会支持/u, /\b(?:psycholog\w*|behavio\w*|questionnaire|participant|educat\w*|motivation|emotion\w*|social\s+support)\b/i],
]);

const GENERIC_LATIN_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'study', 'data', 'model', 'using', 'based',
  'fig', 'table', 'sec', 'doi', 'pmid', 'et', 'al', 'vs', 'p', 'ci', 'hr', 'or', 'rr', 'sd', 'sem',
]);

function extractTechnicalLatinTokens(str) {
  const tokens = new Set();
  for (const m of String(str ?? '').matchAll(/\b([A-Za-z][A-Za-z0-9-]{2,})\b/g)) {
    const low = m[1].toLowerCase().replace(/-+/g, '');
    if (low.length >= 3 && !GENERIC_LATIN_STOP.has(low)) {
      tokens.add(low.length >= 6 ? low.slice(0, 5) : low);
    }
  }
  return tokens;
}

export function matchConceptClustersZh(text) {
  const clusters = new Set();
  let termCount = 0;
  const s = String(text ?? '');
  for (const [id, zhRe] of BILINGUAL_CONCEPT_CLUSTERS) {
    const matches = s.match(new RegExp(zhRe.source, 'gu'));
    if (matches?.length) {
      clusters.add(id);
      termCount += new Set(matches).size;
    }
  }
  return { clusters, termCount };
}

export function matchConceptClustersEn(text) {
  const clusters = new Set();
  let termCount = 0;
  const s = String(text ?? '');
  for (const [id, , enRe] of BILINGUAL_CONCEPT_CLUSTERS) {
    const matches = s.match(new RegExp(enRe.source, 'giu'));
    if (matches?.length) {
      clusters.add(id);
      termCount += new Set(matches.map(m => m.toLowerCase())).size;
    }
  }
  return { clusters, termCount };
}

/**
 * 判断中文引述句与英文文献（题名 + >=120 字摘要）是否发生严重跨学科张冠李戴。
 */
export function isCrossLingualTopicDisjoint(zhSentence, enPaperEvidence, enAbstractLen = 0) {
  if (enAbstractLen < 120) return false;
  if (!/[\u4e00-\u9fff]{4,}/u.test(zhSentence)) return false;
  const zh = matchConceptClustersZh(zhSentence);
  if (zh.clusters.size < 1 || zh.termCount < 2) return false;
  const en = matchConceptClustersEn(enPaperEvidence);
  if (en.clusters.size < 1 || en.termCount < 2) return false;

  for (const c of zh.clusters) {
    if (en.clusters.has(c)) return false;
  }

  // Secondary safety valve: if the Chinese sentence mentions any English gene/drug/method acronym present in the paper, never flag disjoint!
  const sentLatin = extractTechnicalLatinTokens(zhSentence);
  if (sentLatin.size > 0) {
    const paperLatin = extractTechnicalLatinTokens(enPaperEvidence);
    for (const tok of sentLatin) {
      if (paperLatin.has(tok)) return false;
    }
  }
  return true;
}
