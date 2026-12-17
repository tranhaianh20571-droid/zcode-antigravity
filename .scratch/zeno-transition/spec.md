# Spec: Zeno 独立品牌化、同目录便携数据、纯 `claude-mem` 记忆与 Antigravity 零表单登录

**Status:** resolved

## Problem Statement

当前社区衍生版在用户实际安装和使用中暴露出五类体验与工程冲突：

1. **Antigravity 账号接入门槛高且残留文件**：登录前强迫用户手动编造内部主键「账号标识（`profileId`）」和「显示名称」，否则报错阻塞；个人 Google OAuth 缺少一键复制授权链接能力；企业 SSO 需额外手动点击完成按钮；单账号登出后未清理该账号的隔离 profile 目录残留。
2. **双记忆体系冲突与冗余**：ZCode 原生文件型记忆（`MEMORY.md` 索引、后台提取、梦境整理、语义召回子代理、子代理文件记忆及配套提示词）与统一 `claude-mem` 记忆机制冲突，且 `claude-mem` 卸载默认保留 `claude-mem.db` 数据库文件，用户无法在卸载时彻底清空磁盘空间。
3. **与闭源 ZCode 身份及安装目录冲突**：沿用上游 `productName: "ZCode"` 与 `appId: "dev.zcode.app"`，导致安装新包时 NSIS 把旧版闭源 ZCode 当作同应用卸载覆盖，同时两个同 AUMID 的快捷方式冲突引起 Windows 任务栏退化为白纸图标，且继续使用原厂 Z Logo 存在 Apache-2.0 第 6 条商标合规风险。
4. **共享 C 盘原生数据目录**：启动时直接读写原闭源 ZCode 在 C 盘积累的 11+ GB `~/.zcode` 与 2+ GB `%APPDATA%\ZCode`，既产生数据串用隐患，又持续挤占系统盘空间。
5. **安装路径习惯不便**：用户在安装向导选择 D 盘等根目录或父目录时，希望自动补齐 `\Zeno` 子目录并直接将全新数据落在安装目录内部，无需额外的复杂向导步骤。

## Solution

将本衍生版演进为完全独立、干净、最小交互的社区产品 **Zeno**，同时严守「**不破坏官方登录与核心功能**」红线：

