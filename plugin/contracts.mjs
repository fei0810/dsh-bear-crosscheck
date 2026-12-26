/**
 * @fileoverview Bear CrossCheck 三工具契约（bear_search / bear_read / bear_review）。
 *
 * 硬约束：DSH 注册期校验 schema 结构，显式 object 节点必须声明 additionalProperties，
 * array 必须声明 items；同时也是标准 MCP inputSchema 的单一真源。
 */

const desc = text => (text ? { description: text } : {});

const obj = (properties, { required = [], additionalProperties = false, description } = {}) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties,
  ...desc(description),
});

const arr = (items, description) => ({ type: 'array', items, ...desc(description) });
const str = (description, extra = {}) => ({ type: 'string', ...desc(description), ...extra });
const int = (description, extra = {}) => ({ type: 'integer', ...desc(description), ...extra });
const bool = (description, extra = {}) => ({ type: 'boolean', ...desc(description), ...extra });
const num = (description, extra = {}) => ({ type: 'number', ...desc(description), ...extra });
const nullable = spec => ({ oneOf: [spec, { type: 'null' }] });
const oneOfEnum = (values, description) => ({ type: 'string', enum: [...values], ...desc(description) });

const WORKFLOW_PLAN_SCHEMA = obj({}, {
  additionalProperties: true,
  description: '宿主模型无关的风险感知工作流影子计划',
});
const WORKFLOW_GATES_SCHEMA = obj({}, {
  additionalProperties: true,
  description: '确定性质量门禁结果。影子模式只报告，不改变工具执行',
});
const WORKFLOW_EXPERIMENT_SCHEMA = obj({}, {
  additionalProperties: true,
  description: '受控一次性定向补读实验的执行元数据',
});

export const SEARCH_MODES = Object.freeze([
  'auto', 'biomed', 'materials_chem', 'cs_physics', 'econ_policy',
  'clinical_trial', 'chemical', 'patents_standards', 'web_discovery', 'methodology',
]);
export const SEARCH_DEPTHS = Object.freeze(['quick', 'standard', 'deep']);
export const SEARCH_SCOPES = Object.freeze(['local', 'external', 'hybrid']);
export const RETRIEVAL_ASSESSMENT_STATUSES = Object.freeze(['sufficient', 'partial', 'insufficient', 'failed', 'rejected', 'cancelled']);
export const READ_STATUSES = Object.freeze([
  'ready', 'partial', 'abstract_only', 'metadata_only', 'needs_selection', 'not_found',
  'not_indexed', 'quote_not_found', 'source_stale', 'parse_failed', 'unsupported',
  'page_unavailable', 'offset_out_of_range', 'invalid_request', 'unavailable', 'cancelled',
]);

const DEGRADATION_SCHEMA = obj({
  capability: str('缺失或受限的能力'),
  reason_code: str('机器可读原因码'),
  impact: str('具体影响'),
  retryable: bool('是否可重试'),
}, { required: ['capability', 'reason_code', 'impact', 'retryable'] });

const EVIDENCE_SET_SCHEMA = obj({
  id: str('证据集合标识'),
  sha256: str('证据集合内容哈希'),
  count: int('条目数'),
}, { required: ['id', 'sha256', 'count'] });

const SOURCE_RESULT_SCHEMA = obj({
  provider: str('检索源名称'),
  status: str('状态或失败类别'),
  query: nullable(str('实际使用的检索式')),
  hit_count: int('返回命中数'),
  relevant_count: int('相关命中数'),
  successful: bool('传输是否成功'),
  fallback: bool('是否按缺口或进阶策略补查'),
  http_status: nullable(int('HTTP 状态码')),
  retry_after_ms: nullable(int('建议等待毫秒数')),
  reason_code: nullable(str('原因码')),
  error_code: nullable(str('脱敏错误码')),
  task_id: nullable(str('异步检索任务 ID')),
}, { required: ['provider', 'status', 'query', 'hit_count', 'relevant_count', 'successful'] });

