# 01: Extract Windows safe OpenWithProgids NSIS generator and split electron-builder fileAssociations

**What to build:** Extend `packages/desktop/scripts/attachment-file-associations.mjs` (and its `.d.mts` declaration) as the single source of truth for Windows safe attachment file associations: define `${APP_ID}.<Group>` ProgID naming, per-extension `HKLM` restore candidates, and a deterministic `renderWindowsAttachmentFileAssociationsNsh()` generator; generate and commit `packages/desktop/build/attachment-file-associations.nsh`; and move `fileAssociations` in `packages/desktop/electron-builder.config.js` from top-level to `mac` and `linux` while adding a win32 `beforePack` sync check so Windows NSIS never loads `electron-builder`'s buggy `FileAssociation.nsh`.

**Blocked by:** none

**Status:** resolved

- [x] `attachment-file-associations.mjs` exports `WINDOWS_HKLM_RESTORE_CANDIDATES`, `buildWindowsAttachmentProgId`, `buildLegacyDirtyFileAssociationNames`, and `renderWindowsAttachmentFileAssociationsNsh`, with matching TypeScript definitions in `attachment-file-associations.d.mts`
- [x] Generated `packages/desktop/build/attachment-file-associations.nsh` registers all 6 groups / 29 extensions using only `Software\Classes\${APP_ID}.<Group>` and `Software\Classes\.<ext>\OpenWithProgids`, never writing Zeno/ZCode into `.<ext>` `(default)`
- [x] Generated `.nsh` properly quotes `"$appExe" "%1"`, sets `FriendlyAppName`, supports sandboxable `ZCODE_FILE_ASSOC_CLASSES_ROOT` / `ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT` overrides, and emits `SHChangeNotify(0x08000000, 0x1000, 0, 0)`
- [x] `packages/desktop/electron-builder.config.js` removes top-level `fileAssociations`, configures `mac.fileAssociations` and `linux.fileAssociations`, and verifies `build/attachment-file-associations.nsh` stays in sync during win32 `beforePack`
