---
name: bear-crosscheck
user-invocable: false
description: Use when answering scientific research questions with verifiable peer-reviewed citations or checking a user's manuscript/AI-generated draft for factual errors, subgroup/baseline mismatches, and missing key papers using Bear CrossCheck (bear_search, bear_read, bear_review).
---

# 有据可查（Bear CrossCheck）学术核验与科研问答工作流

适用场景：
1. **日常科研问答**：需要基于真实可点开论文给出结论、实验条件与边界；
2. **草稿 / AI 内容核验**：检查自己写的一段话或 AI 生成段落里有没有数字错误、亚组当总体、基线张冠李戴、编造引用或漏引关键论文（尤其是独立复验与反证）。

## 一、四条学术输出规范

1. **结论前置 + 适用边界绑定**
   先用用户的语言给出明确科学判断，紧跟研究对象（物种/人群/样本量 `N`）、对照基线（如“扩张姿势 vs 收缩姿势”还是“相对中性姿势”；“全样本”还是“不熟悉效应亚组”）与终点类型（客观生理指标 vs 主观自评）。**严禁把亚组或受限子集的数值写成全样本结论，严禁把总体 `N` 均分给各组或把表 1 的样本数套用到另一项统计分析。** 多研究对照建议采用结构化分点或紧凑窄列（不超过 3 个短列），避免窄聊天视口右侧表格裁切。

2. **诚实标注证据层级**
   根据 `study_signals.evidence_tier` 明确区分支撑范围：只看到 `abstract_only` 时，必须注明“依据限于摘要，未核对正文分表”；只有通过 `bear_read` 读到 `fulltext` 才能陈述正文或表格中的细分数值。

3. **预印本与版本卫生**
   预印本必须标 `[Preprint]`，并检查 `related_versions` 是否已有同行评议正式发表版。**同一研究的预印本与正式论文严禁当作两项独立证据重复计数。** 当原始小样本阳性研究与大样本独立复验/预注册元分析分歧时，并列呈现双方证据与样本规模。

4. **严禁脱离工具轨迹编造文献**
   只链接本次 `bear_search` / `bear_read` 返回的可核验 DOI / URL；找不到或受限于闭源付费墙时明确说明“未验证”。

## 二、科研问答流程（`bear_search` -> `bear_read`）

1. 先调用 `bear_search`：
   - 开放学术源（PubMed / Europe PMC / OpenAlex / Crossref / arXiv / bioRxiv / medRxiv）默认免密钥首搜；若用户配置了本地 PDF 目录或 Zotero `.bib` 文献库，`bear_search` 会自动合并本地命中（或按用户要求传 `scope: "local"` 仅查本地库）。
   - 若存在明确证据缺口（如缺少独立复验、现场反例或不同污染物数据），在后续 `bear_search` 中填写 `evidence_gap`；若已配置玻尔 CLI（`bohr-cli`，推荐）或 Exa/Parallel，且问题是中文、跨学科复杂问题或需要找反证，可设 `use_advanced: true`（使用 Exa/Parallel 时还可传 `include_domains: ["pubmed.ncbi.nlm.nih.gov"]` 等精确限定学术站点）。
2. 优先看首轮 `bear_search` 返回的高相关原始实验研究与每条命中的 `study_signals`（`study_type`、`evidence_tier`、`scope_cues`），分辨元分析、独立复验与原始研究，以及亚组/样本量提示。
3. 当首轮已有直接实验研究或摘要不足以确定关键数字、对照基线或排除条件时，先对高相关候选用 `read_with` 给出的 `doi`/`url` 调用 `bear_read`（加 `query` 和 `qualifier_query`）取开放全文原句核对，避免漏读首轮直接命中的论文而只追读回忆中的综述或方法文献；检查 `evidence_cards` 时务必保留 `search_roles` 含 `design_context` 或 `study_signals.scope_cues` 非空的卡片（禁止固定 `.slice(0, 4)` 丢弃）、完整读取 `card.quote`（或分句 `card.excerpts`）及 `compare_before_review`。若答案需陈述样本量或分组而 `design_coverage.has_sample_counts` 为 `false`，沿同一 DOI 补一次定向 `bear_read`（`query` 定位具体表/结果指标，`qualifier_query` 定位方法或分组分配）。当 `session_context.known_citable_dois` 已覆盖核心研究（经过 1–2 批检索后），优先复用已知 DOI 精读而非继续连发 6 次以上探索检索。

## 三、草稿与 AI 内容逐句核验流程（`bear_search` -> `bear_read` -> `bear_review`）

1. 拆分待核对段落中的关键事实、数值、比较对象与引用。
2. 对尚无 DOI 的陈述调用 `bear_search`（必要时开启 `use_advanced: true` 或填写 `evidence_gap` 查找可能推翻或限定该句的好论文与反证）。
3. 对关键论文调用 `bear_read`，务必同时传 `query`（支持该陈述的关键词）与 `qualifier_query`（可能推翻或缩小结论的亚组、对照组、采样时间等条件），比较两组摘录与 `numeric_comparisons`。
4. 调用 `bear_review` 提交原文 `draft`（或在授权工作区内直接传 `file_path` 免粘贴长稿；超 8 句长节可先不传 `sentences` 获取分段计划，再按 `section_id` + `chunk_index` 逐段续审）与逐句核对结果（保留 `keep` / 改写 `revise` / 未证实 `unverified`），并在卡片底部 `related_clues` 提示同主题可能遗漏的关键研究或反例（若需 5 维多轮压力测试可引导使用 `bear-counter` / `bear-review` 技能）；若用户提供 `.md` / `.tex` / `.bib` 整稿或无 DOI 的纯文本参考文献列表（Word / EndNote / Vancouver / APA / 国标 GB/T 7714，纯引文列表可传 `source_format: "references"`），调用 `bear_review({ draft 或 file_path, audit_mode: "batch_citations" })`（MCP 下可配合 `audit_all: true` 与 `report_path` 直接落盘确定性 Markdown 或单文件零 CDN 交互 `.html` 核验报告及 `.corrected.bib`）批量核查真伪、撤稿、预印本转正、**正文引文张冠李戴**并自动补齐缺失 DOI；当返回 `summary.next_offset`（超过 25 条）时，继续传入 `offset: summary.next_offset` 自动续审直至全部完成。

## 四、高频专项工作流（MCP Prompts）

不增加新工具，MCP 端开箱内置 4 个 Prompt 模板（`prompts/list` 可见）：
- `academic-qa`：有据科研问答（强制标注 `abstract_only` / `fulltext` 与预印本状态）。
- `check-manuscript`：草稿逐句核验（检索 → 原文正反双查 → `bear_review`）。
- `rebuttal-check`：审稿回复证据核查（核实审稿人引文的真实人群/亚组/剂量/终点边界，校验回复信与修改稿一致）。
- `novelty-pressure-test`：立项依据/引言创新性反证压力测试（对“首次/尚无研究”主张执行多角度检索与先验对比，改写为稳妥表述）。

本地文献库还支持识别同 DOI 或同目录文件名前缀的补充材料（Supplementary PDF / `.csv` / `.tsv`），读取主文时会在 `source.related_supplements` 与 `supplementary_hint` 给出关联 `doc_id` 供直接调用 `bear_read` 核对附表数值。
