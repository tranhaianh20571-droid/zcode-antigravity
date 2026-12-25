# Gen UI

Completed assistant references create bounded desktop sandbox pages. Desktop renders each page as
`<iframe sandbox="allow-scripts">` from the host-scoped `zcode-gen-ui://g-<groupHash>/instance/<sandboxId>/`
protocol; there is no `<webview>`, relay shell or shared 64-slot MCP page quota. A Renderer
`MessageChannel` handshake connects the iframe directly to AppBridge. UI hooks select the execution
Host for file reads and base desktop Host for state and registration. Follow-ups use the existing
session input binding; read-only, stale and hidden bindings cannot send. State changes alone never
start an Agent turn. No tools are exposed.

The Renderer `GenUiProjectPool` is the only page-lifetime owner. Cards are grouped by
`processGroupKey`: `project:<hostId>:<projectId>` when organized in a project or managed worktree,
and `unassigned:<hostId>` for all unorganized / default-workspace / draft sessions on that host
(`projectId === null`), so temporary draft chats share a single sandbox process and at most one
project slot without crowding out real projects (fallback `workspace:<workspaceIdentity||workspacePath>`
is used only when project metadata cannot be resolved). Main hashes that key into the
`zcode-gen-ui://g-<hash32>` host so cards in one group share one Chromium sandbox process and
cross-group cards are isolated. Within any active group, visible and busy cards are never evicted,
while hidden parked iframes are capped at 16 per group (`GEN_UI_MAX_PARKED_CARDS_PER_GROUP`, LRU by
last-used timestamp) so long-lived groups cannot accumulate unbounded hidden iframes while recent
switches stay instant. Hidden groups keep their remaining parked iframes until a 4-hour whole-group
retention timer expires; visible or busy groups are never evicted. The LRU cap
`genUiMaxRetainedProjects` (1..32, default 8) releases the oldest hidden non-busy groups when a new
group activates or the setting shrinks. Task deletion disposes the session's cards and releases a
group that has no surviving card; task archival (`task_archived`) immediately releases the session's
live memory iframe (or defers until unmount if currently visible) without deleting on-disk HTML or
saved state so reopening an archived session rebuilds cleanly. Switching between inline, expanded
top-layer preview and parked session anchors uses `Element.moveBefore` to preserve DOM and JS state
without reloading; rebuilding after retention/archival/eviction reacquires a fresh sandbox.

External HTTP(S) anchors and `window.zcode.openExternal({ href })` use `ui/open-link`. The page owner
validates the active visible instance and consumes a Main-validated native user gesture before
calling the viewing client's injected platform opener. Fragment links remain local; guest
navigation, popups and downloads stay blocked by the Main navigation guard, sandbox flags and CSP.
See `docs/specs/gen-ui-external-links.md` for the contract and validation scope.

Natural-flow inline surfaces have no chrome, initial height 240px with a 10,000px ceiling, and keep
their node when elevated into a preview popover. Copy-image renders a bounded viewport rect with a
5px paint gutter; Main validates owner, sandboxId/initId and the visible iframe bounds before and
after native capture. Tweak uses the object-binding runtime and serialized register/update/dispose
acknowledgements. The page owner accepts registrations and projects preview commands; the old
positional constructor is removed. Transient adjustments belong to the page owner, not a remounting
panel.

The conversation parent owns inline width. Normal and wide cards fill its content width without a separate maximum; the compensated paint gutter does not change that layout boundary.

Reference projection accepts the Unicode JSON marker, `::visualize{path="..." title="..." mode="wide"}`, and `::visualize{"path":"...","title":"..."}`. The existing assistant directive parser locates boundaries; JSON decoding belongs only to Gen UI projection. All forms use the same strict reference schema, Markdown code exclusions, completion gate and original message offsets. Messages need no migration.

`collectGenUiSourcePaths` and `matchesGenUiSourcePath` expose the same validated references for conversation presentation. Complete references suppress duplicate HTML preview cards, turn file-summary entries, and the bottom changes status capsule by full path, including Windows separator, leading-slash drive (`/C:/...`), and Windows case normalization. Session-private Gen UI output directory writes are also excluded at the CLI workspace-change source of truth; UI filtering preserves compatibility for persisted history and non-output-directory references without authorizing file reads or changing page admission. See `docs/specs/gen-ui-file-summary.md`.

Gen UI control styling projects dedicated host tokens independently of standard MCP accent variables. Typography and visible container radius nesting follow DESIGN.md; the shared visualize stylesheet provides standalone defaults. See `docs/specs/gen-ui-styles.md`.

Model state travels as bounded `genUiContext` input metadata, never appended to user text.
The CLI owns legacy-tail decoding and reminder projection; queued inputs retain the snapshot
captured at admission. Empty arrays identify new-format input. See `docs/specs/gen-ui-model-context.md`.

Guest runtime exceptions (`error` and `unhandledrejection`) are captured synchronously in `<head>`,
deduplicated and capped at 3 per page load, and forwarded via `GEN_UI_PRESENTATION_METHOD.runtimeError`
into `GenUiPageSnapshot.runtimeErrors` without adding guest capabilities or card error chrome.
`GenUiAutoFixCoordinator` silently dispatches at most one fenced `<untrusted_gen_ui_runtime_error>`
follow-up per `[scopeKey, path]` only when all five gates hold: live-completed freshness
(`allowAutoFix === true`), within 3s of initial ready, 300ms burst debounce, strictly idle session
(`PluginUiSessionActions.canAutoFixGenUi() === true`), and cross-pane idempotency.
