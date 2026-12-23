# Model Collaboration Settings E2E Coverage Matrix

## Scope

Settings「模型与协作」（`modelCollaboration`）新分区的入口 Decider 配置、长耗时工具精准取消独立开关、真实保存/重开刷新链路，以及桌面/窄屏布局、主题和语言可读性。本矩阵只覆盖 Ticket 05 Pass 5B-1；运行中 Worker 直达纠偏交互、「正在停止」展示与整体停止确认由 5B-2 及后续验收覆盖，不把 5B-1 记作 Ticket 05 闭环。

产品规则、唯一真相源（Host `AppSettings`）、事件顺序和验收背景见 [Ticket 05](../issues/multimodal-ink-cua-orchestration/05-entry-decider-and-direct-worker-steering.md)「Pass 5B-1 设计」。

## State Dimensions

| Dimension            | Values                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------ |
| Decider enabled      | default `false`, user toggled `true`/`false`                                               |
| Decider provider     | unset, configured enabled+executable provider, persisted unavailable provider              |
| Decider model        | unset, available model of selected provider, persisted unavailable model                   |
| Endpoint path        | empty (omitted default), valid same-origin relative path, invalid absolute/cross-origin    |
| Timeout (ms)         | default `1500`, valid integer `100..30000`, invalid out-of-range/non-integer               |
| Confidence threshold | default `0.75`, valid `0..1`, invalid out-of-range/non-number                              |
| Tool cancellation    | default `false`, toggled independently `true`/`false`                                      |
| Persistence          | initial save, leave + reopen settings, renderer refresh                                    |
| Presentation         | 1200px desktop, 390px compact Web CSS condition, Zai Light / Zai Dark, zh-CN / en-US       |
| Credentials boundary | UI does not display provider API key; `entryDecider` persisted object contains no API key  |

## Accepted Cases

| Case  | Setup / Action                                                                                                       | Assertions                                                                                                                                                                                                                                    | Spec                                                                                                                             | Status                        |
| ----- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| SMC01 | Fresh isolated HOME; open Settings → Agent 能力 → 模型与协作; toggle worker cancellation while Decider stays off      | Section/nav/group visible; both switches default off; toggling `workerToolCancellationEnabled` writes only that boolean, does not change `entryDecider`; Decider save does not change cancellation                                               | `packages/desktop/test/e2e/settings/agent/manual-review/pending/settings-model-collaboration.test.ts` (formal target in matrix)   | passed 2026-12-19 (pending review; not yet promoted) |
| SMC02 | Enable Decider and submit invalid combinations, then valid provider/model/path/timeout/threshold and save              | Missing provider/model, absolute/cross-origin/backslash endpoint, timeout out of range/non-integer, threshold out of range all block save with localized errors and no disk change; valid save writes exact `entryDecider` fields; no API key in UI or persisted `entryDecider` | same spec                                                                                                                        | passed 2026-12-19 (pending review; not yet promoted) |
| SMC03 | Leave/reopen Settings and refresh renderer after saving Decider and cancellation toggle                               | Active section restores; controls show saved switch/provider/model/path/timeout/threshold values after both reopen and refresh; cancellation toggle remains independent                                   | same spec                                                                                                                        | passed 2026-12-19 (pending review; not yet promoted) |
| SMC04 | Disable Decider, clear optional endpoint path, save; confirm exact persisted shape and cancellation unchanged          | `entryDecider.enabled=false`, optional `endpointPath` removed, timeout/threshold preserved; cancellation setting unchanged; no second config store created                                            | same spec                                                                                                                        | passed 2026-12-19 (pending review; not yet promoted) |
| SMC05 | 1200px desktop / 390px compact Web CSS, Zai Light / Zai Dark, zh-CN / en-US; inspect all new controls and explanations | Localized section/form copy renders; controls and helper text stay inside viewport without horizontal overflow; screenshots saved under run artifact dir                                                  | same spec                                                                                                                        | passed 2026-12-19 (pending review; not yet promoted) |

## Pruned Cases

