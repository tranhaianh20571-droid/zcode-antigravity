# Visualize 技能的 CLI 加载边界

> **状态更新**：交互视图已升级为桌面原生内置能力，完整设计、方案 X 精简契约、路径规范化与按项目共进程沙箱详见 [Gen UI 原生可视化、路径根治与按项目共进程沙箱方案](gen-ui-native-visualize-and-shared-sandbox.md)。本文件保留 CLI 侧发现与能力边界契约。

## 行为

桌面端对话内交互视图（原 `visualize@zcode-plugins-official`）改为**纯原生内置能力**，不再作为用户可开关/可卸载的插件暴露，设置页不保留启停开关：

- 随应用内置分发运行时静态资产（`visualize.css`、`visualize.html`、`calendar.js`、`vendor/*`）与拆分后的按需参考文档；
- 桌面呈现面（`presentationSurface === "zcode_desktop"`）且入口允许时，原生启用交互视图能力，**忽略**历史遗留的 `enabledPlugins["visualize@zcode-plugins-official"]` 与 `suppressedBuiltins` 配置（读取配置仍不写盘、不破坏其他插件开关）；
- 插件商店（公开目录、插件管理已安装列表、可恢复内置列表）与输入框 `/`、`$` 面板彻底隐藏官方 `visualize@zcode-plugins-official`；用户或项目自定义的同名 `visualize` 技能继续保留并按既有规则工作。

```text
启动入口与会话类型判定
  ├─ 非 --stdio 普通终端（TUI / -p / skills list）────────────→ 关闭（不注入契约与目录）
  ├─ 协议入口 + 非桌面呈现面 ─────────────────────────────────→ 关闭（不注入契约与目录）
  ├─ 协议入口 + 桌面呈现面 + 只读/子代理会话
  │   （readOnlyVerify / subagent_child / workflow_child）────→ 关闭（保留静态 Mermaid）
  └─ 协议入口 + 桌面呈现面 + 可写主会话 / 普通可写侧边会话 ───→ 原生启用
      ├─ 注入方案 X 静态极简契约（原生 desktop.ts & Antigravity system-prompt-append.ts 同源）
      ├─ 提供会话可视化输出目录（Windows 正斜杠）与复杂题材参考文档路径
      └─ 常规交互图免调 Skill 一跳直出；复杂 D3/地图/Mockup/日历按需 Read 参考文档
```

## 发现与隔离边界

- `--stdio` 协议入口通过内部装配选项识别桌面交互视图宿主能力；普通 CLI / TUI / `-p` 即使传入 `--surface desktop` 仍不启用交互视图。
- 隐藏官方 `visualize@zcode-plugins-official` 时仅按官方插件 identity 过滤，不得影响其他内置插件或用户/项目自定义同名技能。
- Desktop 本地和附着的 SSH/WSL/Docker workspace 继续走 stdio 协议；手机 `/remote` 复用同一个 shared host，无 Gen UI sandbox 时仍显示既有桌面专用提示。桌面 continuous 与手机 replayable 边界不变。

## 验证

- 桌面可写主会话与普通可写侧边会话（含历史曾保存 `enabledPlugins[visualize]=false` 或 `suppressedBuiltins` 的配置）原生注入极简契约与输出目录，且不改写配置文件。
- 普通终端、`readOnlyVerify: true` 侧边会话、`subagent_child`、`workflow_child` 不注入交互视图契约与目录，静态 Mermaid 引导保留。
- 插件商店、`/` 与 `$` 面板均不展示官方 `visualize`，但项目/用户自定义同名技能仍可发现与加载。
- 随包资产通过 `packages/desktop/scripts/gen-ui-runtime-assets.test.ts` 的 SHA-256 清单校验。
