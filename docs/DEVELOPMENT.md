# 开发、测试与发布指南

## 本地检查与测试

在 `bear-crosscheck/` 目录下执行（全部自动化测试使用 `127.0.0.1` 回环桩，不联网也不消耗真实额度）：

```bash
node scripts/check-package.mjs
node --test --test-concurrency=1 tests/*.mjs
```

## 验证 MCP 启动

```bash
node bin/bear-crosscheck-mcp.mjs --help
node bin/bear-crosscheck-mcp.mjs --print-config
```

## 风险感知工作流 Router

`docs/ROUTER_SHADOW.md` 记录当前 `crosscheck.router.shadow.v1` 影子模式。该模式继承 DSH 宿主模型配置，只报告任务风险、工作流建议和确定性门禁，不在插件内覆盖模型选择。运行时会在状态目录追加脱敏的 `workflow-shadow.jsonl`，用于对比计划与实际结果。

## 打包与发布前校验

```bash
npm pack --dry-run
```

`package.json` 的 `files` 白名单仅打包 `bin`、`mcp`、`plugin`、`src`、`skills`、`locale`、`docs`、`README.md`、`LICENSE`，运行时唯一第三方依赖为 `pdfjs-dist`；`@deepseek-ai/*` 全部声明在 `peerDependencies` 且在 `peerDependenciesMeta` 标为 `optional: true`，因此外部 Claude Code / Cursor / Codex 用户通过 `npx` 运行 MCP 时不会尝试下载私有宿主包。