const RETRIEVAL_ASSESSMENT_SCHEMA = obj({
  status: oneOfEnum(RETRIEVAL_ASSESSMENT_STATUSES, '充分性状态'),
  query_plan: obj({}, { additionalProperties: true, description: '查询计划' }),
  source_results: arr(SOURCE_RESULT_SCHEMA, '逐源结果'),
  counts: obj({}, { additionalProperties: true, description: '检索计数' }),
  sufficiency: obj({
    sufficient: bool('是否充分'),
    thresholds: obj({}, { additionalProperties: true }),
    missing: arr(str('缺失门槛')),
    reasons: arr(str('原因')),
    facet_coverage: arr(obj({}, { additionalProperties: true })),
    excluded_hits: arr(obj({}, { additionalProperties: true })),
  }, { required: ['sufficient', 'thresholds', 'missing', 'reasons', 'facet_coverage', 'excluded_hits'] }),
  degradations: arr(DEGRADATION_SCHEMA, '降级列表'),
}, { required: ['status', 'query_plan', 'source_results', 'counts', 'sufficiency', 'degradations'] });

export const bear_search = {
  name: 'bear_search',
  description:
    'Search peer-reviewed literature, clinical trials, preprints, and configured local PDF/Zotero libraries with verified DOIs/PMIDs and structured study signals. '
    + 'Uses local library + open scholarly indexes (PubMed, Europe PMC, OpenAlex, Crossref, arXiv, bioRxiv/medRxiv); when Bohrium CLI (bohr-cli) (recommended) or Exa/Parallel credentials are configured, falls back on missing evidence or runs directly when use_advanced=true or evidence_gap is set. '
    + 'Set scope=local for offline local PDF/Zotero search only. Set exact_title=true when looking up a specific paper title. Use read_with with bear_read to inspect full text when abstracts lack a decisive subgroup or number.',
  parameters: obj({
    query: str('检索式，1 到 1200 字符'),
    mode: oneOfEnum(SEARCH_MODES, '学科路由；省略时自动判定'),
    depth: oneOfEnum(SEARCH_DEPTHS, 'quick 快速确认；standard 默认；deep 扩展变体并按缺口补源'),
    scope: oneOfEnum(SEARCH_SCOPES, 'external 外部学术源；hybrid 本地库 + 外部优先（配置本地库后默认）；local 仅查本地 PDF / Zotero 文献库'),
    limit: int('返回条数，1 到 25，默认 10', { default: 10 }),
    use_advanced: bool('可选。已配置玻尔 AccessKey（推荐，启用玻尔 CLI）或 Exa/Parallel 密钥时，设为 true 可直接调用进阶智能论文检索（适合中文/跨学科复杂问题、找反证或草稿查漏）。默认 false 走开放源优先。'),
    evidence_gap: str('可选。上一轮开放检索后仍缺哪类决定性证据（如独立复验、阴性对照或现场数据）；填写后可触发进阶检索补查。'),
    preprint_server: oneOfEnum(['bioRxiv', 'medRxiv'], '仅查该预印本平台收录的记录'),
    exact_title: bool('已知完整题名时启用，query 只填题名；探索性问题请省略'),
    enrich_oa: bool('是否为命中补取开放获取全文链接'),
    published_from: str('发表时间下界，YYYY-MM-DD'),
    published_to: str('发表时间上界，YYYY-MM-DD'),
  }, { required: ['query'], description: 'bear_search 参数' }),
  output: {
    schema: obj({
      ok: bool('传输是否成功'),
      status: oneOfEnum(['completed', 'empty', 'failed', 'rejected', 'cancelled'], '传输状态'),
      transport_status: oneOfEnum(['completed', 'empty', 'failed', 'rejected', 'cancelled'], '传输终态'),
      query: str('实际检索式'),
      effective_mode: str('实际生效学科路由'),
      total_hits: int('返回命中总数'),
      citable_hits: int('可引用命中数'),
      results: arr(obj({}, { additionalProperties: true }), '规范化命中列表'),
      paid_repeat_skipped: arr(str('渠道'), '跳过重复计费的渠道'),
      title_candidates: arr(obj({}, { additionalProperties: true }), '近似题名候选'),
      reused_dois: arr(str('DOI'), '会话内复用的 DOI'),
      local_hits: arr(obj({}, { additionalProperties: true }), '本地 PDF / Zotero 文献库命中列表'),
      scope: oneOfEnum(SEARCH_SCOPES, '实际检索范围'),
      providers_queried: arr(str('检索源名'), '已查询的检索源'),
      evidence_set: EVIDENCE_SET_SCHEMA,
      diagnostics: arr(SOURCE_RESULT_SCHEMA, '逐源诊断'),
      retrieval_assessment: RETRIEVAL_ASSESSMENT_SCHEMA,
      degradations: arr(DEGRADATION_SCHEMA, '降级明细'),
      workflow_plan: WORKFLOW_PLAN_SCHEMA,
      workflow_gates: WORKFLOW_GATES_SCHEMA,
      workflow_experiment: WORKFLOW_EXPERIMENT_SCHEMA,
      session_context: obj({}, { additionalProperties: true, description: '会话已积累文献与本轮进阶检索配额状态' }),
    }, {
      required: ['ok', 'status', 'transport_status', 'query', 'total_hits', 'citable_hits', 'results', 'providers_queried', 'evidence_set', 'diagnostics', 'retrieval_assessment', 'degradations'],
    }),
  },
};

