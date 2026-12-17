# 01: Finish removing native ZCode file memory and add full claude-mem uninstall

**What to build:** Complete the in-progress removal of ZCode's legacy file-based memory system (`MEMORY.md`, extraction, dream, recall, subagent persistent file memory, legacy host file readers, and incompatible prompts) so `claude-mem` is the sole memory backend with aligned prompts/tool names across native and Antigravity engines, and add an explicit option to completely delete `claude-mem` database files (`claude-mem.db` and WAL/SHM sidecars) on uninstall.

**Blocked by:** None (can start immediately; must run first because the current worktree holds half-completed native memory deletions that must be completed to restore a green compile/test baseline)

**Status:** resolved

- [x] Preserve unrelated local setup changes in the worktree (`AGENTS.md`, `GLOSSARY.md`, `docs/agents/*`, etc.) while completing all remaining native file-memory caller cleanups across CLI core, bootstrap, adapters, services, and UI
- [x] Zero native file-memory code paths remain: no `MEMORY.md` index injection, no `MEMORY_NOTES_PROMPT`, no `native-files` prompt mode, no dream/extraction/recall schedulers, no subagent persistent file memory, and no `~/.claude/memory` or `cli/memories/projects` reads/writes
- [x] Legacy persisted config fields (e.g., `memoryEnabled`) still parse safely without crashing while having zero runtime effect
- [x] When `claude-mem` is disabled, neither native nor Antigravity sessions receive `# Memory` prompts or create memory directories
- [x] When `claude-mem` is enabled, both native and Antigravity sessions inject the unified progressive-disclosure prompt and expose matching memory tool names verified by tests
- [x] `claude-mem` uninstall supports `{ deleteData?: boolean }`: keeping `claude-mem.db` when `false` and deleting `claude-mem.db` (plus `-wal`/`-shm` and data dir) when `true`, with clear UI actions in the memory settings drawer
- [x] CLI core/bootstrap `claude-mem` tests, `pnpm typecheck`, `pnpm lint`, and `pnpm architecture:check --changed` pass cleanly
