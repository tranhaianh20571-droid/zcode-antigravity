# 文件关联应用

系统关联是唯一事实源。模块只接受本机真实文件；目录、远端身份和错误路径失败关闭。
查询不写入系统状态；默认标记来自系统，不从顺序推断。不透明应用 ID 不包含命令，打开时再次查询并匹配。
原生适配负责查询和启动；Windows 原生查询批量解析资源路径与带符号索引并返回有界 PNG，失败显式返回无图，不使用普通 EXE 文件图标冒充应用资源。macOS/Linux 仍由 IPC 调用方注入现有应用图标能力。图标失败不隐藏有效应用。
不会创建 session、Host 或 Agent。

每次调用不绑定工作区、文件内容或安装状态快照；macOS/Linux 不持久缓存。Windows 由模块持有有界性能缓存与顺序偏好，且不污染系统状态：

- 按规范化扩展名（无后缀按文件名）缓存查询结果：硬 TTL 5 分钟、超过 30 秒后台静默 SWR 刷新、空结果不缓存、128 项 LRU、并发按扩展名 single-flight。
- 按图标身份（含 WPS 套件入口路径）跨扩展名缓存已校验 PNG `iconDataUrl`（256 项 LRU）；查询时把已缓存图标身份传原生侧跳过重复抽取。
- Windows 打开成功后记录按扩展名的 MRU（`extKey -> appIdentity`），由组合根注入的 JSON 文件路径异步读取、原子写入、最多 64 个扩展名，损坏/读写异常静默容错；MRU 只参与排序，不影响默认判定。应用卸载或不在当前关联时自动忽略。
- 打开返回 `application_not_available` 时立即清除该扩展名缓存。
- 排序固定为：系统有效默认 > 本扩展名 MRU（非默认且在列表内）> 系统关联中命中的本机已安装代码编辑器 > 系统原始枚举顺序。编辑器路径集合与当前 ZCode 可执行路径由组合根注入；只提权已出现在本次关联结果中的候选，不把未关联编辑器加入列表；过滤匹配当前进程路径的候选。绝不伪造默认应用。
- Windows 打开在纯 Node 完成本机目标校验与可执行类后缀确认后，可由原生适配的 `openById` 在单次 helper 进程调用内重新枚举关联，按与查询一致的稳定身份、去重和公开 application ID 规则定位 handler 并 Invoke；helper 不存在时自动降级既有 PowerShell 链路。helper 为按需拉起、用完即退，不存在常驻进程。

原生 Windows 关联查询使用构建期预编译的 `zcode-file-open-apps-helper.exe`，支持跳过已缓存图标身份，并为 `GetName()` 返回裸名称的 handler 补充只读 `executablePath`（不改变 key、identity、application ID 或启动方式）。共享 WPS 启动器的 suite AppID 与当前 ProgID 分开保留；所有格式统一使用该 AppID 在 AppsFolder 登记的真实套件入口图标，保留独立 icon identity，不能回退 Writer 图标。名称与 public launch ID 不变，其它应用取图优先级不变。

经系统关联打开会执行文件的组合（当前平台的可执行类后缀，或 macOS 终端/脚本类应用）在启动前由注入的确认器询问用户；取消返回 `{ success: true, cancelled: true }`，不算失败。默认打开入口复用同一判定，规则见 `docs/file-preview-open-apps.md`。
