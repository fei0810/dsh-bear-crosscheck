# 开发、测试与发布指南

## 本地检查与测试

在 `bear-crosscheck/` 目录下执行（全部自动化测试使用 `127.0.0.1` 回环桩，不联网也不消耗真实额度）：

```bash
npm test
npm run bench
```

## 验证 MCP 启动与自检

```bash
node bin/bear-crosscheck-mcp.mjs --version
node bin/bear-crosscheck-mcp.mjs --doctor
node bin/bear-crosscheck-mcp.mjs --help
node bin/bear-crosscheck-mcp.mjs --print-config
```

## 打包与发布前校验

```bash
npm pack --dry-run
```

`package.json` 的 `files` 白名单仅打包 `bin`、`mcp`、`plugin`、`src`、`skills`、`locale`、`docs`、`README.md`、`LICENSE`，运行时唯一第三方依赖为 `pdfjs-dist`；`@deepseek-ai/*` 全部声明在 `peerDependencies` 且在 `peerDependenciesMeta` 标为 `optional: true`，因此外部 Claude Code / Cursor / Codex 用户通过 `npx` 运行 MCP 时不会尝试下载私有宿主包。