export const bear_read = {
  name: 'bear_read',
  description:
    'Read bounded passages from an open-access paper (PubMed Central, Europe PMC, arXiv, or open DOI/PDF) or a configured local PDF / Zotero library file and return locatable evidence cards. '
    + 'Pass doc_id, path, doi, or url together with query to locate key findings, and add qualifier_query to surface competing subgroups, controls, or conditions before citing or revising a draft.',
  parameters: obj({
    doc_id: str('可选本地文献 ID（由 bear_search local_hits 返回，与 path/doi/url 互斥）'),
    path: str('可选本地 PDF 绝对路径或相对根目录路径（须位于已配置文献目录内）'),
    query: str('与 doi 或 url 同传时在指定论文内检索关键原句（请使用论文语言）'),
    qualifier_query: str('核对拟引用句或数字时，另填可能改变结论的亚组、对照基线或限定条件'),
    doi: str('论文 DOI；已有对应链接时可只传 url'),
    url: str('开放获取论文 URL（arXiv、PMC 或 DOI 链接）'),
    pages: arr(int('物理 PDF 页码，1 起，最多 4 页'), '可选页码范围'),
    quote: str('在文档内定位的原文摘录；与 offset 互斥'),
    offset: int('canonical full_text 的 UTF-16 起始偏移'),
    max_chars: int('返回正文上限，默认 6000，最大 12000', { default: 6000 }),
    context_chars: int('摘录两侧上下文上限，默认 200，最大 600', { default: 200 }),
    experimental_targeted_reread: bool('受控实验参数。设为 true 时对高风险同一来源读取自动执行至多一次定向补读，默认 false。'),
  }, { description: 'bear_read 参数' }),
  output: {
    schema: obj({
      ok: bool('请求是否被正确处理'),
      status: oneOfEnum(READ_STATUSES, '阅读状态'),
      source: nullable(obj({}, { additionalProperties: true })),
      passages: arr(obj({}, { additionalProperties: true })),
      anchors: arr(obj({}, { additionalProperties: true })),
      candidates: arr(obj({}, { additionalProperties: true })),
      next: nullable(obj({}, { additionalProperties: true })),
      cache: obj({}, { additionalProperties: true }),
      degradations: arr(DEGRADATION_SCHEMA),
      numeric_comparisons: arr(obj({}, { additionalProperties: true })),
      wording_check: obj({}, { additionalProperties: true }),
      design_coverage: obj({}, { additionalProperties: true, description: '当前返回摘录的样本量/分组覆盖诊断与定向补读提示' }),
      evidence_cards: arr(obj({}, { additionalProperties: true })),
      workflow_plan: WORKFLOW_PLAN_SCHEMA,
      workflow_gates: WORKFLOW_GATES_SCHEMA,
      workflow_experiment: WORKFLOW_EXPERIMENT_SCHEMA,
    }, { required: ['ok', 'status', 'source', 'passages', 'anchors', 'candidates', 'next', 'cache', 'degradations', 'evidence_cards'] }),
  },
};