1. **Antigravity 零前置表单一键登录**：取消向导与账号标识必填项，提供单一「使用 Google 账号登录」主入口，后台自动生成唯一隔离标识并以登录后的 Google 邮箱展示；提供「打开浏览器」与「复制授权链接」并排操作；企业 SSO 自动等待本地回环回调；非个人认证与可选备注收纳进折叠区；登出时彻底删除单账号隔离 profile 目录。
2. **彻底移除 ZCode 原生文件记忆，单轨运行 `claude-mem`**：删除主会话与子代理的全部原生文件记忆代码、工具特判及不兼容提示词，仅在开启 `claude-mem` 时注入契合渐进披露工具链的精简提示词并确保 Antigravity 工具名完全一致；`claude-mem` 卸载支持显式选择「彻底卸载并删除全部记忆数据文件」。
3. **全新 Zeno 品牌与透明底全套图标**：将源图标去除外圈纯白背景转为 RGBA 透明底，按平台生成多分辨率 `.ico`/`.icns`/打包 PNG，并为应用内左上角标题栏、启动页、欢迎页、Web/移动端派生轻量压缩 PNG及 `Zeno` 文字标；Windows 窗口图标改用多分辨率 `.ico`；所有面向用户的可见文案、窗口标题、右键菜单、AI 系统提示词和 README 统一改为 `Zeno`，同时**保留智谱 BigModel / Z.ai 官方 OAuth 回调协议（`zcode://oauth/callback`、各自的客户端 ID、官方域名）、第三方供应商 Z.ai 图标、以及 `@zcode/*` 内部包名与 `ZCODE_*` 环境变量不动**。
4. **单步安装向导自动补全 `\Zeno` + 默认同目录便携独立数据**：不增加独立的数据盘引导页；安装向导选定任意目录后若末尾不是 `\Zeno` 则自动补全为 `<选定路径>\Zeno`；应用启动极早期默认在 `<安装目录>\data` 下自动创建并隔离全部业务数据与 Electron 浏览器缓存（仅当装在 `C:\Program Files\Zeno` 等只读目录时自动回退到 `~/.zeno` 与 `%APPDATA%\Zeno`），全程零读取、零迁移原闭源 `~/.zcode`；升级覆盖依靠白名单 manifest 精确更新程序文件，完整保留 `data\` 目录。

## User Stories

1. As a user adding an Antigravity account, I want to click a single "Sign in with Google" button without filling in an account identifier or display name, so that signing in feels immediate and natural.
2. As a user adding a second or third Antigravity account, I want to use the exact same one-click sign-in button without going through a multi-step wizard, so that multi-account management stays lightweight.
3. As a user whose system browser does not open automatically or who prefers another browser profile, I want both an "Open browser" button and a "Copy sign-in link" button during OAuth, so that I can finish authorization reliably in any browser.
4. As a user using personal Google OAuth, I want to paste only the required callback code or full callback URL and press Enter to finish sign-in, so that I provide only protocol-necessary input.
5. As a user using Enterprise SSO, Gemini API Key, or Agent Platform, I want those options tucked into a collapsible "Other sign-in methods" area with optional display name, so that they do not clutter the default flow while remaining accessible.
6. As a user signing in with Enterprise SSO, I want sign-in to complete automatically once the local loopback callback arrives, so that I do not have to click an extra "Finish sign-in" button.
7. As a user signing out of an Antigravity account, I want its isolated profile directory (tokens, logs, settings, cache) completely removed without affecting other accounts or the shared runtime binary, so that signed-out accounts leave no disk waste.
8. As a user relying on `claude-mem`, I want all legacy ZCode file-based memory code (`MEMORY.md`, extraction, dream, recall, subagent persistent file memory) and incompatible memory prompts completely removed, so that the model never receives conflicting instructions or creates legacy memory files.
9. As a user with `claude-mem` disabled, I want zero memory prompts injected and zero memory directories created, so that turning off memory is clean and deterministic.
10. As a user with `claude-mem` enabled on either native models or Antigravity ACP, I want both engines to receive the same concise progressive-disclosure prompt with matching tool names, so that cross-engine memory works seamlessly.
11. As a user uninstalling `claude-mem`, I want an explicit option to also delete all stored memory data files (including `claude-mem.db` and WAL/SHM sidecars), so that I can reclaim all disk space when desired.
12. As a Windows user installing Zeno, I want the installer directory picker to automatically append `\Zeno` when I pick a drive root or parent folder like `D:\` or `D:\Apps` (without duplicating `\Zeno\Zeno`), so that files are neatly contained in a dedicated folder.
13. As a user installing Zeno on a non-system drive, I want all Zeno data (settings, credentials, SQLite session database, logs, Antigravity runtime/accounts, `claude-mem`, and Electron browser cache) to be created automatically inside `<installDir>\data` without an extra data-directory wizard page, so that installation stays simple and C drive stays clean.
14. As a user who installs Zeno into a read-only system directory like `C:\Program Files\Zeno`, I want Zeno to automatically fall back to an independent user-profile directory (`~/.zeno` and `%APPDATA%\Zeno`), so that the app still runs cleanly without touching legacy `~/.zcode`.
15. As a user upgrading Zeno in place, I want the installer to replace only manifest-tracked application files while preserving `<installDir>\data`, so that updates never wipe my data or get blocked by legacy checks.
16. As a user who also has official closed-source ZCode installed, I want Zeno to use an independent application identity (`Zeno` / `dev.zeno.app`) and never migrate or read legacy `~/.zcode`, so that both apps coexist peacefully and my taskbar icon never breaks into a blank page.
17. As a user using Zeno across desktop, taskbar, titlebar, startup screen, welcome screen, and web/mobile surfaces, I want the transparent obsidian-glint Zeno icon and "Zeno" brand copy everywhere with crisp rendering and zero UI performance penalty, so that the product has a cohesive, trademark-clean identity.
18. As a user who signs into official BigModel or Z.ai Coding Plan via OAuth, I want official OAuth login and Z.ai provider branding to continue working identically after rebranding, so that rebranding never breaks external authentication.
19. As a developer using Git and SSH inside Zeno, I want Zeno's portable data directory isolation to keep the operating system's real `HOME`/`USERPROFILE` intact for child developer tools, so that `.gitconfig` and `.ssh` keep working normally.

## Implementation Decisions

### 1. Boundary: What Changes vs. What Must Stay Intact (Functional Preservation Red Line)
- **Must stay intact to preserve functionality**:
  - Official BigModel & Z.ai OAuth client registration and callback contract (`zcode://oauth/callback`, provider-specific OAuth client IDs, `zcode.z.ai` OAuth token endpoints, and desktop protocol registration for `zcode`).
  - Third-party Z.ai provider icon assets used specifically to represent the Z.ai model provider.
  - Internal monorepo npm workspace scope (`@zcode/*`), internal environment variable names (`ZCODE_*`), internal local loopback MCP server identifier (`zcode-host`), and permissive schema parsing for legacy persisted settings keys (e.g., old `memoryEnabled` ignored at runtime without parse failure).
