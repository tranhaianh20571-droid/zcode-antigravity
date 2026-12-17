# Spec: Windows 安全文件关联注册（仅 `OpenWithProgids`）与历史脏 `ZCode` / `Zeno` 默认值自愈

**Status:** resolved

## Problem Statement

1. **上游 `electron-builder` 在 Windows 上静默劫持默认文件关联**：
   - `packages/desktop/electron-builder.config.js` 在顶层声明了 `fileAssociations: buildAttachmentFileAssociations(desktopProductIdentity.productName)`，而 `packages/desktop/scripts/attachment-file-associations.mjs` 传入的 `role: "Viewer"` 与 `rank: "Alternate"` 在 `electron-builder`（`app-builder-lib`）中是 **macOS 专用字段**（仅写入 `CFBundleDocumentTypes`）。
   - 在 Windows NSIS 目标下，`NsisTarget.js` 忽略 `role` / `rank`，对全部 29 个扩展名调用内置 `FileAssociation.nsh` 的 `APP_ASSOCIATE` 宏，无条件执行：
     `WriteRegStr SHELL_CONTEXT "Software\Classes\.${EXT}" "" "${FILECLASS}"`
   - 这直接覆写了 `HKCU\Software\Classes\.<ext>`（或全用户安装时的 `HKLM\Software\Classes\.<ext>`）的 `(default)` ProgID（如 `.docx`/`.xlsx`/`.xls`/`.xlsm`/`.pptx` 被写成 `ZCode Office` / `Zeno Office`），压过微软 Office 原有的 `Word.Document.12`、`Excel.Sheet.12`、`PowerPoint.Show.12` 等 ProgID，导致 Windows 资源管理器右键「新建」中的 Office `ShellNew` 模板丢失，文件图标和默认关联异常。
2. **卸载不清理残留默认值**：
   - `FileAssociation.nsh` 的 `APP_UNASSOCIATE` 仅删除 `OpenWithProgids` 值与 `${FILECLASS}` 键，不清理已写入的 `Software\Classes\.<ext>` `(default)` 值，导致卸载后脏值永久残留。
3. **不采用 `node_modules` 补丁，直接在仓库源码自管**：
   - 本仓库是开源二开分支，Windows 侧文件关联注册不应通过 `beforePack` 临时 patch `node_modules/app-builder-lib/templates/nsis/include/FileAssociation.nsh` 耦合第三方内部模板，而应直接使用 `electron-builder` 官方公开的 NSIS 钩子（`customInstall` / `customUnInstall`）在仓库源码内完整实现。
4. **历史已注入的脏 `ZCode *` / `Zeno *` 默认值需要自愈清理**：
   - 用户此前安装的旧版 ZCode（及任何旧版 Zeno）已经把 `HKCU` 或 `HKLM` 中 29 个后缀的 `(default)` 写成了 `ZCode Office` / `ZCode PDF` 等脏值，既需要在新安装器里内置安全自愈逻辑，也需要顺手把当前机器上已被注入的 `ZCode *` 脏默认值清理恢复。

## Solution

采用纯源码自管方案替换 Windows 侧 `electron-builder` 文件关联：

1. **按平台分离 `electron-builder` 的 `fileAssociations`**：
   - 移除 `packages/desktop/electron-builder.config.js` 顶层的 `fileAssociations`，改为仅配置在 `mac.fileAssociations` 和 `linux.fileAssociations` 下。
   - Windows NSIS 构建时 `packager.fileAssociations` 为空，彻底停止引入 `FileAssociation.nsh` 和生成 `APP_ASSOCIATE`。