export const bear_review = {
  name: 'bear_review',
  description:
    'Verify a user-supplied draft, AI-generated paragraph, workspace file (.md/.tex/.bib/.txt via file_path), or bibliography against excerpts read via bear_read or canonical scholarly indexes. '
    + 'Use sentence mode (default) for per-sentence factual verification (pass section_id/chunk_index/chunk_total for >8-sentence sections), and audit_mode="batch_citations" for full draft or BibTeX DOI/author/year/preprint/claim-misattribution checks. '
    + 'Pass report_path inside the authorized workspace to write a deterministic Markdown audit report (and sibling .corrected.bib when applicable). '
    + 'Only use when checking specific manuscript wording or citations; do not submit your own research-QA reply for review.',
  parameters: obj({
    draft: str('Original draft paragraph, Markdown/LaTeX section, plain-text reference list, or BibTeX entries to check (optional when file_path is supplied).'),
    file_path: str('Optional authorized workspace file path (.md/.markdown/.tex/.bib/.txt) to read directly without pasting large manuscripts into context.'),
    bib_path: str('Optional authorized workspace .bib file path to pair with a .tex or .md manuscript when bibliography directives are external or non-standard.'),
    report_path: str('Optional authorized workspace output .md path to write the deterministic Markdown audit report (and sibling .corrected.bib for batch_citations). Never writes disk unless set, and refuses to overwrite file_path.'),
    output_format: oneOfEnum(['json', 'markdown'], 'Optional MCP output preference: json (default) or markdown (appends a pre-formatted deterministic Markdown report block).'),
    audit_mode: oneOfEnum(['sentence', 'batch_citations'], 'sentence（默认，逐句核对）或 batch_citations（整篇 .md/.tex/.bib 或纯文本参考文献批量验引、补齐 DOI 与文内张冠李戴核查）'),
    audit_all: bool('batch_citations 模式下设为 true 可自动连续续审最多 4 批（100 条）并在 report_path / Markdown 报告中汇总输出完整结果。', { default: false }),
    source_format: oneOfEnum(['auto', 'markdown', 'latex', 'bibtex', 'references'], 'batch_citations 下的输入格式，默认 auto 自动识别；纯文本无 DOI 参考文献列表（Word/EndNote/Vancouver/APA/国标 GB/T 7714）可显式设为 references'),
    offset: int('batch_citations 分批续审起始偏移（0 起，默认 0）。当上一批返回 summary.next_offset 时传入该值即可续审剩余参考文献。', { default: 0 }),
    section_id: str('Optional short identifier linking multiple sentence-mode chunks belonging to the same long section (<= 48 chars, e.g. "introduction").'),
    chunk_index: int('Optional 1-based chunk index (1–50) for long-section sentence reviews; with file_path, extracts that chunk automatically.'),
    chunk_total: int('Optional total chunk count (1–50) matching section_id.'),
    done: bool('Set true when this card completes the user request.'),
    related_clues: arr(obj({
      doi_or_url: str('Verified DOI or URL from bear_search hits in this session.'),
      kind: oneOfEnum(['seminal', 'counter', 'replication'], '基石文献、反方线索或独立复验'),
      note: str('One-line explanation of why this uncited paper matters for the draft.'),
    }, { required: ['doi_or_url', 'kind', 'note'] }), 'Optional up to 3 uncited missed papers or counter-evidence clues from this session.'),
    sentences: arr(obj({
      original: str('Original sentence from draft (omit only when draft is a single sentence).'),
      text: str('Verified or revised sentence preserving required groups, baselines, and units. Leave empty if unverified.'),
      excerpts: arr(str('Exact excerpt key (e.g. <id>.1) or region_key returned by bear_read.'), 'Supporting source passages'),
      uncertainty: str('Required if a material condition is unresolved; leave text empty.'),
    }, { required: ['text', 'excerpts'] }), 'Ordered sentence checks matching draft (required in sentence mode unless inspecting file_path chunks).'),
  }),
  output: { schema: obj({}, { additionalProperties: true }) },
};

export const TOOL_CONTRACTS = Object.freeze({
  bear_search,
  bear_read,
  bear_review,
});