- **Must change to Zeno**:
  - Desktop product identity: `productName` (`Zeno` / `Zeno Preview` / `Zeno Dev`), `appId` & Windows AUMID (`dev.zeno.app` / `dev.zeno.app.preview` / `dev.zeno.app.development`), executable & installer names (`Zeno.exe`, `Zeno-<version>-win-<arch>.exe`), and install manifest name (`.zeno-install-manifest`).
  - All Zeno-owned application icons and in-app brand logos (sourced from user-provided `zeno-v3-obsidian-glint.png`, processed to transparent RGBA background, with multi-size `.ico`/`.icns`/PNG for OS shells and lightweight `128x128` compressed PNG for UI surfaces; wordmark updated to `Zeno`).
  - User-facing copy across all 10 UI locales (preserving official external URLs), window titles, About dialog, OS context menus, README documentation (preserving Apache-2.0 attribution in `NOTICE.md`), AI system prompt identity declarations (native CLI + Antigravity host append), and Antigravity ACP `clientInfo.name` (`"zeno"`).

### 2. Antigravity Zero-Form OAuth & Profile Cleanup
- Service & RPC contracts make `profileId` optional on personal login, business login, and API key account save; when omitted, the service generates a unique internal `ag-<12-hex>` profile ID.
- Host RPC service remains the single owner of active login handles (`activeLogins` Map); `AntigravityAuthService` owns isolated profile directories and encrypted credentials; `PersonalProviderConfigRepository` owns registered account providers.
- Renderer UI removes `profileId` input completely, defaults to a single-click personal Google sign-in button, provides side-by-side "Open sign-in page" and "Copy sign-in link" actions (with read-only URL fallback when clipboard access fails), auto-awaits completion for `oauth-business` via effect with cancellation guard, and collapses non-personal methods plus optional display name.
- `logoutAccount` stops tracked processes, deletes credentials and token files, and removes the entire isolated profile directory with brief Windows file-lock retry while leaving the shared `agy` binary untouched.

### 3. Single-Track `claude-mem` Memory (Complete Removal of Native File Memory)
- Remove all native file-based memory modules, background extraction/dream/recall schedulers, subagent `persistent-memory` (`MEMORY.md`) modules, native `MEMORY.md` context injection/rewind/permission special-cases, legacy host file-memory readers, and legacy viewer component.
- Remove `native-files` prompt generation and `MEMORY_NOTES_PROMPT`; retain only `CLAUDE_MEM_MEMORY_PROMPT` gated strictly on `claude-mem` enablement.
- Verify and align Antigravity `zcode-host` MCP memory tool naming against `CLAUDE_MEM_MEMORY_PROMPT` so both native and Antigravity sessions invoke the 5 progressive-disclosure tools without mismatch.
- Extend `ClaudeMemService.uninstall` and RPC/UI contract with `{ deleteData?: boolean }`; when `deleteData: true`, stop the worker and remove the `claude-mem` data directory including `claude-mem.db` and SQLite `-wal`/`-shm` sidecars.

### 4. NSIS Single-Page Directory Auto-Suffix & `<installDir>\data` Portable Storage
- Keep the NSIS assisted installer at a single directory-selection step (no separate data-directory wizard page). Ensure picking any path not ending in `\Zeno` (case-insensitive) resolves to `<selected>\Zeno` without duplicating `\Zeno\Zeno`.
- Remove legacy installer blocking against Zeno's own `<installDir>\data` directory while preserving manifest-based allowlist cleanup so in-place upgrades replace only packaged files and keep `data\` intact.
- Early Main-process bootstrap (before any settings, logging, or credential read) resolves the active data root in strict precedence:
  1. Explicit environment overrides (preserving E2E and custom launch isolation).
  2. Packaged portable default: `<installDir>\data` if directory creation and write/unlink probe succeed → `dataBaseDir = <installDir>\data` (housing all Zeno business/CLI/Antigravity/`claude-mem` data) and Electron `userData = <installDir>\data\electron`, `sessionData = <installDir>\data\electron\session`.
  3. Read-only install fallback (e.g., `C:\Program Files\Zeno`): independent user directory (`<realHome>\.zeno` and `<appData>\Zeno`), never `~/.zcode` or `%APPDATA%\ZCode`.
  4. Development runtime default: `<realHome>\.zeno-dev` and `<appData>\Zeno Dev` unless explicitly overridden.
