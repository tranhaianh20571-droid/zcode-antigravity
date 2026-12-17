# 03: Add automated drift, NSIS compile, and sandboxed registry runtime smoke tests and run repository gates

**What to build:** Add engineering unit tests and real Windows NSIS compile/runtime smoke tests verifying `electron-builder` platform separation, single-source `.nsh` drift detection, `makensis /WX` compilation, sandboxed per-user & per-machine install/repair/uninstall registry behavior (with zero residue outside sandbox keys), and run full repository verification (`typecheck`, `lint`, `architecture:check --changed`).

**Blocked by:** 02: Wire safe NSIS file association install, dirty-default self-healing, and clean uninstall in installer.nsh

**Status:** resolved

- [x] Add `packages/desktop/test/attachmentFileAssociations.test.ts` (registered in `scripts/engineering-test-files.json`) verifying `electron-builder.config.js` platform split, `.nsh` sync with `attachment-file-associations.mjs`, no default-hijacking writes, and full 29-extension coverage
- [x] Update `packages/desktop/test/windowsInstallerCompile.test.ts` and `packages/desktop/test/fixtures/installer-nsh-smoke.nsi` + `packages/desktop/scripts/test-installer-nsh-smoke.mjs` so real `makensis` compiles & runs sandboxed install, HKCU dirty-default deletion, HKLM dirty-default Office ProgID restoration, third-party preservation, and clean uninstall
- [x] Engineering tests (`attachmentFileAssociations`, `windowsInstallerCompile`, `windowsInstallerNshSmoke`, `desktopProductIdentity`) pass cleanly on Windows
- [x] `pnpm typecheck`, `pnpm lint`, and `pnpm architecture:check --changed` pass with zero new errors or violations