| Case idea                                                       | Reason                                                                                                                                               |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real provider endpoint decision request from this settings spec | 5B-1 does not send model/Decider traffic; endpoint behavior is already covered by CLI adapter tests and running-Worker acceptance belongs to 5B-2. |
| Real phone-device transport                                     | Settings UI is shared responsive Web; this spec uses the repository's 390px compact Web CSS condition. Real-device coverage remains a listed risk.   |
| Editing API key / baseUrl / headers for Decider                 | Product rule forbids independent Decider credentials; credentials always reuse configured Provider Registry and are not displayed on this page.      |
| Running-Worker steer interaction and whole-Worker stop confirm  | Explicitly deferred to Pass 5B-2; this spec only verifies persisted/live preference chain wiring.                                                    |

## Manual Review and Promotion

- Candidate spec currently lives under `packages/desktop/test/e2e/settings/agent/manual-review/pending/settings-model-collaboration.test.ts`.
- Fixture contract metadata (`fixtures/cases/settings/settings-model-collaboration.json` and `fixtures/upstream/settings/settings-model-collaboration.json`) declares `providerRequestPolicy: "none"` because the case performs settings UI actions only and sends no provider requests.
- Promotion to `packages/desktop/test/e2e/settings/agent/settings-model-collaboration.test.ts` requires human review confirmation; do not treat a passing pending run as human-promoted coverage.

## Verification

- Status before 5B-1 implementation: cases documented as design contract only; no passing artifact yet.
- 2026-12-19 5B-1 首轮验证：实现已落地（ModelCollaborationSection、共享 test-ids、Settings 导航/搜索、10 语言包、pending E2E spec 与 case-local fixture）。`pnpm typecheck`、`pnpm lint`（0 errors、522 warnings；改动文件无相关 Hooks 诊断）、`pnpm architecture:check --changed`（0 violations）、`pnpm --filter @zcode/desktop typecheck:e2e` 与 CLI bootstrap/core 定向回归（与既有结果一致，未新增失败）通过。`pnpm --filter @zcode/desktop e2e:fixture:check -- --spec ./test/e2e/settings/agent/manual-review/pending/settings-model-collaboration.test.ts` 退出码 1：该脚本仅支持 conversation-session/plugins 分类，拒绝 settings spec（既有工具限制，manifest/fixture 合同已人工核对）。
- 2026-12-19 5B-1 Desktop E2E：Windows 首次尝试因运行 shell 继承 `ELECTRON_RUN_AS_NODE=1` 使 Electron 以 Node 模式退出、WebDriver 报 `session not created: Chrome failed to start: crashed`（0 tests，环境问题；已通过清除该环境变量解决，不改代码）。另首轮构建因本机不完整的 Windows SDK 10.0.26100 失败；随后仅在临时目录使用 C# CMake 包装器经 `$env:CMAKE` 注入 `-DCMAKE_SYSTEM_VERSION=10.0.22621.0`（复用已安装且完整的 10.0.22621 SDK，不改系统 SDK、用户配置或仓库构建脚本）重新构建隔离产物并重跑。
  - 通过 runId `desktop-e2e-20261219145813439-p25616-baa752517af6b6c7`（隔离 HOME、离线 fixture 回放、`ZCODE_E2E_MANUAL_REVIEW=1`）：`exitCode: 0`，SMC01–05 全部 passed（5 passing，0 failed，无重试），耗时 748ms / 4185ms / 2187ms / 448ms / 9811ms。
  - 产物：`packages/desktop/.e2e-artifacts/desktop-e2e-20261219145813439-p25616-baa752517af6b6c7/`（`summary.json`、`summary.md`、`manifest.json`、`lifecycle-events.ndjson`、`test-results.ndjson`、`perf/`、`chromedriver-0-0.log` 及 8 张 `model-collaboration-{1200,390}-zai-{light,dark}-{zh-CN,en-US}.png` 截图）；SMC05 逐项断言控件与说明不横向溢出并调用 `takeScreenshot()` 落盘。已抽查 `model-collaboration-390-zai-dark-zh-CN.png` 与 `model-collaboration-1200-zai-light-en-US.png`，布局/文案正常。日志无外部网络请求记录，运行后无残留 Electron/ChromeDriver 进程。
  - 状态保持 pending 人工评审（spec 仍在 `manual-review/pending/`，未转正）；未提交、未推送；真实手机实机与 5B-2 交互不在本矩阵覆盖范围。
