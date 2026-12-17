# ZCode Antigravity

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="ZCode Antigravity" width="128" height="128" />
</div>

<p align="center">
  <strong>Open-source ZCode v4.2.0 fork with safe multi-account Google Antigravity ACP integration and unified <code>claude-mem</code> long-term memory</strong>
</p>

<p align="center">
  <a href="README.md">简体中文</a> | English
</p>

---

## Overview

**ZCode Antigravity** is an open-source derivative of [zai-org/ZCode](https://github.com/zai-org/ZCode) (`v4.2.0`, Apache-2.0) that retains ZCode's full Desktop (Electron), Web, and CLI/TUI workspace while adding native **Google Antigravity ACP (`agy acp`)** execution and a unified **`claude-mem`** memory backend.

### Key Features

1. **Safe Antigravity ACP Integration & Isolated Multi-Account Auth**
   - Official `agy >= 1.5.1` binary discovery with SHA-512 verification and honest `clientInfo: "zcode"` (zero client spoofing).
   - Isolated SHA-256 profile directories per account supporting Personal OAuth, Business/Workspace OAuth, Gemini API Key, and Agent Platform; API keys stay encrypted in ZCode's credential service.
   - Throttled quota probing (`>= 5m` cooldown, temp `HOME` isolation), independent per-account logout, and explicit surfacing of `403 VALIDATION_REQUIRED` and `429 QUOTA_EXHAUSTED` with zero silent retries.
   - Built-in **Antigravity Accounts** panel in **Settings → Model Providers** (Desktop IPC wired end-to-end).

2. **Seamless Same-Session Model Switching & Cross-Model Reasoning Strip**
   - In-place `session/set_config_option` when switching models or thinking levels within the same Antigravity account.
   - Deterministic 16K-token / 64KB budgeted Handoff using ZCode SQLite as the single source of truth, resuming via `session/resume` + Delta Handoff (never `session/load`), with exact `keptMessageIds` rewind invalidation.
   - Unified cross-model reasoning strip across all 4 native protocols (Anthropic, OpenAI, Google, OpenAI-Compatible).

3. **ZCode Host Fusion, Built-in Browser/CUA Guardrails & Slim Eager `zcode-host` MCP**
   - Strict isolation from host `~/.gemini/config/`, official `_meta.antigravity.systemPrompt.append` host identity injection, and targeted guardrails blocking Antigravity's built-in Browser/CUA tools and browser subagents.
   - Slim eager (`eagerMcpServers` on `agy >= 1.5.26`) `zcode-host` loopback MCP dynamically exposing ZCode Embedded Browser (IAB), plugin-gated CUA passthrough, and bounded (`<= 8 KB`) paginated handoff history readback while withholding ZCode subagents and dynamic workflows.

4. **Native Antigravity Subagents & Live Prompt Steering**
   - Symlink-safe read-only disk trajectory watcher (256 KB/child budget) projecting native Antigravity subagents and swarms into ZCode's read-only side pane with background keepalive and live mid-turn Prompt Steering (`agy >= 1.5.0`).

5. **Automatic Sync for Skills, Commands, Plain MCPs, UI Plugins & Hooks**
   - Declarative `skills.json` + lightweight frontmatter/command shims, CLI `/command` priority expansion, and plugin `agents/*.md` tool-name translation.
   - Direct passthrough for standard MCPs plus Bearer-authenticated local Streamable HTTP bridge for legacy HTTP+SSE MCP servers.
   - Pure protocol-driven MCP Apps UI plugin auto-detection (`ui.surfaces` / `_meta.ui`, zero hardcoded names) via a single-process loopback MCP proxy supporting `updateModelContext`, `callServerTool`, and `sampling`.
   - Auto-installed Hooks Bridge: outer lifecycle events run in ZCode's native Hook Runner; tool hooks use native-first projection plus exact-matcher low-latency loopback shims honoring Workspace Hook Trust, `onError: "deny"`, and a static Hook Compatibility Badge in Settings.

6. **Unified `claude-mem` Memory & 3-State Minimal Settings UI**
   - Connects to the local `claude-mem` Worker HTTP API in-process from the ZCode runtime for context injection, event capture, and the 5 memory tools; writes zero external `claude-mem` hook/MCP entries to the CLI or Antigravity profiles and automatically cleans legacy entries while preserving unrelated user hooks, built-in guardrails, and plugins.
   - Settings and SQLite database are fully isolated under `~/.zcode/claude-mem/` with default Worker port `37877`; ZCode never reads or writes external Claude Code's `~/.claude-mem/`. Enabling `claude-mem` automatically disables duplicate native extraction and shares one timeline across native ZCode and Antigravity sessions.
   - Defaults to Chinese extraction mode `code--zh` with default-on governance: near-duplicate merging, ACT-R retention ranking (`alpha=0.5`), 30-day raw tool I/O retention, and skipping read-only tools and subagent observations, while keeping Git branch scoping, original-quote provenance, and conversation-signal capture.
   - Anti-leak defaults: `CLAUDE_MEM_IDLE_EXIT_SEC=900` (idle Worker auto-exit after 15 minutes). On Windows, when Bun `< 1.4.5` is detected, Memory Settings shows a compact upgrade warning advising `bun upgrade` to `>= 1.4.5`.
   - Strict 3-state UI: `unconfigured` onboarding reuses a configured ZCode provider model for one-click install, `ready` removes onboarding clutter and keeps only the master switch, settings gear drawer, and full memory browser/search/delete, and `degraded` shows a single-line recovery banner. A Bun leak warning never pushes a configured user back into onboarding.
   - The settings drawer provides three default-off toggles: **Local semantic search (SQLite multilingual vectors, no Chroma)** (first enable downloads a ~200 MB local multilingual embedding model), **Sensitive Data Auto-Redaction**, and **Smart Rules Injection (My Rules)** (`file` file-only off / on-demand `smart` on). Observer model pickers and backend resolution explicitly exclude `antigravity-acp` accounts, so Antigravity accounts are never used as the background memory observer model.

---

## Quick Start

### Option 1: Install the Windows Installer

Download the latest Windows x64 installer (`ZCode Setup *.exe`) from **[GitHub Releases](https://github.com/tranhaianh20571-droid/zcode-antigravity/releases)** and run it.

### Option 2: Build from Source

Prerequisites: Git, Node.js **24.14.0+**, pnpm **10.33.2** (and CMake + Visual Studio 2022 C++ Build Tools for Windows `.exe` packaging).

```bash
git clone https://github.com/tranhaianh20571-droid/zcode-antigravity.git
cd zcode-antigravity

pnpm bootstrap
pnpm dev:desktop
```

Build the Windows x64 `.exe` installer:

```bash
# PowerShell
$env:ZCODE_ENV = "production"
pnpm bundle:desktop -- --os win --arch x64
```

Installers (`ZCode-4.2.0-win-x64.exe`) are written to `packages/desktop/dist/`.

---

## License & Attribution

- Derived from [zai-org/ZCode](https://github.com/zai-org/ZCode) (`v4.2.0`) and distributed under the **Apache License 2.0** — see [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
- Community open-source project; not affiliated with Google or Zhipu / Z.ai. Please comply with each provider's Terms of Service.
