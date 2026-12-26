# 有据可查（Bear CrossCheck）配置参考

## 1. DSH 插件配置项（`plugin/config.mjs`）

在 DeepSeek Harness 桌面端中，打开 **插件 → 有据可查 · 论文查证与科研问答** 即可通过「检索与密钥设置」表单热修改以下 `retrieval.*` 项与 `BEAR_BOHRIUM_ACCESS_KEY` 等密钥（写入 `~/.dsh/.credentials.yaml` 与当前 profile patch，下一次检索立即生效；macOS 桌面应用不会读取 `~/.zshrc`，也可在 `~/.dsh/.env` 中配置）：

| 路径 | 默认值 | 说明 |
| --- | --- | --- |
| `retrieval.tier` | `'keyless'` | `'keyless'` 免密钥开放源；`'standard'` 免费密钥；`'paid'` 开启进阶检索 |
| `retrieval.depth` | `'standard'` | `'quick'` / `'standard'` / `'deep'` |
| `retrieval.credentials.bohrium` | `null`（回落 `BEAR_BOHRIUM_ACCESS_KEY`） | **推荐**：玻尔 AccessKey 凭据引用名 |
| `retrieval.credentials.exa` | `null`（回落 `BEAR_EXA_API_KEYS`） | 可选 Exa 密钥引用名 |
| `retrieval.credentials.parallel` | `null`（回落 `BEAR_PARALLEL_API_KEYS`） | 可选 Parallel 密钥引用名 |
| `retrieval.paid.budget_cny` | `0` | 仅约束 `exa_paid` 与 `parallel_paid` 的单次会话消费上限（元） |
| `retrieval.bohr.mode` | `'auto'` | `'auto'`（日常走 `low`，`depth: deep` 或存在 `evidence_gap` 自动升 `mid`） / `'ultra_low'` / `'low'` / `'mid'` / `'high'` |
| `retrieval.bohr.preference` | `'auto'` | `'auto'`（跟随提问语言自动选择） / `'English'` / `'Chinese'` / `'default'` |
| `retrieval.bohr.payment_source` | `'auto'` | `'auto'`（优先抵扣免费额度与光子） / `'photon'` / `'balance'` |
| `retrieval.bohr.policy` | `'gap_or_deep'` | `'gap_or_deep'` 公开库优先、结果不足或指定 `use_advanced` 时补充；`'primary'` 每次检索直接启用。**同一用户轮次最多 1 次自动玻尔 CLI 调用，首发 `primary` 与 `gap_or_deep` 自动回退跨批次共享该额度；显式传 `use_advanced=true` 或 `evidence_gap` 例外（仍受 `max_searches_per_run` 约束）。** |
| `retrieval.bohr.transport` | `'http'` | `'http'` 直连 `https://open.bohrium.com`（默认）；`'cli'` 调用本机 `bohr` 命令行 |
| `retrieval.local_library.enabled` | `true` | 配置目录或 `.bib` 后自动挂载本地 PDF / Zotero 文献库 |
| `retrieval.local_library.dirs` | `[]` | 本地 PDF 文件夹路径列表（逗号/换行分隔或数组），按大小与 mtime 增量索引 |
| `retrieval.local_library.attachment_roots` | `[]` | 额外授权读取的本地附件目录（如 `~/Zotero/storage`；不自动全盘扫描，仅放行被 `.bib` 引用的文件） |
| `retrieval.local_library.zotero_bib` | `null` | Zotero 导出的 `.bib` 文件路径（解析元数据、DOI 与受控目录内的 PDF 附件） |
| `retrieval.local_library.max_files` | `200` | 单次扫描本地 PDF 数量上限（1–2000） |
| `storage.state_dir` | `null` | 默认 `~/.bear-crosscheck/state` |
| `storage.workspace_roots` | `[]` | 授权 `bear_review` 通过 `file_path` 直读稿件与 `report_path` 写出确定性 Markdown 报告 / `.corrected.bib` 的目录列表 |
| `workflow.targeted_reread_experiment` | `false` | 高风险 `bear_read` 的受控一次性定向补读开关。正式使用前应先看配对回放结果 |

`bear_read` 还接受实验专用布尔参数 `experimental_targeted_reread`。它只在当前任务被 Router 判为高风险时生效，最多增加一次定向读取。默认关闭，不能替代宿主模型的用户配置。

## 2. MCP 环境变量（`bin/bear-crosscheck-mcp.mjs`）

- 设置 `BEAR_BOHRIUM_ACCESS_KEY`（或 `BOHR_ACCESS_KEY`）时，`fromEnvConfig()` 会自动启用 `tier = 'paid'` 与 `bohr_paid`，无需额外开关。
- 如同时使用 Exa / Parallel，设置 `BEAR_EXA_API_KEYS` / `BEAR_PARALLEL_API_KEYS` 并设置正数 `BEAR_PAID_BUDGET_CNY`。
- 可选免费提速密钥：`BEAR_OPENALEX_API_KEYS`、`BEAR_NCBI_API_KEY`、`BEAR_S2_API_KEYS`、`BEAR_CONTACT_EMAIL`。
- 可选本地文献库：`BEAR_LOCAL_LIBRARY_DIRS`（目录分隔列表）、`BEAR_LOCAL_ATTACHMENT_ROOTS`（外部附件授权目录，如 Zotero storage）、`BEAR_ZOTERO_BIB`（`.bib` 路径）、`BEAR_LOCAL_LIBRARY_MAX_FILES`（默认 `200`，范围 `1–2000`）、`BEAR_LOCAL_LIBRARY_ENABLED=0/1`。
- 可选受控工作区：`BEAR_WORKSPACE_ROOTS`（目录分隔列表；MCP 启动时若未显式设置，默认放行非根目录、非用户主目录且非系统目录的安全 `cwd`）。