- Propagate resolved data-root env vars uniformly to Host, Scheduler, Extension Host, embedded CLI, Antigravity, and `claude-mem`; patch CLI storage path helpers that previously hardcoded `homedir()` so all CLI databases, logs, debug/rollout files, and workflows respect the injected data root while leaving OS `HOME`/`USERPROFILE` untouched for Git/SSH.
- Windows `BrowserWindow` uses the multi-resolution `.ico` resource rather than a 1024×1024 PNG.

### 5. Handling Current Worktree State (Important Continuity Note)
- The current worktree contains **unrelated local user changes** (from `/setup-matt-pocock-skills`: `AGENTS.md`, `GLOSSARY.md` rename, `docs/agents/*`, `packages/ui/AGENTS.md`, `docs/plugin-marketplace-ui-ux.md`) that **must be preserved**.
- The current worktree also contains **in-progress changes from earlier in this session**:
  - **Already implemented & unit-tested**: Antigravity zero-form OAuth + profile cleanup on logout (`Ticket 02` verifies, refines if needed, and closes this slice cleanly).
  - **Half-completed (currently red until finished)**: Deletion of native file memory modules and initial context prompt edits (`Ticket 01` picks up from this exact state, finishes all remaining caller cleanups + `claude-mem` full uninstall, and restores a green typecheck/lint/test baseline before downstream tickets run).

## Testing Decisions

Per repository policy (`AGENTS.md`), App business unit tests are retired; verification targets CLI/adapter tests, engineering/packaging smoke tests, static gates, and architecture checks at high-level seams:

1. **Antigravity Auth & Account Service Seam** (prior art: existing Antigravity runtime/auth adapter test suite):
   - Test personal login without caller-supplied `profileId` (auto-generation), business login completion, and `logoutAccount` verifying full removal of the isolated profile directory while sibling accounts and shared runtime stay intact.
2. **Unified `claude-mem` Runtime & Prompt Seam** (prior art: existing `claude-mem-unified-memory` and `antigravity-claude-mem-direct` bootstrap/core test suites):
   - Test that disabled `claude-mem` emits zero `# Memory` / `memory_notes` / `MEMORY.md` prompts and performs no legacy file-memory I/O; enabled `claude-mem` injects `CLAUDE_MEM_MEMORY_PROMPT`, startup timeline, and all 5 tools consistently on both native and Antigravity engines; `uninstall({ deleteData: false })` preserves `claude-mem.db` while `uninstall({ deleteData: true })` removes the database and sidecars completely.
3. **Portable Data Root & CLI Path Isolation Seam** (prior art: existing desktop identity, data-base-dir bootstrap, and CLI path tests):
   - Test desktop early-bootstrap resolver across writable `<installDir>\data`, read-only fallback (`~/.zeno` + `%APPDATA%\Zeno`), dev default (`~/.zeno-dev`), and explicit env override — asserting `~/.zcode` is never resolved in any default path; verify CLI session-store/logging/rollout path helpers honor injected data root without mutating `HOME`/`USERPROFILE`.
4. **NSIS Packaging & Product Identity Seam** (prior art: existing `test:installer-nsh-smoke` and desktop product identity/packaging scripts):
   - Verify resolved `productName` (`Zeno`), `appId` (`dev.zeno.app`), artifact filename (`Zeno-<version>-win-x64.exe`), manifest name (`.zeno-install-manifest`), NSIS `\Zeno` auto-suffix behavior, and allowlisting of `<installDir>\data`.
5. **Icon Asset Integrity & Full Static Gates**:
   - Verify generated PNG assets have valid RGBA transparency (ColorType 6, zero opaque white corners), `.ico` contains multi-resolution frames, UI asset stays lightweight, and full repository `pnpm typecheck`, `pnpm lint` (including React Hooks rules review), and `pnpm architecture:check --changed` pass cleanly.

## Out of Scope

- Migrating any data from legacy closed-source `~/.zcode` or `%APPDATA%\ZCode`.
- Adding a separate data-directory wizard page to the NSIS installer.
- Renaming internal `@zcode/*` npm workspace packages, `ZCODE_*` environment variable names, or internal directory names like `apps/zcode-cli`.
- Altering official BigModel / Z.ai OAuth `zcode://oauth/callback` protocol or replacing the third-party Z.ai provider icon.
- Code signing certificates or publishing a GitHub Release binary.

## Further Notes

- Existing draft spec documents written earlier under `docs/specs/` (`antigravity-zero-form-oauth.md`, `claude-mem-only-memory.md`, `zeno-identity-and-portable-storage.md`) align with this consolidated tracker spec; keep them synchronized if any contract changes during implementation.
- Source icon file provided by user: `zeno-v3-obsidian-glint.png` (`1024x1024`, RGB ColorType 2, opaque white outer background that must be cleanly keyed to alpha during Ticket 03).
