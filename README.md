# 有据可查 · Bear CrossCheck (`v3.14.0`)

面向科研写作与日常文献查证的开源插件。支持作为标准 MCP Server 接入 Claude Code、Codex、Cursor 等客户端，也可作为原生插件安装在 DeepSeek Harness 桌面端。

日常用 AI 查文献、审初稿时，最怕两件事：一是看似通顺却编造 DOI，或把特定亚组的数据当成普遍结论；二是只看摘要就替你下判断。有据可查把检索、读开放原文、核对稿句拆成三步可查证的动作：回答科研问题时交代清楚研究对象、样本量、对照条件，以及结论来自论文全文还是仅见于摘要；核对稿件时逐句对齐原文摘录，拿不准的地方直接标为「待核实」。

## 主要功能

- **`bear_search`（文献检索与学术站点精确定向）**：检索 PubMed、Europe PMC、OpenAlex、Crossref、arXiv（含 bioRxiv / medRxiv）与 ClinicalTrials.gov 等核心公开学术库（支持配置后同时检索本地 PDF 文件夹与 Zotero `.bib` 导出库；无 `.bib` 裸 PDF 文件夹首次同步自动嗅探首 2 页 DOI、论文标题与摘要词；中文检索在开放英文库零命中时按轮自动桥接玻尔检索）；支持自定义接入 **Exa**（默认启用官方学术 `category: "publication"` 与 `include_domains` / `site:pubmed.ncbi.nlm.nih.gov` 站点限定）与 **Parallel**（`source_policy.include_domains`）高质量检索，核验 DOI / PMID，关联预印本与正式发表版，并标记研究类型与证据层级。
- **`bear_read`（原文定位、闭源 PDF 本地回捞、全路径表格保真与可选 Firecrawl 全文抓取）**：按需读取 PubMed Central / NCBI JATS XML（含 `<floats-group>` 临床大表）、Europe PMC、arXiv、开放获取 PDF 及受控本地授权目录内 PDF 的具体段落与结构化表格（传入 `doi` 或 `https://doi.org/...` 时若本地文件夹存有同 DOI 闭源 PDF 自动优先命中本地全文；可选配置 `BEAR_FIRECRAWL_API_KEY` 后，在零成本 OA 全文不可用时自动调用 Firecrawl `/v2/scrape` 提取网页论文干净正文 Markdown 并拦截付费墙残片），同次自动补抽被引用的 `Table N` 与样本分组卡，核查关键数值与限定条件。
- **`bear_review`（逐句核对、源文件绝对行号锚点、多文件 LaTeX / `.bbl` 联审、零 CDN 交互 HTML 报告与跨语种张冠李戴识别）**：对论文初稿或 AI 生成段落做逐句核查（容忍宿主模型折行/空白/引号微差免重试打回，严禁同篇未绑定段落数字串台静默放行，`file_path` 逐句核稿输出源文件 `source_sha256`、全文件绝对字符偏移与 1-based `line_start`/`line_end` 及文件级 `unified_diff`，超 8 句长段落支持 `section_id` + `chunk_index` 分块读取与缺段保护汇总，证据卡异步落盘防进程重启丢失），内置 G1~G6 两段式确定性门禁并输出结构化 `hard_gate` / `gate_id` 元数据；MCP 与 DSH 载荷解耦（MCP 默认 `28 KiB` + 时间预算保护与进度通知，支持受控工作区 `file_path`、多文件 LaTeX 工程 `\input` / `\include` / `\subfile` 受控展开、自动关联 `\bibliography` / `\addbibresource` 外部 `.bib` 或同名 `.bbl` 并原位无损保留 `@inproceedings` 与自定义字段、`report_path` 防覆盖原稿及子章节写出确定性 Markdown 报告、单文件零 CDN 带 SHA-256 CSP 交互 `.html` 报告及 `.corrected.bib`）；支持 `audit_mode="batch_citations"` 批量核查 `.md`/`.tex`/`.bib`/`.bbl` 及 **Word / EndNote / Vancouver / APA / 国标 GB/T 7714 无 DOI 纯文本参考文献列表**，透明区分确切问题与待核实项、披露引述句核查覆盖率，支持 `\cite`、`[n]`、Pandoc `[@key]`、`(Author, Year)` 及**中文正文（基金申请书/中文论文）引英文论文跨语种张冠李戴**与高危撤稿防裁剪保护。
- **G1–G6 确定性核验门禁**：对未溯源数字、亚组条件丢失、极性翻转、相关性夸大为因果、未绑定标识符与同指标竞争数值进行确定性校验，继承用户在宿主中的模型配置。
- **`skills/bear-crosscheck/SKILL.md`（科研问答与核验规范）**：可直接放入 `.agents/skills/` 的配套工作流说明，约束引用边界与输出规范。

