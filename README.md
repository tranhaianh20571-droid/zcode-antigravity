# ZCode Antigravity

<div align="center">
  <img src="public/logo/icons/1024x1024.png" alt="ZCode Antigravity" width="128" height="128" />
</div>

<p align="center">
  <strong>基于 ZCode v4.2.0 开源扩展：安全接入 Google Antigravity ACP 多账号引擎与统一 <code>claude-mem</code> 长期记忆系统</strong>
</p>

<p align="center">
  简体中文 | <a href="README.en.md">English</a>
</p>

---

## 项目简介

**ZCode Antigravity** 是基于 [zai-org/ZCode](https://github.com/zai-org/ZCode)（`v4.2.0`，Apache-2.0）构建的开源增强版 AI 编程工作台，完整保留 ZCode 桌面端（Electron）、Web 与 CLI/TUI 架构，并原生深度融合 **Google Antigravity ACP（`agy acp`）** 与 **`claude-mem`** 统一长期记忆后端。

### 核心能力

1. **安全接入 Antigravity ACP & 隔离多账号登录**
   - 官方二进制发现与 SHA-512 校验，要求 `agy >= 1.5.1`，诚实申报 `clientInfo: "zcode"`，不做任何客户端伪装。
   - 多账号按 SHA-256 哈希目录完全隔离（支持 Personal OAuth、Business/Workspace OAuth、Gemini API Key、Agent Platform 四种认证），API Key 统一经 ZCode 加密凭据服务存储，绝不明文落盘。
   - 节流配额探测（`>= 5` 分钟冷却 + 临时 `HOME` 隔离）与单账号独立登出；403 `VALIDATION_REQUIRED` 与 429 `QUOTA_EXHAUSTED` 明确显性透出、严禁静默重试。
   - 桌面端 **设置 → 模型供应商** 内置 **Antigravity 多账号管理** 面板，登录后自动拉取模型与思考档位并同步到模型选择器。

2. **同会话无感切模型 & 全协议防思维链污染**
   - 同账号切模型/思考档位原地调用 `session/set_config_option`，不重启进程、不丢会话。
   - 原生模型 ↔ Antigravity 或多 Antigravity 账号互切时，以 ZCode SQLite 为唯一规范真源，按 16K Token / 64KB 预算确定性拼装 Handoff，回到同账号时通过 `session/resume` + 增量 Delta Handoff 续接（绝不使用会重放旧工具调用的 `session/load`）。
   - 编辑、重试、撤回（支持 `keptMessageIds` 精确分支判定）、`/compact` 与签名损坏时精准作废失效绑定。
   - 全 4 类原生协议（Anthropic、OpenAI、Google、OpenAI-Compatible）统一剥离跨模型历史思维块，中转站/异构模型互切同样干净安全。

3. **ZCode 宿主环境融合、内置 Browser/CUA 护栏与轻量直出 `zcode-host` MCP**
   - 严格隔离宿主 `~/.gemini/config/`，通过官方 `_meta.antigravity.systemPrompt.append` 注入 ZCode 宿主上下文，并封禁 Antigravity 自带 Browser/CUA 工具与子代理，避免误调外部环境。
   - 按需向 `agy >= 1.5.26` 注入精简直出（`eagerMcpServers`）的本地 `zcode-host` MCP：按插件开关动态暴露 ZCode 内置浏览器（IAB）与 CUA 透传，并提供单条响应 `<= 8 KB` 的 Handoff 被省略历史分页回读工具。
   - 严禁向 Antigravity 暴露 ZCode 子代理与动态工作流工具，避免双编排冲突。

4. **原生 Antigravity 子代理可视化 & 运行中 Prompt Steering**
   - 只读监听并投影 Antigravity 原生子代理与 Swarm 轨迹（256 KB/子代理预算，符号链接安全检查），在 ZCode 侧栏实时查看只读子代理卡片与时间线。
   - 支持后台子代理运行期间保活延迟结算，以及 `agy >= 1.5.0` 的运行中 Prompt Steering 无打断插话转向。

5. **ZCode 插件、Skills、Commands、MCP、UI 插件与 Hooks 全自动同步**
   - **Skills / Commands / Agents**：声明式 `skills.json` 直指目录（无 frontmatter 技能与插件命令自动生成轻量包装 Shim），CLI `/command` 优先展开，插件 `agents/*.md` 自动映射工具名。
   - **普通 MCP & 旧版 SSE**：普通 `stdio`/`http` MCP 经变量替换与工作区信任校验后直连透传；旧版 HTTP+SSE MCP 自动由带每实例 Bearer Token 鉴权的本地回环桥转为 Streamable HTTP。
   - **UI 插件自动代理（零硬编码）**：纯协议识别声明 `ui.surfaces` 或返回 `_meta.ui` 的插件，自动经单进程回环 MCP Proxy 代理到 ZCode 共享面板通道，支持 `updateModelContext`、`callServerTool` 与 `sampling`。
   - **Hooks 全自动安装桥**：`SessionStart`/`UserPromptSubmit`/`PermissionRequest`/`Stop` 直接运行在 ZCode 原生 Hook Runner；工具级 Hook 遵循原生优先 + 精确工具 matcher 低延迟回环 Shim，完整执行 Workspace Hook Trust 与 `onError: "deny"`，并在设置页提供 Hook 兼容性体检徽标。

6. **统一 `claude-mem` 长期记忆与三态极简设置页**
   - 以进程内原生直连本地 Worker HTTP API 的方式接入 `claude-mem`，自动完成会话上下文注入、事件捕获与 5 个记忆工具调用；不再向 CLI 或 Antigravity 配置写入任何外部 `claude-mem` Hook/MCP 条目，并自动清理历史残留（保留其他用户 Hook、内建护栏与插件）。
   - 配置与 SQLite 数据库完全隔离在 `~/.zcode/claude-mem/`，默认 Worker 端口为 `37877`，不读写外部 Claude Code 的 `~/.claude-mem/`；启用时自动关闭 ZCode 原生重复提取，统一 ZCode 原生与 Antigravity 会话的时间线。
   - 默认使用中文提炼模式 `code--zh`，并默认开启高价值治理：近重复合并、ACT-R 遗忘曲线重排（`alpha=0.5`）、原始工具 I/O 30 天保留期、跳过只读工具与子代理观察，同时保留 Git 分支隔离、原话溯源与对话信号观察。
   - 防泄漏治理：默认 `CLAUDE_MEM_IDLE_EXIT_SEC=900`（空闲 15 分钟自动退出 Worker）；Windows 下检测到 Bun `< 1.4.5` 时会在记忆设置页展示轻量提示，请运行 `bun upgrade` 升级至 `>= 1.4.5`。
   - 三态极简设置页：`unconfigured` 引导复用 ZCode 已配置模型一键安装启用，`ready` 后引导卡片彻底从页面移除，仅保留顶部主开关、右上角设置抽屉与全屏项目记忆浏览/搜索/删除，`degraded` 仅展示单行恢复告警条；Bun 低版本告警不会把已配置用户推回引导向导。
   - 设置抽屉提供三个默认关闭的开关：**本地语义检索（SQLite 多语言向量，无需 Chroma）**（首次开启下载约 200 MB 多语言向量模型）、**敏感信息自动脱敏**，以及**规则智能注入（My Rules）**（关闭时仅文件模式 `file`，开启后按需 `smart` 注入）。Observer 模型选择器与后端解析均显式排除 `antigravity-acp` 账号，Antigravity 账号绝不会被用作后台记忆总结模型。

---

## 快速开始

### 方式一：直接安装 Windows 安装包（推荐）

前往本仓库的 **[GitHub Releases](https://github.com/tranhaianh20571-droid/zcode-antigravity/releases)** 下载最新的 Windows x64 安装包（`ZCode Setup *.exe`），双击安装即可使用。

> 首次安装提示：开源社区自构建安装包未包含商业代码签名证书，Windows SmartScreen 弹窗时点击「更多信息 → 仍要运行」即可。

#### 使用 Antigravity 多账号
1. 打开桌面端 **设置 → 模型供应商**，滚动到底部 **Antigravity 账号** 区域。
2. 选择认证方式（个人 Google OAuth / 企业 Workspace OAuth / Gemini API Key / Agent Platform），填写账号标识并完成登录（如本机尚未安装 `agy`，ZCode 会按官方渠道校验 SHA-512 自动引导准备运行时）。
3. 登录成功后模型列表会自动刷新，在对话输入框的模型选择器中即可直接选用该账号下的模型，并随时在同会话中与其他模型自由切换。

#### 启用统一 `claude-mem` 长期记忆
1. 打开 **设置 → 记忆**。
2. 在引导卡片中直接选择一个你在 ZCode 中已配置好的模型（Antigravity 账号不会出现在可选列表中），点击 **一键安装并启用**。
3. 就绪后引导卡片自动消失，ZCode 原生对话与 Antigravity 对话将自动共享同一套长期记忆库；设置抽屉中的「本地语义检索」「敏感信息自动脱敏」「规则智能注入」三个开关默认关闭，可按需开启。
4. 如使用 Windows 且 Bun 版本低于 `1.4.5`，请按记忆设置页提示运行 `bun upgrade` 升级，避免常驻 Worker 的原生内存泄漏。

---

### 方式二：从源码开发与构建

#### 环境要求
- Git
- Node.js **24.14.0+**（建议 24 LTS，参考 [mise.toml](mise.toml)）
- pnpm **10.33.2**
- 打包 Windows `.exe` 时需安装 **CMake** 与 **Visual Studio 2022 Build Tools（C++ 桌面开发）**

#### 安装依赖与启动开发版

```bash
git clone https://github.com/tranhaianh20571-droid/zcode-antigravity.git
cd zcode-antigravity

# 初始化依赖、桌面运行资源与基础构建
pnpm bootstrap

# 启动桌面开发版
pnpm dev:desktop
```

#### 构建 Windows x64 `.exe` 安装包

```bash
# PowerShell
$env:ZCODE_ENV = "production"
pnpm bundle:desktop -- --os win --arch x64
```

构建完成后，生产安装包（`ZCode-4.2.0-win-x64.exe`）输出在 `packages/desktop/dist/` 目录。

#### 运行检查与测试

```bash
# 全仓类型检查（Windows 建议提高 Node 堆上限）
NODE_OPTIONS="--max-old-space-size=4096" pnpm typecheck

# 双端 Lint 与架构门禁
pnpm lint
pnpm --dir apps/zcode-cli lint
pnpm architecture:check -- --changed
pnpm run test:architecture

# Antigravity & claude-mem 单元测试与 V4 集成测试
pnpm --dir apps/zcode-cli/packages/adapters exec vitest run \
  tests/antigravity-runtime-auth.test.ts \
  tests/cross-model-reasoning-strip.test.ts

pnpm --dir apps/zcode-cli/packages/bootstrap exec vitest run --fileParallelism=false \
  tests/antigravity-acp-v4-turn.test.ts \
  tests/antigravity-model-switch-handoff.test.ts \
  tests/antigravity-host-env-guardrails.test.ts \
  tests/antigravity-zcode-host-mcp.test.ts \
  tests/antigravity-subagents-steering.test.ts \
  tests/antigravity-skills-mcp-sync.test.ts \
  tests/antigravity-ui-plugin-auto-proxy.test.ts \
  tests/antigravity-hooks-bridge.test.ts \
  tests/claude-mem-unified-memory.test.ts
```

---

## 架构概览

```text
ZCode Desktop / Web / Mobile (V4 ProductProjection)
        │  ZCode Protocol v4 + Reverse RPC (Permission / UserInput / IAB / CUA / PluginUI)
        ▼
apps/zcode-cli (唯一规范真源: db.sqlite / NodePluginAdapter / InMemoryHookRunner)
 ├── Native LLM Turn ──── AiSdkModelExecution (GLM / Claude / OpenAI / Gemini API + 跨模型思维块剥离)
 └── Antigravity Turn ─── AntigravityAcpTurnExecutor
                            ├── ZCodeToAntigravitySyncBridge (skills.json / MCP / Native-first Hooks)
                            ├── Local Hook Bridge HTTP Server (精确 matcher 回调 ZCode Hook Runner)
                            ├── Slim zcode-host Eager MCP + Protocol-driven UI Plugin MCP Proxy
                            ├── AntigravityChildWorkWatcher (只读子代理轨迹投影 + Prompt Steering)
                            └── stdio JSON-RPC ──▶ `agy acp --gemini-dir <isolated-profile>`
```

### 主要目录

| 目录 | 职责 |
| --- | --- |
| `packages/provider` / `packages/provider-node` | Provider 配置模型与 Antigravity 运行时发现、多账号认证、模型/配额探测 |
| `packages/services` | 宿主核心服务（含 `AntigravityAccountService`、`ClaudeMemService` 等） |
| `packages/ui` | 共享 React UI（含 `AntigravityAccountsSection`、`ClaudeMemSettingsView`、`HookCompatibilityBadge`、`SubagentSessionSidePane`） |
| `packages/desktop` | Electron Main、Host、Renderer 与 Windows/macOS/Linux 安装包构建 |
| `apps/zcode-cli/packages/adapters/src/antigravity` | Antigravity ACP 进程管理、事件翻译、Handoff、护栏、同步桥、UI 插件代理、Hook 桥与 `zcode-host` MCP |
| `apps/zcode-cli/packages/core` | 会话控制、外部执行器并行分派、生命周期 Hooks、Rewind/Compact 绑定失效 |

---

## 致谢、许可与声明

- 本项目基于 [zai-org/ZCode](https://github.com/zai-org/ZCode)（`v4.2.0`）二次开发，延续 **Apache License 2.0** 开源协议，详见 [LICENSE](LICENSE)。
- 原始项目声明、第三方组件许可与安全边界说明完整保留于 [NOTICE.md](NOTICE.md) 及 [third-party/README.md](third-party/README.md)。
- 本项目为社区开源项目，与 Google / Antigravity 或 Zhipu / Z.ai 官方无隶属关系；使用 Antigravity 与第三方模型服务时请遵守各自的服务条款。
