# 05: Rebrand user-visible UI copy, titles, AI prompts, and docs to Zeno

**What to build:** Perform the controlled user-visible brand rename from `ZCode` / `Z-Code` to `Zeno` across all 10 UI locale files, desktop/web HTML titles, About dialog, OS context menus, native CLI & Antigravity host system prompts, Antigravity ACP `clientInfo.name`, and project READMEs — strictly excluding official BigModel/Z.ai OAuth endpoints/URLs, internal `@zcode/*` package names, internal `ZCODE_*` env vars, and required Apache-2.0 upstream attribution in `NOTICE.md`.

**Blocked by:** 02: Finalize Antigravity zero-form OAuth sign-in and logout profile cleanup, 04: Implement Zeno product identity, NSIS \Zeno auto-suffix, and default <installDir>\data portable storage

**Status:** resolved

- [x] All 10 UI locale files replace user-facing `ZCode` / `Z-Code` product copy with `Zeno` while preserving official external URLs, third-party service names, and interpolation placeholders
- [x] Desktop About dialog, HTML document `<title>` tags (desktop & web), and Windows/macOS/Linux open-folder context menu labels display `Zeno`
- [x] Native CLI system prompt sections (`cli-prefix`, `desktop`, `env-info`) and Antigravity host system-prompt append identify the environment as `Zeno`
- [x] Antigravity ACP `clientInfo.name` honestly reports `"zeno"` across runtime discovery and process manager, with corresponding tests updated
- [x] `README.md` and `README.en.md` reflect the `Zeno` brand, new zero-form Antigravity onboarding, pure `claude-mem` memory, and portable `data\` storage, while `NOTICE.md` retains accurate Apache-2.0 upstream attribution to `zai-org/ZCode`
- [x] Official BigModel/Z.ai OAuth configs, `@zcode/*` workspace imports, and `ZCODE_*` env vars remain untouched
- [x] `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check --changed`, and affected CLI/adapter prompt tests pass