## 实机效果演示（DeepSeek Harness 桌面端）

1. **科研问题查证与数值边界**：直接核对原始全文，区分全文与摘要级证据并列出实验条件对照。

   ![科研问答实机效果](assets/demo-qa.jpg)

2. **初稿逐句核对与右侧原文对照**：自动标出与原文不符之处并给出可一键采纳的改写建议，点击证据按钮即可在右侧栏高亮定位原论文段落。

   ![初稿逐句核对与原文对照](assets/demo-review.jpg)

3. **批量 BibTeX 引用核验**：一键解析条目，识别真实文献、待补全条目与编造 DOI 并支持导出修正版 BibTeX。

   ![批量 BibTeX 引用核验](assets/demo-batch-audit.jpg)

## 检索源说明

- **核心公开学术库默认免密钥可用**：开箱即可检索 PubMed、Europe PMC、OpenAlex、Crossref、arXiv（含 bioRxiv / medRxiv）与 ClinicalTrials.gov 等核心学术数据源，无需预先配置密钥。
- **推荐接入玻尔 CLI（`bohr-cli`）**：填入玻尔 AccessKey（`BEAR_BOHRIUM_ACCESS_KEY`）即可启用玻尔 CLI 论文检索（默认 `mode: "auto"`，日常提问走轻量档位、深度检索或存在证据缺口自动升均衡档，优先抵扣平台免费额度与光子），对中文科研提问、跨学科检索与反例排查效果更好。
- **自定义高质量检索源与全文抓取**：支持直接配置 **Exa**（`BEAR_EXA_API_KEYS`，自动启用 `category: "publication"` 学术索引并支持 `include_domains` 指定 `pubmed.ncbi.nlm.nih.gov` / `arxiv.org` / `nature.com` 等站点）与 **Parallel**（`BEAR_PARALLEL_API_KEYS`），无需额外预算开关；支持可选配置 **Firecrawl**（`BEAR_FIRECRAWL_API_KEY`）供 `bear_read` 抓取网页论文全文 Markdown，以及 OpenAlex、NCBI PubMed、Semantic Scholar 免费提速密钥。

### 本地 PDF / Zotero `.bib` 文献库与安全边界（`attachment_roots`）

如需在不联网或补充自有文献时检索本地论文 PDF，可配置本地文献库；默认采用目录白名单隔离，未授权路径与越界符号链接一律拦截，也不会回传本机绝对路径到模型提示词中：

- **DeepSeek Harness 桌面端**：在 **插件 → 有据可查 · 论文查证与科研问答 → 检索与密钥设置** 中配置：
  - `local_library.dirs`：主动扫描的本地 PDF 文件夹路径列表（支持逗号/换行分隔，按文件大小与 mtime 增量建立本地索引）。
  - `local_library.zotero_bib`：Zotero 导出的 `.bib` 文件路径，用于解析条目标题、DOI 与 `file` 附件路径。
  - `local_library.zotero_api` / `local_library.zotero_port`：可选启用 Zotero 7+ Local HTTP API 直连（默认关闭，固定回环 `127.0.0.1:23119`，免手动导出 `.bib` 并缓存离线题录；读取 PDF 仍须显式配置 `attachment_roots` 或 `dirs`）。
  - `local_library.attachment_roots`：额外授权读取的本地附件根目录（如 `~/Zotero/storage`）；仅放行位于这些授权根目录之内且被 `.bib` 或 Zotero API 引用的附件，不会对这些目录做全盘递归扫描。
  - `local_library.max_files` / `local_library.enabled`：单次索引 PDF 上限（默认 `200`，范围 `1–2000`）与总开关。
