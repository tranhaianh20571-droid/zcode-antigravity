# 09: Browser Use Profile 开关与文档按需加载

**What to build:** 用一个开关在 baseline 与 compact 两种 Browser Use Profile 之间切换模型看到的技能变体，并把 Playwright、CUA、截图、录屏与 AX 文档改为按需加载；默认仍是 baseline，现有行为零变化。

**Blocked by:** 03 AX 状态读取端到端贯通、08 REPL 预注入浏览器客户端（免 bootstrap）

**Status:** ready-for-agent

- [ ] 开关在 CLI 设计文档中定义用途、优先级、错误行为与测试覆盖
- [ ] 开关能切换技能变体；变体之间不存在同名歧义（不同名称或按路径门控）
- [ ] 两个变体都登记进官方插件必需种子路径与打包资产白名单，插件版本四元组保持一致
- [ ] Playwright、CUA、截图、录屏与 AX 文档改为按需加载，不再整包进入上下文
- [ ] 未识别的取值有明确处理（回退或报错，与设计文档一致）
- [ ] 默认 Profile 仍是 baseline，baseline 行为零变化
- [ ] 技能文本断言重新限定到 baseline 文件，CLI 包内既有测试通过
