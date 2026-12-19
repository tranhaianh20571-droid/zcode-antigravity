# 03: AX 状态读取端到端贯通

**What to build:** 模型可以通过 AX Fast Path 读取精简页面状态（节点标识、角色、名称、值、新增标记、标题/URL/弹窗/加载态），并且这条路径在 CLI headless 真实链路上端到端可用——从协议、纯 CDP 核心到模型可见的成员声明全部打通。

**Blocked by:** None（can start immediately）

**Status:** ready-for-agent

- [ ] 共享命令契约新增 ax 方法（方法枚举、判别联合分支、可选 tabId），四处解析边界与 CLI 契约镜像保持一致
- [ ] 纯 CDP AX 核心不依赖 Electron，只依赖"发送 CDP 命令（可带会话 ID）"这一个最小接缝
- [ ] 状态输出过滤假隐藏文本与隐藏文件输入框；超长时保留头部与尾部
- [ ] 密码类字段的值不进入状态输出与日志
- [ ] 核心在单条命令内自建并自销所需 CDP 域与子目标会话，不假设跨命令保留 CDP 状态
- [ ] CLI headless 后端显式实现该方法，不再静默降级为不支持
- [ ] agent 面向的 API manifest 与回退 manifest 声明该成员并提升版本，模型侧可见
- [ ] 副作用分类在五处清单中给出一致结论
- [ ] CLI 无头浏览器端到端测试覆盖状态读取
- [ ] 对应命令协议、客户端库与 CLI headless backend 规格章节已先行更新