2. **单一数据源生成 Windows NSIS 安全关联脚本**：
   - 以 `packages/desktop/scripts/attachment-file-associations.mjs` 为唯一事实源，新增确定性 NSIS 生成器 `renderWindowsAttachmentFileAssociationsNsh()`，生成并提交 `packages/desktop/build/attachment-file-associations.nsh`（同时提供校验同步的工程测试与构建期漂移检查，防止扩展名清单与 `.nsh` 脱节）。
   - 使用无空格且按身份隔离的 ProgID：`${APP_ID}.<Group>`（例如生产版 `dev.zeno.app.Office`、Preview 版 `dev.zeno.app.preview.Office`）。
   - 安装时（`customInstall`）：
     - 仅写入 `SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${APP_ID}.<Group>"`（含 `DefaultIcon`、`shell\open`、`FriendlyAppName`、`shell\open\command` = `"$appExe" "%1"`）和 `SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.<ext>\OpenWithProgids"`（`WriteRegNone`，值为 `${APP_ID}.<Group>`）。
     - **绝不写入** `Software\Classes\.<ext>` 的 `(default)` 值。
     - 先执行**历史脏 `(default)` 自愈**：仅当 `.<ext>` 的 `(default)` 精确匹配已知脏 ProgID（`ZCode <Group>`、`ZCode Preview <Group>`、`Zeno <Group>`、`Zeno Preview <Group>` 或 `${APP_ID}.<Group>`，大小写不敏感）时执行修复；任何第三方默认值（如 `Word.Document.12`、`KWPS.PDF.9`、`360seURL`）一律不碰：
       - `HKCU`（总是检查）：`DeleteRegValue` 删除脏 `(default)`，使 `HKCR` 透明回退到 `HKLM`。
       - `HKLM`（仅全用户模式 `$installMode == "all"` 时）：按优先级探测该后缀在本机 `HKLM` 中实际存在的标准系统 / Office ProgID（如 `.docx` → `Word.Document.12` / `WPS.Docx.6`），命中则恢复，未命中则 `DeleteRegValue`。
     - 调用 `SHChangeNotify(0x08000000, 0x1000, 0, 0)` 立即刷新 Windows Shell。
   - 卸载时（`customUnInstall`）：
     - 仅删除 `OpenWithProgids` 中的 `${APP_ID}.<Group>` 值（不删 `OpenWithProgids` 键或其他应用条目）和 `${APP_ID}.<Group>` 自身 ProgID 键；若 `(default)` 指向自身遗留 ProgID 同样清理，并调用 `SHChangeNotify`。
3. **测试沙箱隔离**：
   - 通过可覆写宏 `ZCODE_FILE_ASSOC_CLASSES_ROOT` 与 `ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT`（默认均为 `Software\Classes`），确保 NSIS 冒烟与回归测试在 `HKCU\Software\ZCodeInstallerSmoke\...` 沙箱注册表内实跑全部安装、自愈、保留第三方默认与卸载路径，绝不污染测试机真实注册表。
4. **清理当前本机历史脏值**：
   - 对当前电脑 `HKLM\Software\Classes`（及核查 `HKCU\Software\Classes`）中已被旧版 `F:\zcode-antigravity\ZCode.exe` 注入 `ZCode *` 的 29 个后缀执行安全恢复（Office 5 项恢复至已验证存在的 `Word.Document.12` / `Excel.Sheet.12` / `Excel.Sheet.8` / `Excel.SheetMacroEnabled.12` / `PowerPoint.Show.12`，其余标准后缀恢复至本机已有原 ProgID 或删除空默认），并触发 `SHChangeNotify`。

## User Stories

1. As a Windows user who installs Zeno (per-user or all-users), I want right-click "New -> Microsoft Word / Excel / PowerPoint" (`ShellNew`) and my existing file icons / default apps to remain completely intact, so that installing Zeno never breaks Office or system defaults.
2. As a Windows user who wants to send a local document or image to Zeno, I want Zeno to appear in Explorer's "Open with" menu and WeChat's "Open with another app" list for the 29 supported attachment extensions, so that I can attach files directly into the focused chat composer.
3. As a user who previously installed an older ZCode or Zeno build that wrote `ZCode Office` / `Zeno Office` into `Software\Classes\.<ext>` `(default)`, I want installing the fixed Zeno build to automatically repair those dirty defaults without touching third-party defaults, so that Office `ShellNew` recovers automatically.
4. As a user who installs Zeno and Zeno Preview side-by-side or uninstalls Zeno, I want uninstalling one flavor to cleanly remove only its own `OpenWithProgids` entries and ProgID keys while leaving sibling flavors and third-party apps untouched.
5. As a maintainer of this open-source fork, I want Windows file association logic to live cleanly inside repository source code (using official `electron-builder` NSIS hooks and a drift-checked single source of truth), so that upgrading `electron-builder` never breaks private template patches.

## Implementation Decisions

