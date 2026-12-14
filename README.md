# 有据可查 · Bear CrossCheck (`v3.5.3`)

面向科研写作与日常文献查证的开源插件。支持作为标准 MCP Server 接入 Claude Code、Codex、Cursor 等客户端，也可作为原生插件安装在 DeepSeek Harness 桌面端。

日常用 AI 查文献、审初稿时，最怕两件事：一是看似通顺却编造 DOI，或把特定亚组的数据当成普遍结论；二是只看摘要就替你下判断。有据可查把检索、读开放原文、核对稿句拆成三步可查证的动作：回答科研问题时交代清楚研究对象、样本量、对照条件，以及结论来自论文全文还是仅见于摘要；核对稿件时逐句对齐原文摘录，拿不准的地方直接标为「待核实」。

## 主要功能

- **`bear_search`（文献检索）**：检索 PubMed、Europe PMC、OpenAlex、Crossref、arXiv 与 bioRxiv / medRxiv 等学术数据库，核验 DOI / PMID，关联预印本与正式发表版，并标记研究类型与证据层级。
- **`bear_read`（原文定位）**：按需读取 PubMed Central、Europe PMC、arXiv 及开放获取 PDF 的具体段落与表格说明，核查关键数值、样本分组与限定条件。
- **`bear_review`（逐句核对）**：对论文初稿或 AI 生成段落做逐句核查（可保留 / 建议改写 / 待核实），在 DeepSeek Harness 桌面端生成可对照原文、可一键采纳复制的核对卡。
- **`skills/bear-crosscheck/SKILL.md`（科研问答与核验规范）**：可直接放入 `.agents/skills/` 的配套工作流说明，约束引用边界与输出规范。

## 检索源说明

- **公开学术库默认免密钥可用**：开箱即可检索 PubMed、Europe PMC、OpenAlex、Crossref、arXiv、bioRxiv / medRxiv 等 14 个公开数据源，无需预先配置密钥。
- **推荐接入玻尔 CLI（`bohr-cli`）**：填入玻尔 AccessKey（`BEAR_BOHRIUM_ACCESS_KEY`）即可启用玻尔 CLI 论文检索（优先抵扣平台免费额度与光子），对中文科研提问、跨学科检索与反例排查效果更好。
- **开放兼容其他检索源**：支持按需配置 Exa、Parallel（带单次会话消费上限保护），以及 OpenAlex、NCBI PubMed、Semantic Scholar 的免费提速密钥。

## 快速安装

### 方式一：作为 MCP Server 接入 Claude Code / Codex / Cursor

不填密钥即可直接使用公开学术库；推荐配置玻尔 AccessKey（`BEAR_BOHRIUM_ACCESS_KEY`）启用玻尔 CLI（`bohr-cli`）论文检索：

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

也可在本地执行 `node bin/bear-crosscheck-mcp.mjs --print-config` 输出配置示例，并将 `skills/bear-crosscheck/SKILL.md` 复制或软链到 `.agents/skills/bear-crosscheck/SKILL.md`。

### 方式二：安装到 DeepSeek Harness 桌面端

```sh
# 方式 A：通过 npm 在线安装（发布后可用）
dsh plugin --profile desktop add dsh-bear-crosscheck

# 方式 B：通过本地离线包安装
dsh plugin --profile desktop add "$PWD/dsh-bear-crosscheck-3.5.3.tgz"
```

安装后可在新建对话输入框上方的模式菜单（如 `PTC 模式 ⌄`）切换到 **「有据可查 · 论文查证」** 专属模式；在普通/PTC 默认对话中也会持续挂载 `bear_search` / `bear_read` / `bear_review` 工具并自动生效。可在 **插件 → 有据可查 · 论文查证与科研问答** 的「检索与密钥设置」中直接填入玻尔 AccessKey 并保存生效（无需重启）。对话回答下方可展开查看本轮检索到的候选文献；发送待核对稿句时，会自动生成逐句核对卡与右侧「原文对照」面板。

## 开发者与交流

- **开发者**：@熊言熊语
- **联系微信**：`kaopu_bear`（使用反馈、问题交流或科研场景建议欢迎添加，备注「有据可查」即可）

## 版权与开源许可

Copyright © 2026 @熊言熊语

本项目源码基于 [Apache License 2.0](LICENSE) 开源分发。检索所涉及的各学术数据库与外部服务适用其各自服务条款。
