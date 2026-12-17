# Zeno 品牌重命名、安装目录自动补全与独立便携数据目录 Spec

## 1. 背景与目标

本衍生版此前沿用上游 `ZCode` 的 `productName`、`appId`（`dev.zcode.app`）及默认数据目录（`~/.zcode` 与 `%APPDATA%\ZCode`），导致：
1. 安装新包时被 NSIS 视为官方闭源 ZCode 的同应用升级，直接覆盖卸载用户的闭源 ZCode；
2. 两个同 AUMID 的快捷方式冲突导致 Windows 任务栏显示白纸图标；
3. 自动读取并混用闭源 ZCode 位于 C 盘的 11+ GB 历史数据与 Electron 缓存；
4. 安装向导选择目标盘（如 `D:\`）时缺乏明确的 `\Zeno` 子目录与同目录独立数据存储机制。

本 Spec 确立产品独立身份 **Zeno**、Windows 安装目录自动补全 `\Zeno`，以及位于安装目录内部的独立便携数据根目录策略。

## 2. 产品规则

1. **独立产品身份与图标（Zeno）**
   - 生产身份：`productName: "Zeno"`、`appId: "dev.zeno.app"`、可执行文件 `Zeno.exe`（Windows）/ `Zeno.app`（macOS）/ `zeno`（Linux）、安装包文件名 `Zeno-<version>-win-<arch>.exe`。
   - Preview 身份：`productName: "Zeno Preview"`、`appId: "dev.zeno.app.preview"`、`linuxExecutableName: "zeno-preview"`。
   - 开发态：`runtimeApplicationName: "Zeno Dev"`、独立 Windows AUMID `dev.zeno.app.development`。
   - 独立安装清单：安装包 manifest 文件名改为 `.zeno-install-manifest`，不再识别或卸载原闭源 `dev.zcode.app` 安装。
   - **官方登录兼容**。保留 BigModel 和 Z.ai 各自的 OAuth 客户端 ID、服务地址、共同的 `zcode://oauth/callback` 回调与系统协议注册。BigModel 默认使用 `appId: "zcode"`，Z.ai 使用自己的客户端 ID。保留第三方供应商图标 `logo-zai.svg`。
   - **全套 Zeno 图标**：基于用户提供的 `zeno-v3-obsidian-glint.png` 去除外圈纯白背景为 RGBA 透明底，派生多尺寸 `.ico` / `.icns` / PNG 替换打包图标与网站 favicon，并生成轻量压缩 PNG（`128x128`）替换应用内标题栏左上角、启动页、欢迎页、Web 登录页等品牌图标，以及将 `ZCodeWordmarkLogo` 替换为 `Zeno` 文字标；Windows 窗口图标优先使用多分辨率 `.ico`。
   - **文案与 AI 提示词**：10 个语言包中面向用户的 `ZCode`/`Z-Code` 统一改为 `Zeno`（保留外部官方 URL）；CLI 与 Antigravity 宿主系统提示词及 ACP `clientInfo.name` 统一声明为 `Zeno` / `"zeno"`。