- **Single Source of Truth**: `packages/desktop/scripts/attachment-file-associations.mjs` owns `ATTACHMENT_FILE_ASSOCIATION_GROUPS`, the `WINDOWS_HKLM_RESTORE_CANDIDATES` fallback table for per-machine self-healing, `buildWindowsAttachmentProgId`, and `renderWindowsAttachmentFileAssociationsNsh`.
- **Platform Split in `electron-builder.config.js`**: Move `fileAssociations` from root to `mac` and `linux`; add a `beforePack` (win32) drift check asserting `packages/desktop/build/attachment-file-associations.nsh` matches `renderWindowsAttachmentFileAssociationsNsh()`.
- **NSIS Macro Integration**:
  - `packages/desktop/build/installer.nsh` includes `attachment-file-associations.nsh` via `!ifndef ZCODE_FILE_ASSOC_NSH` fallback to `${__FILEDIR__}\attachment-file-associations.nsh`.
  - `customInstall` invokes `!insertmacro ZCodeRegisterAttachmentFileAssociations`.
  - `customUnInstall` (new official hook macro in `installer.nsh`) invokes `!insertmacro ZCodeUnregisterAttachmentFileAssociations`.
  - Avoid unused-function warnings under `makensis /WX`: keep install/uninstall helpers macro-scoped or guarded cleanly by `BUILD_UNINSTALLER`.
- **Safe `HKLM` vs `HKCU` Repair Distinction**:
  - `HKCU` dirty defaults are always removed via `DeleteRegValue` so `HKCR` falls back to `HKLM`.
  - `HKLM` dirty defaults (only in per-machine `$installMode == "all"` mode, or when simulated in smoke tests via `ZCODE_FILE_ASSOC_SIMULATE_ALL_USERS`) probe candidate ProgIDs via `EnumRegKey` under `${ZCODE_FILE_ASSOC_CLASSES_ROOT}\<Candidate>` and restore the first existing ProgID; if none exist, delete the dirty default value.
- **No Unrelated Edits**: Preserve existing unrelated local changes in the worktree (`AGENTS.md`, `GLOSSARY.md`, `docs/agents/*`, `packages/ui/AGENTS.md`, `docs/plugin-marketplace-ui-ux.md`).

## Testing Decisions

1. **Engineering Unit Test (`packages/desktop/test/attachmentFileAssociations.test.ts`, registered in `scripts/engineering-test-files.json`)**:
   - Assert `electron-builder.config.js` has NO top-level or `win.fileAssociations`, while `mac.fileAssociations` and `linux.fileAssociations` retain all 6 groups / 29 extensions with `role: "Viewer"` and `rank: "Alternate"`.
   - Assert committed `packages/desktop/build/attachment-file-associations.nsh` is byte-for-byte identical to `renderWindowsAttachmentFileAssociationsNsh()`.
   - Assert generated NSIS never writes `WriteRegStr ... ".<ext>" "" "${APP_ID}..."` or `"Zeno ..."` as a default association, always uses `OpenWithProgids`, properly quotes `"$appExe" "%1"`, and includes dirty-default cleanup for all 29 extensions.
2. **NSIS Compile & Runtime Smoke Tests (`windowsInstallerCompile.test.ts` + `test-installer-nsh-smoke.mjs`)**:
   - Verify `makensis` compiles both installer and `/WX` uninstaller fixtures cleanly (zero warning 6000) including the staged-copy test in `windowsInstallerCompile.test.ts`.
   - Add sandboxed registry runtime scenarios in `test-installer-nsh-smoke.mjs` (using `Software\ZCodeInstallerSmoke\Classes` and `Software\ZCodeInstallerSmoke\HkcuClasses`, cleaned up after assertions):
     - Per-user install preserves third-party defaults (`Word.Document.12`, `KWPS.PDF.9`), repairs dirty `ZCode Office` / `Zeno Office` defaults in HKCU by deleting them, preserves sibling `OpenWithProgids` values (`WorkBuddy.doc`), and registers `${APP_ID}.Office` + `"$appExe" "%1"`.
     - Simulated per-machine install repairs dirty `ZCode Office` in `SHELL_CONTEXT` by restoring `Word.Document.12` when that ProgID exists (and deleting dirty `(default)` on `.md` where no fallback ProgID exists).
     - Uninstall removes only `${APP_ID}.<Group>` from `OpenWithProgids` and deletes `${APP_ID}.<Group>` ProgID keys without deleting `Word.Document.12` or `WorkBuddy.doc`.
3. **Repository Gates**:
   - `pnpm test:engineering packages/desktop/test/attachmentFileAssociations.test.ts packages/desktop/test/windowsInstallerCompile.test.ts packages/desktop/test/windowsInstallerNshSmoke.test.ts packages/desktop/test/desktopProductIdentity.test.ts`
   - `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check --changed`.

## Out of Scope

- Changing macOS `CFBundleDocumentTypes` or Linux `.desktop` association behavior.
- Removing official `ZCode`'s `Software\Classes\ZCode *` ProgID keys or `OpenWithProgids` entries (only dirty `(default)` values on `.<ext>` are repaired so official ZCode's own "Open with" remains safe if still installed).
- Building and publishing a signed GitHub Release installer binary.
