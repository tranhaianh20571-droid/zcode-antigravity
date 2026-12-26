# Zeno

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="Zeno" width="128" height="128" />
</div>

<p align="center">
  <strong>Open-source ZCode v4.2.0 fork with safe multi-account Google Antigravity ACP integration, Intent/Worker orchestration with on-demand Worktree isolation, project-scoped Gen UI sandboxes, and managed <code>claude-mem</code> long-term memory</strong>
</p>

<p align="center">
  <a href="README.md">简体中文</a> | English
</p>

---

## Overview

**Zeno** is an open-source derivative of [zai-org/ZCode](https://github.com/zai-org/ZCode) (`v4.2.0`, Apache-2.0) that retains the full Desktop (Electron), Web, and CLI/TUI workspace while adding native **Google Antigravity ACP (`agy acp`)** execution and a unified **`claude-mem`** memory backend.

Zeno has its own product identity (`dev.zeno.app`, executables `Zeno.exe` / `Zeno.app` / `zeno`, installers `Zeno-<version>-win-<arch>.exe`) and never shares installation or data directories with upstream ZCode. Official BigModel / Z.ai OAuth sign-in remains fully compatible (the `zcode://oauth/callback` callback and official endpoints are intentionally preserved).

### Key Features

1. **Safe Antigravity ACP Integration, Zero-Form Multi-Account Auth & Quota/Runtime Management**
   - Standalone runtime discovery, SHA-512 verification, and one-click upgrade requiring `agy >= 1.5.1` (compatible with `agy.exe v1.6.3`), reporting honest `clientInfo: "zeno"` with zero client spoofing.
   - Isolated SHA-256 profile directories per account supporting Personal OAuth, Business/Workspace OAuth, Gemini API Key, and Agent Platform, with full-stage cancellable login, standalone OAuth callback URL parsing, and end-to-end proxy priority; API keys stay encrypted in Zeno's credential service.
   - Throttled quota probing (`>= 5m` cooldown, temp `HOME` isolation), plan tier badges, 5h/7d quota matrices, independent per-account logout, and explicit surfacing of `403 VALIDATION_REQUIRED` and `429 QUOTA_EXHAUSTED` with zero silent retries.
   - Built-in **Antigravity Accounts** panel in **Settings → Model Providers** (Desktop IPC wired end-to-end).

2. **Seamless Same-Session Model Switching & Cross-Model Reasoning Strip**
   - In-place `session/set_config_option` when switching models or thinking levels within the same Antigravity account.
   - Deterministic 16K-token / 64KB budgeted Handoff using Zeno SQLite as the single source of truth, resuming via `session/resume` + Delta Handoff (never `session/load`), with exact `keptMessageIds` rewind invalidation.
   - Unified cross-model reasoning strip across all 4 native protocols (Anthropic, OpenAI, Google, OpenAI-Compatible).

3. **Intent / Native Governance, Parallel Cross-Model Workers & On-Demand Worktree Isolation**
   - Strict separation of Native `general-purpose` and Intent `worker` subagents: in Intent mode the coordinator (including Antigravity via the slim eager `zcode-host` MCP) can dispatch up to 16 native execution Workers in one merged confirmation card, with per-turn dispatch/command grants, PowerShell safety classification, and approval-free read-only cross-model review Workers (`read_only: true`).
   - **On-Demand Managed Worktree Isolation & Warm Slot Pool**: defaults to zero-overhead shared-directory parallelism with no artificial concurrency cap; supports explicit `isolation: "worktree"` and an optional setting for default worktree isolation on concurrent writes. Batched isolated Workers share a consistent dirty baseline (without touching `git stash`), land only net changes serially via `WorkerWorktree` / `zcode_worker_worktree` while preserving the user's real index (zero conflict markers in the main workspace, 1 automatic rework round cap per conflict event), and recycle clean/merged slots into a Warm pool (default 2 per repo / 4 global / 7-day TTL, preserving ignored dependencies and build outputs) managed under **Settings → Worktrees**.
   - Strict isolation from host `~/.gemini/config/`, official `_meta.antigravity.systemPrompt.append` host identity injection, and guardrails blocking Antigravity's built-in Browser/CUA tools while dynamically exposing Zeno Embedded Browser (IAB), plugin-gated CUA passthrough, and bounded (`<= 8 KB`) handoff history readback.

4. **Native Interactive Views (Gen UI) & Antigravity Subagent Projection**
   - Upgraded interactive views (Plan X): per-project co-process iframe sandboxes (with shared non-project sandbox group, parked-project cap, and archive reclamation), native drawing loading states, visual & static self-checks with silent auto-repair, and three-layer path normalization.
   - Symlink-safe read-only disk trajectory watcher (256 KB/child budget) projecting native Antigravity subagents and swarms into Zeno's read-only side pane with background keepalive and live mid-turn Prompt Steering (`agy >= 1.5.0`).

5. **Automatic Sync for Skills, Commands, Plain MCPs, UI Plugins & Hooks**
   - Declarative `skills.json` + lightweight frontmatter/command shims, CLI `/command` priority expansion, and plugin `agents/*.md` tool-name translation.
   - Direct passthrough for standard MCPs plus Bearer-authenticated local Streamable HTTP bridge for legacy HTTP+SSE MCP servers.
   - Pure protocol-driven MCP Apps UI plugin auto-detection (`ui.surfaces` / `_meta.ui`, zero hardcoded names) via a single-process loopback MCP proxy supporting `updateModelContext`, `callServerTool`, and `sampling`.
   - Auto-installed Hooks Bridge: outer lifecycle events run in Zeno's native Hook Runner; tool hooks use native-first projection plus exact-matcher low-latency loopback shims honoring Workspace Hook Trust, `onError: "deny"`, and a static Hook Compatibility Badge in Settings.

6. **Fully Managed `claude-mem` Long-Term Memory (Native File Memory & Chroma Removed)**
   - Connects directly to the managed local `claude-mem` (`>= 17.5.0`) Worker HTTP API on loopback `127.0.0.1` (isolated from external network proxies), with Host → CLI `claudeMemEnabled` propagation enabling context injection, event capture, and the 5 memory tools (`memory_search` / `memory_get_observations` / `memory_timeline` / `memory_transcript_segment` / `memory_save`). Native file-based memory and Chroma are completely removed.
   - Settings, SQLite database, and managed runtimes live isolated under `<dataDir>/claude-mem/` and `<dataDir>/v2/{bun,claude-mem}/` (default Worker port `37877`), never touching external `~/.claude-mem/` or external plugin caches.
   - **Resident Lifecycle Tied to Zeno**: auto-starts the resident Worker (`idleExitSec=0`) when Zeno launches with memory enabled and stops it cleanly on Host shutdown; the built-in `embedding-host` independently retires to `standby` when idle to release embedding model memory. On Windows with Bun `< 1.4.5`, Memory Settings offers one-click **managed standalone Bun upgrade** (atomic download via Zeno proxy without touching external WinGet locks).
   - **Local Semantic Search, Auto-Updates & Storage Maintenance**: defaults to `code--zh`, built-in SQLite multilingual semantic search (`searchByMeaning`, no Chroma), and controlled minor/patch background auto-updates; provides configurable observation retention (default 90 days), per-project cap (default 1500), raw `tool_uses` retention (default 7 days), raw tool search toggle (default off), per-project purge, automatic `VACUUM` compaction, and confirmation-guarded uninstall (keep or delete DB).
   - **Always-Visible "Test" Diagnostics Button**: top-right of the Memory header card runs an end-to-end 4-step self-check (switch & config → local Worker health & version → zero-residue write/read/delete round-trip → live Observer LLM connectivity probe) and renders per-check status and latency inline. Observer pickers strictly exclude `antigravity-acp` accounts.

---

## Quick Start

### Option 1: Install the Windows Installer

Download the latest Windows x64 installer (`Zeno-<version>-win-<arch>.exe`, e.g. `Zeno-4.2.0-win-x64.exe`) from **[GitHub Releases](https://github.com/tranhaianh20571-droid/zcode-antigravity/releases)** and run it.

> First-run note: community-built installers are not code-signed; if Windows SmartScreen appears, choose **More info → Run anyway**.

#### Installation Directory & Portable Data

- Any folder chosen in the installer wizard (e.g. `D:\` or `D:\Apps`) automatically gets a `\Zeno` suffix (`D:\Zeno`, `D:\Apps\Zeno`); picking a path already ending in `\Zeno` (case-insensitive) is not suffixed twice.
- By default Zeno uses the portable data root `<installDir>\data`:
  - App business data (settings, credentials, session database, logs, Antigravity runtime/accounts, `claude-mem`) lives under `<installDir>\data\.zcode\`;
  - Electron browser and window data lives under `<installDir>\data\electron\`, with session data under `<installDir>\data\electron\session\`.
- If the install directory is read-only (e.g. `C:\Program Files\Zeno`), Zeno falls back to `<user home>\.zeno` (business data in `.zeno\.zcode`) and `%APPDATA%\Zeno`; packaged macOS builds also use the user-directory fallback.
- Development builds use isolated `~/.zeno-dev` and `%APPDATA%\Zeno Dev` directories.
- Zeno never reads or migrates legacy `~/.zcode` / `%APPDATA%\ZCode` data; override paths explicitly with `ZCODE_DATA_BASE_DIR` / `ZCODE_DESKTOP_HOME_DIR` / `ZCODE_DESKTOP_USER_DATA_DIR` when needed.
- Upgrades use `.zeno-install-manifest` to remove only recorded program files while preserving the `data\` user data directory inside the install folder.

#### Using Antigravity Accounts

1. Open **Settings → Model Providers** and scroll to the **Antigravity Accounts** section.
2. No form is required: click **"Sign in with Google"** (`使用 Google 账号登录`) to start authorization and open the system browser automatically.
   - A unique account id (`ag-<short-id>`) is generated automatically; after sign-in the account email becomes the default display name, with an optional note available under the collapsed advanced/optional-note area.
   - The authorization panel provides **"Open browser"** (`打开浏览器`) and **"Copy authorization link"** (`复制授权链接`) buttons; for personal Google OAuth simply paste the `code` or the full callback URL returned by the page (if `agy` is missing, Zeno verifies the official channel with SHA-512 and prepares the runtime).
   - Enterprise SSO (`Gemini Enterprise SSO`) waits automatically for the local loopback callback — no extra "Complete sign-in" click is needed.
   - `Gemini Enterprise SSO`, `Gemini API Key`, and `Agent Platform` live under the collapsed **"Other authentication methods"** (`其他认证方式`) section so they never clutter personal Google sign-in.
3. After sign-in the model list refreshes automatically and the account's models are selectable in the chat model picker, with free same-session switching between models and accounts.
4. Signing out stops that account's subprocesses, deletes its encrypted credentials, and removes its isolated profile directory without touching other accounts.

#### Enabling Unified `claude-mem` Memory

1. Open **Settings → Memory**.
2. Pick an already configured Zeno model in the onboarding card (Antigravity accounts are excluded) and click **Install and enable**.
3. Once ready the onboarding card disappears and both native Zeno and Antigravity conversations share the same long-term memory store; the Worker stays resident while Zeno is open and shuts down on exit, and you can click **Test** in the top-right header anytime to run the 4-step end-to-end diagnostic check.
4. On Windows with Bun `< 1.4.5`, click **One-click upgrade** directly in the Memory Settings banner to install an isolated managed Bun runtime without touching external WinGet installations.

---

### Option 2: Build from Source

Prerequisites: Git, Node.js **24.14.0+** (24 LTS recommended, see [mise.toml](mise.toml)), pnpm **10.33.2** (and CMake + Visual Studio 2022 C++ Build Tools for Windows `.exe` packaging).

```bash
git clone https://github.com/tranhaianh20571-droid/zcode-antigravity.git
cd zcode-antigravity

# Install dependencies, desktop runtime assets, and base build
pnpm bootstrap

# Start the development desktop app
pnpm dev:desktop
```

Build the Windows x64 `.exe` installer:

```bash
# PowerShell
$env:ZCODE_ENV = "production"
pnpm bundle:desktop -- --os win --arch x64
```

Installers (`Zeno-4.2.0-win-x64.exe`) are written to `packages/desktop/dist/`.

#### Checks & Tests

```bash
# Full-repo typecheck (raise Node heap on Windows)
NODE_OPTIONS="--max-old-space-size=4096" pnpm typecheck

# Lint and architecture gates
pnpm lint
pnpm --dir apps/zcode-cli lint
pnpm architecture:check --changed
pnpm run test:architecture

# Antigravity & claude-mem unit and V4 integration tests
pnpm --dir apps/zcode-cli/packages/adapters exec vitest run \
  tests/antigravity-runtime-auth.test.ts \
  tests/cross-model-reasoning-strip.test.ts

pnpm --dir apps/zcode-cli/packages/bootstrap exec vitest run --fileParallelism=false \
  tests/antigravity-acp-v4-turn.test.ts \
  tests/antigravity-model-switch-handoff.test.ts \
  tests/antigravity-host-env-guardrails.test.ts \
  tests/antigravity-zcode-host-mcp.test.ts \
  tests/antigravity-subagents-steering.test.ts \
  tests/antigravity-skills-mcp-sync.test.ts \
  tests/antigravity-ui-plugin-auto-proxy.test.ts \
  tests/antigravity-hooks-bridge.test.ts \
  tests/claude-mem-unified-memory.test.ts
```

---

## Architecture Overview

```text
Zeno Desktop / Web / Mobile (V4 ProductProjection)
        │  Zeno host protocol v4 + Reverse RPC (Permission / UserInput / IAB / CUA / PluginUI)
        ▼
apps/zcode-cli (single source of truth: db.sqlite / NodePluginAdapter / InMemoryHookRunner)
 ├── Native LLM Turn ──── AiSdkModelExecution (GLM / Claude / OpenAI / Gemini API + cross-model reasoning strip)
 └── Antigravity Turn ─── AntigravityAcpTurnExecutor (clientInfo: "zeno")
                            ├── ZCodeToAntigravitySyncBridge (skills.json / MCP / Native-first Hooks)
                            ├── Local Hook Bridge HTTP Server (exact-matcher callbacks to Zeno Hook Runner)
                            ├── Slim zcode-host Eager MCP + Protocol-driven UI Plugin MCP Proxy
                            ├── AntigravityChildWorkWatcher (read-only subagent projection + Prompt Steering)
                            ├── AntigravityClaudeMemClient (unified claude-mem context & event injection)
                            └── stdio JSON-RPC ──▶ `agy acp --gemini-dir <isolated-profile>`
```

> Internal identifiers such as `@zcode/*` package names, `ZCODE_*` environment variables, the `zcode-host` MCP name, the `apps/zcode-cli` directory, and official OAuth config (`zcode://oauth/callback`, `appId: "zcode"`, `https://zcode.z.ai/...`) remain unchanged as implementation details or external contracts; user-visible product naming, prompts, and docs use **Zeno**.

---

## License & Attribution

- Derived from [zai-org/ZCode](https://github.com/zai-org/ZCode) (`v4.2.0`) and distributed under the **Apache License 2.0** — see [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md), which retains the original upstream attribution.
- Community open-source project; not affiliated with Google or Zhipu / Z.ai. Please comply with each provider's Terms of Service.
