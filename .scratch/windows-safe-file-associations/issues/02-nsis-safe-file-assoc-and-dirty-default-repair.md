# 02: Wire safe NSIS file association install, dirty-default self-healing, and clean uninstall in installer.nsh

**What to build:** Integrate `packages/desktop/build/attachment-file-associations.nsh` into `packages/desktop/build/installer.nsh` via `electron-builder`'s official `customInstall` and `customUnInstall` macros so installing or upgrading Zeno safely registers `OpenWithProgids`, repairs previously injected dirty `ZCode <Group>` / `Zeno <Group>` `(default)` values (deleting them in `HKCU`, and restoring existing system/Office ProgIDs or deleting in `HKLM` during all-users installs) without touching third-party defaults, and uninstalling cleanly removes only this app flavor's `OpenWithProgids` values and ProgID keys. Also clean the previously injected `ZCode *` dirty defaults on the current local machine and verify zero remaining dirty defaults.

**Blocked by:** 01: Extract Windows safe OpenWithProgids NSIS generator and split electron-builder fileAssociations

**Status:** resolved

- [x] `packages/desktop/build/installer.nsh` includes `attachment-file-associations.nsh` (with `ZCODE_FILE_ASSOC_NSH` override support), calls `!insertmacro ZCodeRegisterAttachmentFileAssociations` in `customInstall`, and defines `!macro customUnInstall` calling `!insertmacro ZCodeUnregisterAttachmentFileAssociations`
- [x] Dirty `(default)` repair handles `ZCode <Group>`, `ZCode Preview <Group>`, `Zeno <Group>`, `Zeno Preview <Group>`, and `${APP_ID}.<Group>` (case-insensitive), leaves all third-party defaults untouched, deletes dirty defaults in `HKCU`, and restores verified existing ProgIDs (e.g. `Word.Document.12`, `Excel.Sheet.12`, `PowerPoint.Show.12`) in `HKLM` when `$installMode == "all"`
- [x] Uninstall deletes only `${APP_ID}.<Group>` values in `OpenWithProgids` and `${APP_ID}.<Group>` keys without removing sibling flavors or third-party `OpenWithProgids` entries, and compiles with zero warnings under `makensis /WX`
- [x] Current local machine's `HKLM\Software\Classes` (and `HKCU\Software\Classes`) dirty `ZCode *` `(default)` entries are cleaned/restored and verified via read-back after `SHChangeNotify`
