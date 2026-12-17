# 04: Implement Zeno product identity, NSIS \Zeno auto-suffix, and default <installDir>\data portable storage

**What to build:** Decouple Zeno's OS identity, Windows installer behavior, and runtime data storage from closed-source ZCode without adding a separate data-directory wizard page: set product identity to `Zeno` (`dev.zeno.app`, `Zeno.exe`, `Zeno-<version>-win-<arch>.exe`, `.zeno-install-manifest`) while keeping official BigModel/Z.ai `zcode://` OAuth protocol registration intact; ensure the NSIS single-step directory picker automatically appends `\Zeno` (without duplicating `\Zeno\Zeno`) and preserves `<installDir>\data` on upgrades; and implement early-bootstrap portable data root resolution defaulting to `<installDir>\data` (with read-only fallback to `~/.zeno` + `%APPDATA%\Zeno` and dev default `~/.zeno-dev`), propagating consistently to Host, CLI, Antigravity, and `claude-mem` while leaving OS `HOME`/`USERPROFILE` intact for Git/SSH.

**Blocked by:** 01: Finish removing native ZCode file memory and add full claude-mem uninstall

**Status:** resolved

- [x] Desktop product identity resolves to `Zeno` (`dev.zeno.app`), `Zeno Preview` (`dev.zeno.app.preview`), and `Zeno Dev` (`dev.zeno.app.development`), with installer artifact name `Zeno-<version>-win-<arch>.exe` and manifest `.zeno-install-manifest`
- [x] Official BigModel / Z.ai OAuth `zcode://` protocol handling and OAuth client config remain functional and untouched
- [x] NSIS installer keeps a single installation-directory selection page that automatically resolves `D:\` or `D:\Apps` to `D:\Zeno` / `D:\Apps\Zeno` (never `D:\Zeno\Zeno`), allows `<installDir>\data` without legacy blocking, and preserves `data\` across in-place upgrades via manifest allowlist cleanup
- [x] Packaged desktop early bootstrap defaults to `<installDir>\data` when writable (housing both Electron `userData`/`sessionData` under `data\electron` and all Zeno/CLI/Antigravity/`claude-mem` data under `data`), falls back to `<realHome>\.zeno` + `<appData>\Zeno` when `<installDir>` is read-only (e.g., `C:\Program Files\Zeno`), and uses `<realHome>\.zeno-dev` + `<appData>\Zeno Dev` in dev mode — never reading or migrating legacy `~/.zcode` or `%APPDATA%\ZCode`
- [x] Explicit E2E / user env overrides continue to take highest precedence
- [x] CLI storage path helpers (`session-store`, `logging`, `runner-debug`, `memory-diagnostics`, `workflow`) honor the injected data root while preserving real OS `HOME`/`USERPROFILE` for Git and SSH
- [x] Automated tests cover writable portable root, read-only fallback, dev isolation, CLI path propagation, and NSIS installer smoke checks
