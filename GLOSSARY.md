# ZCode Browser Control

Domain vocabulary for ZCode's browser automation architecture, backends, and agent interaction profiles. (Plugin Store UI terms remain in `CONTEXT.md`.)

## Language

**AX Fast Path**:
The primary high-level browser interaction path driven by Chrome's accessibility tree node identities, built-in event-driven settle, and automatic post-action state feedback.
_Avoid_: ultrafast mode, bu path, slimmed path

**Playwright Fallback**:
The existing DOM snapshot and Playwright locator interaction path retained as an escape hatch for targets outside accessibility-tree coverage.
_Avoid_: legacy path, old engine

**Browser Use Profile**:
The configuration profile (`baseline` or `compact`) that governs which browser skill guidance and default interaction path a session exposes to the model.
_Avoid_: slimming toggle, fast mode flag

**External Browser Bridge**:
The local loopback WebSocket bridge between ZCode Desktop and the ZCode Browser Bridge browser extension for controlling a user's Chrome or Edge profile.
_Avoid_: Chrome plugin server, external proxy
