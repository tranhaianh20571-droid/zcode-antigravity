# 03: Generate transparent Zeno icon set and replace all in-app brand logos

**What to build:** Process the user-supplied obsidian-glint Zeno PNG (`zeno-v3-obsidian-glint.png`) to cleanly remove its opaque white outer background into RGBA transparency, generate optimized multi-resolution system/installer icons and lightweight in-app UI PNGs (zero UI performance impact), replace all ZCode application icons and in-app brand logo/wordmark components (including titlebar top-left badge, startup screen, welcome screen, about dialog, web/mobile login, and favicon) while preserving third-party Z.ai provider icons, and switch Windows `BrowserWindow` icon loading to the multi-resolution `.ico`.

**Blocked by:** 01: Finish removing native ZCode file memory and add full claude-mem uninstall

**Status:** resolved

- [x] Source icon outer white background is cleanly converted to true RGBA alpha transparency (ColorType 6) with crisp anti-aliased rounded corners and zero white fringe on dark or light surfaces
- [x] Packaging and OS icon assets are regenerated from the transparent master: multi-frame `.ico` (16 through 256 px), `.icns`, installer icons, `16x16`..`1024x1024` PNGs, public logo icons, and web `favicon.ico`
- [x] Windows desktop main window uses the multi-resolution `.ico` resource instead of a 1024x1024 PNG
- [x] In-app UI logos (Windows titlebar top-left badge, startup loading badge, onboarding visual, welcome empty-state logo, web/mobile app logo) use a lightweight compressed transparent PNG (<= ~15 KB, 128x128) with zero layout shift or performance impact
- [x] Brand wordmark component renders "Zeno" instead of "ZCode", while third-party Z.ai provider icon assets remain untouched
- [x] `pnpm typecheck`, `pnpm lint`, and `pnpm architecture:check --changed` pass
