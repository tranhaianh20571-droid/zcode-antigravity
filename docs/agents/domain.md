# 领域文档

Engineering skills 探索本仓库时，如何消费 domain documentation。

## 布局：single-context

本仓库采用 single-context 布局：根目录一个 `GLOSSARY.md` + `docs/adr/`。虽然这是 pnpm monorepo，但领域词汇没有按包拆分成多个 context；少数包内另有自己的 glossary，按需读取即可。

```
/
├── GLOSSARY.md          ← 领域词汇表（含原 CONTEXT.md 的插件商店词汇与 Browser Control 词汇）
├── docs/adr/            ← 系统级决策
├── docs/electron/docs/glossary.md        ← Electron 主进程/宿主域词汇
├── docs/off-peak-task/glossary.md        ← 离峰任务域词汇
└── packages/*/
```

## 探索前先读取这些

- 根目录 **`GLOSSARY.md`**：插件商店与浏览器控制等领域术语的裁决来源。改动相关 UI 或浏览器自动化模块前必读。
- 根目录 **`DESIGN.md`**：UI 设计规范（颜色、层级、尺寸、字体、圆角、组件复用、响应式、主题、国际化）。
- **`docs/adr/`**：读取与即将处理区域相关的 ADRs（涵盖插件商店、发布打包与 Browser Use 决策）。
- 触及 Electron 主进程/宿主时读 `docs/electron/docs/glossary.md`；触及离峰任务时读 `docs/off-peak-task/glossary.md`。
- `CONTEXT.md` 已合并进 `GLOSSARY.md`，不要按旧名查找。

## 使用 glossary 的词汇

当输出命名某个 domain concept 时（issue title、refactor proposal、hypothesis、test name），使用 `GLOSSARY.md` 中定义的 term，不要漂移到 glossary 明确标注 `_Avoid_` 的 synonyms。

需要的概念还不在 glossary 中，是信号：要么正在发明项目没有使用的语言（重新考虑），要么确实存在缺口（为 `/domain-modeling` 记录）。

## 标记 ADR 冲突

输出与现有 ADR 矛盾时明确指出，而不是静默覆盖：

> _Contradicts ADR-0002 (plugin store style deviation), but worth reopening because…_
