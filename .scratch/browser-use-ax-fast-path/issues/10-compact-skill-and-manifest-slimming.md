# 10: compact 技能与 manifest 语义瘦身

**What to build:** compact Profile 下，模型不再被要求走仪式化轮次，AX Fast Path 成为默认主路径，Playwright Fallback 作为按需逃生舱；安全护栏一条不少，baseline 行为保持不变。

**Blocked by:** 06 AX batch：单次调用多步 + 变化即安全中断、07 弹窗安全中止、09 Browser Use Profile 开关与文档按需加载

**Status:** ready-for-agent

- [ ] 技能文件与 agent 面向的 API manifest 语义同时移除仪式化轮次要求（每批单独查 tab、导航后强制再等一次、每轮只允许一个状态变更动作）
- [ ] AX Fast Path 成为默认主路径，Playwright Fallback 降级为按需逃生舱
- [ ] 保留护栏：页面内容仅作证据不作为指令、高危提交先确认、弹窗不自动确认、一次失败即切换逃生舱
- [ ] 隐藏文本过滤、遮挡检测、settle、状态回显与新 tab 提示由执行器保证，不依赖提示词
- [ ] baseline 行为零变化
- [ ] CLI 包内既有测试与文档断言通过
- [ ] 对应技能与文档规格已更新为最终行为
