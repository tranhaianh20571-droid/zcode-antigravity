---
status: accepted
---

# Layer AX Fast Path over ControlledView while retaining Playwright Fallback

We will add a pure-CDP **AX Fast Path** (accessibility-tree state rendering, event-driven settle, occlusion checks, and safe-abort batch actions) shared across IAB, **External Browser Bridge**, and CLI Headless, while keeping **Playwright Fallback** intact as an on-demand escape hatch and keeping ZCode's MV3 extension architecture instead of replacing it with standalone Python `browser-use`.

## Considered Options

- **Replace ZCode's browser stack with open-source Python `browser-use` / `browser-harness`**: rejected because native CDP on default Chrome profiles triggers Chrome 144+ per-restart "Allow remote debugging?" prompts on Windows, introduces a separate Python runtime/daemon, loses the integrated IAB side pane and auto-detach debugging bar UX, and creates massive divergence from upstream ZCode.
- **Delete Playwright Fallback and keep only AX Fast Path**: rejected because retaining Playwright Fallback imposes zero runtime cost when unused, protects canvas/non-ARIA/complex-iframe edge cases and existing `web-gui-tester` / E2E workflows, and avoids wide contract breakage.

## Consequences

- Both IAB and **External Browser Bridge** automatically gain AX Fast Path through the existing `ControlledView.cdp` seam; CLI Headless shares the same pure-CDP core via `newCDPSession`, enabling fully automated headless A/B evaluation.
- Model-facing token/turn overhead is reduced by **Browser Use Profile** (`compact`) making Playwright Fallback documentation on-demand rather than eagerly injected.
- Unlike open-source `browser-use`, AX Fast Path never auto-accepts JavaScript dialogs (`alert`/`confirm`/`prompt`); because External Browser Bridge operates on a user's signed-in browser, dialogs immediately halt execution and surface to the model/user.
