# 02: Finalize Antigravity zero-form OAuth sign-in and logout profile cleanup

**What to build:** Finalize and verify the zero-wizard, zero-pre-form Antigravity account onboarding experience (already partially implemented in the current worktree): one-click Google sign-in without manual `profileId` or display-name input, automatic browser launch paired with "Open sign-in page" and "Copy sign-in link" controls (with manual read-only URL fallback), single-field code/URL paste for personal OAuth, automatic loopback completion for Enterprise SSO, collapsible "Other sign-in methods" with optional display name, and complete isolated profile directory deletion on account logout.

**Blocked by:** 01: Finish removing native ZCode file memory and add full claude-mem uninstall

**Status:** resolved

- [x] Personal Google sign-in requires zero inputs before clicking "Sign in with Google" (for 1st, 2nd, or Nth accounts), automatically generates a unique internal `profileId`, and displays the authenticated Google email once signed in
- [x] Active OAuth prompt launches the external browser and displays both "Open sign-in page" and "Copy sign-in link" buttons (falling back to a selectable read-only URL input when clipboard write is unavailable)
- [x] Personal OAuth accepts pasted code or callback URL (Enter submits); Enterprise SSO automatically awaits local loopback callback completion without requiring an extra manual finish button
- [x] Enterprise SSO, Gemini API Key, Agent Platform, and optional display name live inside a collapsed "Other sign-in methods" section that only reveals fields required by the selected method
- [x] Logging out an account stops its processes, deletes credentials and tokens, and removes the entire isolated profile directory without affecting sibling accounts or the shared runtime binary
- [x] All 10 UI locale files contain the new Antigravity sign-in strings without missing keys
- [x] Antigravity runtime auth tests pass, React Hooks lint rules pass on the refactored settings component, and `pnpm typecheck` / `pnpm architecture:check --changed` pass
