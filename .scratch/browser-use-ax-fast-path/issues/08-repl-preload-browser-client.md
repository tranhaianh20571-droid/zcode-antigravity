# 08: REPL 预注入浏览器客户端（免 bootstrap）

**What to build:** 模型不再需要每轮重写 bootstrap 样板代码，浏览器对象在 JavaScript 调用开始时就已就绪；调用内 kernel 重置后仍然可用，历史会话与既有测试不受影响。

**Blocked by:** None（can start immediately）

**Status:** resolved

## Answer

实现（2026-12-19）：

- **触发与加载**：`apps/zcode-cli/packages/node-repl-host/src/server.ts` 的 `createInProcessNodeReplExecutor()`（生产 Worker 分支经 `workerData.browserBroker` 与测试/内嵌路径共用）在 `input.browserBroker` 存在时，先 `loadBrowserClientPreload()`。插件根只从 `ZCODE_PLUGIN_ROOT`（兼容 `CLAUDE_PLUGIN_ROOT`）按调用读取，用 `pathToFileURL(join(root, "scripts", "browser-client.mjs")).href` 运行时计算 URL 后 `await import(url)`，不写静态 import / 字面量 specifier（宿主 bundle 仍不含 browser-client；打包边界守卫通过）。无 broker 的调用不加载产物、不挂 `agent`、不写遥测，行为与改动前一致；browser 文档根也随同一插件根懒解析。
- **挂载同一份 `setupBrowserRuntime`**：导入产物导出的 `setupBrowserRuntime({ globals })`，通过 `NodeReplSession` 新钩子 `onContextCreated(globals)` 挂到模型代码看到的 vm `globalThis` 上（`agent.browsers` 与 `agent.documentation` 就绪）。`activeCall` 先于 session 构造就位，保证初始预注入时 `bridge.assertAvailable()` 通过。预注入失败是增量降级：根/产物缺失记 `unavailable`（`ERR_MODULE_NOT_FOUND`），导入/导出异常或挂载抛错记 `failed`（截断 error），不阻断模型代码执行。既有显式 bootstrap 入口继续导出且幂等兼容。
- **调用内 kernel reset**：`apps/zcode-cli/packages/core/src/repl/node-repl-session.ts` 的 `NodeReplSessionOptions` 新增 `onContextCreated(globals)`；`buildContext()` 每次创建/重建 context（含超时/取消触发 `kernel reset` 的 `buildContext()`）都调用它，`run()` 执行模型代码前 `await` 准备 Promise，reset 路径等待重建 context 的预注入完成后再返回原超时/取消错误（钩子错误不覆盖原错误）。host executor 的 telemetry `applications` 在 reset 后为 2。
- **工具描述与裸引用提醒**：`tool-contract.ts` 改稿：`JS_TOOL_DESCRIPTION` 1113 → 1276 字符，不再无条件要求浏览器调用 “Bootstrap the requested official capability in every call.”，改为“浏览器运行时可用时宿主在调用开始时预置 client 与 `agent`，无需每轮 bootstrap；否则（如 Computer Use）仍每次 bootstrap”，并说明绑定不跨调用；`BARE_REFERENCE_REMINDER` 267 → 418 字符，同步说明宿主预注入与 tab/browser/app 句柄需重新取得。`NODE_REPL_SERVER_INSTRUCTIONS` 不变（529 字符）。文案继续不含任何一方 API 名、bootstrap 函数名、句柄获取代码或 tab 选择步骤。锁定断言同步更新于 `node-repl-host/test/mcp-server.test.ts` 的 “keeps Browser Use and Computer Use usage rules in their skills”。`core/tests/node-repl-tools.test.ts` 只锁 core 内置 js 工具，不含宿主文案断言，运行通过。
- **版本提升**：`NODE_REPL_SERVER_VERSION` 0.7.2 → **0.8.0**，同步五处事实源：`packages/node-repl-host/src/tool-contract.ts`、`packages/node-repl-host/package.json`、`packages/node-repl-host/.zcode-plugin/plugin.json`、`packages/bootstrap/src/app/official-plugin-definitions.ts`、`packages/cli/scripts/sea-official-plugin-assets.mjs`（`serverInfo.version` 由既有测试与 package.json 比对）。
- **预注入耗时单独测量与记录（成本转移，并未消失）**：MCP 结果 `_meta["zcode/nodeReplBrowserPreload"]` 记录 `{ status, durationMs, importMs, setupMs, applications, error? }`（仅带 broker 的调用写入；`toMcpRunResult` 先丢弃模型可写 `responseMeta` 同名键，再写入形状校验后的 `run.browserPreload`；不进入模型可见 content，不改变 isError/图片顺序/V4/UI 投影；属诊断/基准数据，非账本可信事实）。
  - 测量（Windows 11，Node 24.19.0，构建后的 `dist/mcp/server.js` 默认一次性 Worker/调用，假 browserBrokerUpstream 不实际访问，N=12）：宿主预注入总耗时 `durationMs` 中位数 **6.50 ms**（平均 6.53，范围 4.26–9.88）；其中 `importMs` 中位数 **4.96 ms**（范围 3.11–6.05），`setupMs` 中位数 **1.23 ms**（范围 0.85–4.92）；12 次均 `status: "ready"`、`applications: 1`。
  - 对照：旧式 cell 内显式 bootstrap（无 broker，N=12）cell 内 `Date.now()` 中位数 5 ms（平均 7.33，范围 3–28，1ms 精度）；带 broker 预注入 MCP 调用 wall 中位数 140.20 ms vs 无 broker 裸调用 113.21 ms（均含约 100ms Worker 启动抖动，不作预注入口径）；主线程冷 import 中位数 2.53 ms。完整方法与数字见 `docs/browser-use/2026-12-19-repl-browser-client-preload-spec.md` §7。
