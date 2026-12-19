# 01: External Browser Bridge 跨端口段加固

**What to build:** 用户在 Windows + WSL2 mirrored 环境下启动 ZCode 时，External Browser Bridge 能拿到监听端口并被已安装的扩展连上；当所有候选端口都被占用时，日志与设置页状态能给出具体原因，而不是静默失败。已安装扩展的既有连接方式保持可用。

**Blocked by:** None（can start immediately）

**Status:** ready-for-agent

- [ ] 候选端口列表跨多个 4,096 端口段，原始端口段保留在前以兼容已安装扩展
- [ ] 桌面协议模块与扩展 service worker 使用同一份端口列表
- [ ] 绑定失败时记录具体错误码与端口，不再静默吞掉原因
- [ ] 扩展桥真实浏览器验收覆盖：只有非原始端口段可用时，扩展仍能连上并执行命令
- [ ] 升级后既有扩展安装无需重新安装即可继续连接
- [ ] 对应 browser-use 规格的端口与验收章节已先行更新