- **MCP 环境变量（Claude Code / Codex / Cursor）**：支持通过 `BEAR_LOCAL_LIBRARY_DIRS`、`BEAR_ZOTERO_BIB`、`BEAR_ZOTERO_API=1`、`BEAR_ZOTERO_PORT`、`BEAR_LOCAL_ATTACHMENT_ROOTS`、`BEAR_LOCAL_LIBRARY_MAX_FILES` 与 `BEAR_LOCAL_LIBRARY_ENABLED=0/1` 配置，详见 [CONFIG.md](plugin/CONFIG.md)。

## 安装与使用（普通用户直接通过 npm 安装，无需下载源码）

### 方式一：安装到 DeepSeek Harness 桌面端（推荐）

适用版本：DeepSeek Harness 桌面端 `0.2.3-alpha.2` 至 `0.4.x`。

在终端直接通过 npm 安装、升级或卸载：

```sh
# 从 npm 安装插件
dsh plugin --profile desktop add dsh-bear-crosscheck

# 升级到最新版本
dsh plugin --profile desktop update dsh-bear-crosscheck

# 卸载插件
dsh plugin --profile desktop remove dsh-bear-crosscheck
```

也可以在 DeepSeek Harness 桌面端的 **插件** 页面中直接输入包名 `dsh-bear-crosscheck` 安装；如果安装或升级时桌面端正处于打开状态，重启桌面端一次即可生效。

安装后的日常使用步骤：

1. **选择模式或直接提问**：新建对话时，在输入框上方的模式菜单（如 `PTC 模式 ⌄`）切换到 **「有据可查 · 论文查证」** 专属模式；在普通或 PTC 默认对话中也会自动挂载 `bear_search`、`bear_read`、`bear_review` 生效，直接提科研问题或贴入待核对段落即可。
2. **免密钥即用 / 可选填入进阶密钥**：默认即可检索核心公开学术库；推荐进入 **插件 → 有据可查 · 论文查证与科研问答 → 检索与密钥设置** 填入玻尔 AccessKey（`BEAR_BOHRIUM_ACCESS_KEY`），或按需填入 Exa / Parallel / Firecrawl 密钥并点击保存，无需重启即可生效。
3. **查看文献与对照原文**：回答科研问题时，回复下方可展开查看本轮检索到的候选文献；发送待核对段落时，会自动生成逐句核对卡与右侧「原文对照」面板，支持一键采纳建议改写并复制。

### 方式二：接入 Claude Code / Codex / Cursor（通过 npm `npx` 作为 MCP Server）

前置条件：本机已安装 Node.js `>= 20.12`（推荐 Node 22/24 LTS），无需克隆仓库；安装后可执行 `npx -y dsh-bear-crosscheck --doctor` 一键自检环境与目录权限，或 `--stats` 查看本地脱敏调用统计。

- **Claude Code**：

```sh
claude mcp add bear-crosscheck -- npx -y dsh-bear-crosscheck
```

- **Codex**：

```sh
codex mcp add bear-crosscheck -- npx -y dsh-bear-crosscheck
```

- **通用 MCP JSON 配置**（可直接贴入 Claude Code / Cursor / 其他 MCP 客户端配置文件；如果不配密钥，删掉 `env` 字段即可直接使用公开学术库）：

```json
{
  "mcpServers": {
    "bear-crosscheck": {
      "command": "npx",
      "args": ["-y", "dsh-bear-crosscheck"],
      "env": {
        "BEAR_BOHRIUM_ACCESS_KEY": "<YOUR_BOHRIUM_ACCESS_KEY>"
      }
    }
  }
}
```

### 开发者本地安装（可选）

仅在本地调试源码或离线分发 `.tgz` 包时使用：

```sh
# 离线安装本地打包产物到 DeepSeek Harness 桌面端
dsh plugin --profile desktop add "$PWD/dsh-bear-crosscheck-3.14.0.tgz"

# 在源码目录输出 MCP 配置示例
node bin/bear-crosscheck-mcp.mjs --print-config
```

如需搭配配套工作流规范，可将 `skills/bear-crosscheck/SKILL.md` 复制或软链到 `.agents/skills/bear-crosscheck/SKILL.md`。

## 开发者与交流

- **开发者**：@熊言熊语
- **联系微信**：`kaopu_bear`（使用反馈、问题交流或科研场景建议欢迎添加，备注「有据可查」即可）

## 版权与开源许可

Copyright © 2026 @熊言熊语

本项目源码基于 [Apache License 2.0](LICENSE) 开源分发。检索所涉及的各学术数据库与外部服务适用其各自服务条款。