- **规格先行**：新增 `docs/browser-use/2026-12-19-repl-browser-client-preload-spec.md`（产品规则、状态所有者、接口、事件顺序、PRE-01..11 验收、实测耗时）；更新 `docs/mcp-stateless-node-repl.md` §2/§6/§8 与「浏览器客户端预注入」小节、「裸引用提醒」文案规则；`docs/browser-use/2026-07-13-node-repl-mcp-runtime-spec.md` 加迁移说明；`apps/zcode-cli/docs/design/v2/tool/00-tool-change-chain.md` 新增本轮变更链路条目。`skills/control-browser/SKILL.md` 未改（瘦身属 Ticket 10；现有 bootstrap 因幂等继续可用，`browser-manifest.test.ts` 不受影响）。
- **边界守卫附带修正**：Ticket 03 把 `shared/browser-use` 契约接到受管模块 `shared/browser-ax/contract.ts` 后，node-repl-host 的 shared 输入守卫未同步、基线即失败；`node-repl-host/test/bundle-boundary.test.ts` 现放行 `shared/browser-use/` 与 `shared/browser-ax/`（同属浏览器领域，不引入其他 schema）。另修正 `mcp-server.test.ts` 中 2026-12-17 Zeno 品牌提交遗留的过时断言（ZCode→Zeno agent's privileges），使包内既有测试恢复全绿。

验证（2026-12-19）：

- `pnpm --filter @zcode/node-repl-host test`：**85 passed**（10 files，含新增预注入仅限 broker、缺根 unavailable、失败不阻断、reset 重挂载 applications=2、遥测投影与伪造键丢弃、文案/禁词断言、bundle-smoke 与边界守卫）。
- `pnpm --filter @zcode/core exec vitest run tests/node-repl-session.test.ts tests/node-repl-tools.test.ts`：**40 passed**（2 files；新增 `onContextCreated` 异步等待与 reset 重放回归）。
- `pnpm --filter @zcode/browser-use-plugin exec vitest run test/bundle-boundary.test.ts test/subagent-browser-boundary.test.ts`：**2 passed**；browser-client 产物 81,686 字节 ≤ 150,000。
- `pnpm --dir apps/zcode-cli test:browser-headless`：**4 passed**（真实 Chromium；新增无 bootstrap 直接 `agent.browsers.get('cdp')` 且遥测 ready 用例；既有显式 `browserRuntimeSetupLines()` 用例继续通过，证明幂等兼容）。
- `pnpm --filter @zcode/bootstrap exec vitest run tests/plugins.test.ts -t "keeps every bundled plugin package, manifest, and seed version aligned"`：**1 passed**（0.8.0 五处同步）；`node --test packages/cli/tests/sea-official-plugin-assets.test.mjs`（apps/zcode-cli 下）：**3 passed**。
- 构建/类型：`pnpm --filter @zcode/core build`、`pnpm --filter @zcode/node-repl-host build` 通过（`test:browser-headless` 的 11 包依赖构建也全部通过）。
- `pnpm architecture:check --changed`：**violations 0 / new 0**；`pnpm --filter @zcode/node-repl-host exec oxlint src --no-ignore` 0 errors（2 条既有未用导入 warning），`pnpm --filter @zcode/core exec oxlint src/repl --no-ignore` 0 errors/0 warnings。按协同约束未跑根全量 `pnpm typecheck` / `pnpm lint`（由主流程统一执行）。

- [x] 仅当本次调用带有浏览器 broker 时才预注入
- [x] 采用运行时计算 URL 的动态加载，宿主打包边界守卫保持通过；浏览器客户端产物体积上限不被突破
- [x] 调用内 kernel 重置后重新应用预注入，模型不会看到与错误提示矛盾的缺失对象
- [x] 既有 bootstrap 入口保持幂等兼容，历史会话与既有测试不受影响
- [x] 工具描述文本与裸引用提醒重新措辞，被锁定的断言在同一变更内更新
- [x] 宿主工具契约版本提升，并同步到官方插件定义与打包资产清单
- [x] 预注入耗时被单独测量并记录（成本从模型输出转移到宿主，并未消失）
- [x] CLI 包内既有测试通过