2. **NSIS 安装引导自动追加 `\Zeno`（单步选目录，不增设独立数据盘向导页）**
   - 用户在安装向导目录选择页选择任意目录（例如 `D:\` 或 `D:\Apps`）时：
     - 若路径末尾不是 `\Zeno`（大小写不敏感），自动补全为 `<selected>\Zeno`（如 `D:\Zeno`、`D:\Apps\Zeno`）；
     - 若用户已选中以 `\Zeno` 结尾的目录（如 `D:\Zeno`），不再重复追加成 `D:\Zeno\Zeno`。
   - 不额外增加数据盘引导页；数据默认直接创建在所选安装目录下的 `data\` 子目录（如 `D:\Zeno\data\`）。
   - 升级/覆盖安装采用 `.zeno-install-manifest` 白名单精确清理：仅删除清单记录的程序文件，**完整保留安装目录下的 `data\` 用户数据目录**；同时放行 Zeno 自有 `data\` 目录，不被旧版阻断页误拦截。
3. **独立便携数据目录（默认 `<installDir>\data`，只读目录回退 `~/.zeno`）**
   - 彻底脱离官方闭源 ZCode 的 `~/.zcode` 与 `%APPDATA%\ZCode`，**绝不自动迁移或读写闭源 ZCode 的旧数据**。
   - 打包态桌面应用（`app.isPackaged === true`）启动极早期（在读取任何设置或初始化日志/凭据之前）按以下优先级解析数据根：
     1. 显式环境变量覆盖（`ZCODE_DATA_BASE_DIR` / `ZCODE_DESKTOP_HOME_DIR` / `ZCODE_DESKTOP_USER_DATA_DIR`，供 E2E 与高级用户使用）；
     2. 便携模式（默认首选）：`<installDir>\data`（Windows 为 `dirname(process.execPath)\data`，如 `D:\Zeno\data`）：
        - 启动时做轻量可写探针（确保目录可创建且可读写删除临时探针文件）；
        - 可写时：
          - 业务数据基目录 `dataBaseDir = <installDir>\data`（设置、凭据、会话库 `cli\db\db.sqlite`、日志、Antigravity 运行时/账号、`claude-mem` 均收拢在 `<installDir>\data\.zcode\` 下）；
          - Electron 浏览器与窗口数据 `userData = <installDir>\data\electron`、`sessionData = <installDir>\data\electron\session`。
     3. 受保护目录安全回退（例如用户安装到 `C:\Program Files\Zeno` 且无普通用户写权限）：
        - `dataBaseDir = join(realHomeDir, ".zeno")`（业务数据在 `<realHomeDir>/.zeno/.zcode`，绝不回退到 `~/.zcode`）；
        - `userData = join(app.getPath("appData"), "Zeno")`（`%APPDATA%\Zeno`，绝不回退到 `%APPDATA%\ZCode`）。
   - 开发态（`app.isPackaged === false`）无显式环境变量时，默认使用独立开发目录 `join(realHomeDir, ".zeno-dev")` 与 `%APPDATA%\Zeno Dev`，避免开发调试污染原闭源 ZCode 数据。
   - 透传一致性：Main 进程将解析好的 `ZCODE_DATA_BASE_DIR`、`ZCODE_HOME`、`ZCODE_STORAGE_DIR`、`ZCODE_DESKTOP_HOME_DIR` 统一注入给 Host、Scheduler、Extension Host、内置 Agent CLI、Antigravity 与 `claude-mem`；CLI 内部存储路径（`session-store`、`logging`、`runner-debug`、`memory-diagnostics`、`workflow`）统一优先遵循 `ZCODE_HOME` / `ZCODE_STORAGE_DIR` / `ZCODE_DATA_BASE_DIR`，而保持操作系统真实的 `HOME`/`USERPROFILE` 不变（确保 `.gitconfig`、`.ssh` 等开发者配置照常生效）。

## 3. 路径解析与数据流图

```text
Zeno.exe 启动 (Main 最早期 bootstrap)
  │
  ├─ 显式 env 覆盖? ──是──▶ 使用显式路径 (E2E / 高级用户)
  │
  ├─ 打包态且 <installDir>\data 可写? (如 D:\Zeno\data)
  │    ├─ 是 ──▶ baseDir  = D:\Zeno\data
  │    │        zcodeHome = D:\Zeno\data\.zcode  (设置/凭据/SQLite/Antigravity/claude-mem)
  │    │        userData  = D:\Zeno\data\electron (Electron 缓存/Cookie/Session)
  │    │
  │    └─ 否 (如 C:\Program Files\Zeno 只读)
  │         ──▶ baseDir  = C:\Users\<user>\.zeno
  │             zcodeHome = C:\Users\<user>\.zeno\.zcode
  │             userData  = %APPDATA%\Zeno
  │
  └─ 透传 ZCODE_DATA_BASE_DIR + ZCODE_HOME + ZCODE_STORAGE_DIR + ZCODE_DESKTOP_HOME_DIR
       ──▶ Host / CLI / Antigravity / claude-mem (全程零访问 ~/.zcode)
```

## 4. 验收场景

1. 构建配置产物名与身份解析返回 `productName = "Zeno"`、`appId = "dev.zeno.app"`、Windows 产物名为 `Zeno-<version>-win-x64.exe`。
2. NSIS 安装向导选择 `D:\` 或 `D:\Apps` 时，安装路径自动补全为 `D:\Zeno` / `D:\Apps\Zeno`；已以 `\Zeno` 结尾时不重复拼接；安装目录内存在 `data\` 时不触发阻断且升级覆盖保留 `data\`。
3. 便携路径解析器在可写安装目录（如模拟 `D:\Zeno`）下将 `dataBaseDir`、`zcodeHome`、`userData` 全部定位到 `D:\Zeno\data` 内；在只读目录回退到 `<home>/.zeno` 与 `<appData>/Zeno`，绝不访问 `<home>/.zcode`。
4. CLI 路径工具在注入 `ZCODE_DATA_BASE_DIR` / `ZCODE_HOME` / `ZCODE_STORAGE_DIR` 后，会话数据库、日志、调试落盘均落在指定目录内。
5. 主进程先确定启动设置所在的固定目录，再读取其中的业务目录选择。手动切换业务目录并重启后，设置服务仍从原位置读取选择，Host 和 CLI 使用选中的业务根。显式环境覆盖优先。
6. 在真实用户目录和 Zeno 业务根分别放置不同的用户指令、技能和配置。桌面设置、同步、诊断与内置 CLI 仅使用 Zeno 根下的用户级 `.zcode` 文件。即使新目录为空也不读取旧版同名文件。项目配置、第三方 `.agents` 目录、显式自定义路径和独立 CLI 未注入数据根时的行为保持不变。
