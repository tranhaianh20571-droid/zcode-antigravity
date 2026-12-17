# 06: End-to-end integration verification and architecture gate

**What to build:** Verify the integrated Zeno branch end-to-end across static analysis, architecture governance, React Hooks lint rules, CLI/Antigravity/`claude-mem` test suites, desktop installer smoke checks, icon asset integrity, official OAuth preservation, and zero legacy `~/.zcode` access, fixing any cross-ticket regressions discovered during integration.

**Blocked by:** 02: Finalize Antigravity zero-form OAuth sign-in and logout profile cleanup, 03: Generate transparent Zeno icon set and replace all in-app brand logos, 04: Implement Zeno product identity, NSIS \Zeno auto-suffix, and default <installDir>\data portable storage, 05: Rebrand user-visible UI copy, titles, AI prompts, and docs to Zeno

**Status:** resolved

- [x] `pnpm typecheck` passes cleanly across the workspace
- [x] `pnpm lint` (root and `apps/zcode-cli`) passes with zero new React Hooks (`exhaustive-deps`, `rules-of-hooks`) or lint errors
- [x] `pnpm architecture:check --changed` reports zero new violations
- [x] All Antigravity & `claude-mem` CLI/adapter/bootstrap regression suites pass (`antigravity-runtime-auth`, `antigravity-acp-v4-turn`, `antigravity-host-env-guardrails`, `antigravity-zcode-host-mcp`, `antigravity-claude-mem-direct`, `claude-mem-unified-memory`, etc.)
- [x] Desktop installer smoke check (`test:installer-nsh-smoke`) and portable data-root / identity checks pass
- [x] Synced `docs/specs/` match final delivered behavior and no unintended modifications touched unrelated user setup files or official BigModel/Z.ai OAuth endpoints

## Windows 本地复核

使用 Node 24.14.0 与 pnpm 10.33.2。新增用例复现了默认会话库路径和用户级 AGENTS.md 仍指向系统主目录的问题。修复后验证了新旧目录并存、空目录、设置指针与业务根分离的场景。

| 检查 | 结果 |
| --- | --- |
| 根目录、CLI adapters、bootstrap 类型检查 | 通过 |
| 根目录与 CLI lint | 0 错误，分别为 524 和 92 条警告 |
| Hooks 专项扫描 | 17 个 TSX 文件与 HEAD 对比，7 条原有诊断，未新增 |
| 架构检查 | 0 违规 |
| CLI core、adapters、bootstrap 与桌面工程定向回归 | 分别通过 87、74、80、19 项，另有 4 项因平台条件跳过 |
| NSIS smoke 与 preserve-files | 通过。三个升级夹具逐字节验证便携会话库和 Electron Cookies |

本轮没有用真实账号完成浏览器授权，没有执行整包安装或对用户的真实数据做迁移和删除。保留官方回调协议时，两款应用并存的回调接收方仍取决于系统协议关联。Windows 权限用例验证了文件写入及权限请求参数，未实测 ACL。
