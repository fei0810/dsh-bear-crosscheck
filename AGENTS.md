# Bear CrossCheck (`dsh-bear-crosscheck`)

独立开源仓库，单包同时分发 DeepSeek Harness 桌面插件、标准 MCP Server（`bin/bear-crosscheck-mcp.mjs`）与 `skills/bear-crosscheck/SKILL.md`。

## 验证命令

```bash
npm test
node bin/bear-crosscheck-mcp.mjs --version
npm pack --dry-run
```

`npm test` 执行 `scripts/check-package.mjs` 与全部离线回环测试（`tests/*.mjs`，不联网、不消耗真实额度）。`scripts/replay-workflow-development.mjs` 默认输出到 `dist/workflow-replay`（已 gitignore）。

## 隐性约束

1. **依赖纯净度**：`package.json` 的 `dependencies` 仅允许包含 `pdfjs-dist`；`@deepseek-ai/*` 必须保持为 optional `peerDependencies` 与 `devDependencies`，且仅允许在 `plugin/index.mjs` 导入。
2. **行数与安全门禁**：除豁免文件外，代码文件须 `<= 800` 行（按 `split('\n').length` 计）；`scripts/check-package.mjs` 会扫描 `tests/` 之外的全部源码与文档，严禁写入秘钥、Token、凭据或个人邮箱。
3. **版本同步**：发版升级版本号须同时更新 `package.json`、`package-lock.json`、`mcp/server.mjs`（`MCP_VERSION`）、`tests/test-mcp-server.mjs`、`src/search/bohr-search.mjs`（`user-agent`）与 `README.md`。
4. **发布边界**：`files` 白名单仅打包运行时与文档，不含 `tests/`、`scripts/`、`node_modules/` 或 `.tgz`。
