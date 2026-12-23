# Visualize 技能的 CLI 加载边界

## 行为

内置 `visualize@zcode-plugins-official` 提供对话内交互视图，普通终端没有对应宿主。
插件随产品内置，默认启用。CLI 官方插件定义与 Settings 的默认启用集合保持一致。
用户或项目保存的开关优先于默认值，按已有配置优先级合并。旧版自动关闭和用户手动关闭
留下的 `false` 无法区分，均保留。读取配置不再重置旧值或写入迁移标记，旧标记不影响解析。

```text
配置层合并 → 插件发现（显式开关优先，否则用内置默认值）
           ├─ 协议入口 → 技能目录 → 模型按需加载正文
           └─ Desktop 且协议入口、技能和插件启用、宿主提供目录 → 注入交互视图提示
```

非 `--stdio` 入口（TUI、`-p` / `--prompt` / `--target`、`skills list/inspect`）默认不注入
该插件的技能根，模型可用技能目录和 Skill 正文加载使用同一份发现结果。
即使 `-p` 使用 `--surface desktop` 模拟呈现面，也不自动启用该技能。

`--stdio` 协议入口在创建 App 和扫描草稿技能目录时显式传入 `includeVisualize: true`。
这是 bootstrap 内部装配选项，不是用户配置、环境变量或协议请求字段；缺省为关闭。
它与 Desktop context 的 presentation surface 灰度独立，只允许协议端加载已启用的插件，不自动开启插件。
用户禁用插件、禁用技能或卸载内置插件后仍然不可加载，不允许该选项覆盖用户配置。

## 单一发现链路

```text
普通 CLI ── includeVisualize 缺省 ──┐
                                    ├─ 官方插件技能根过滤 → 技能发现 / Skill 加载
协议宿主 ─ includeVisualize=true ───┘                       ├─ 主会话目录
                                                           └─ workflow child 继承
协议草稿目录 ─ includeVisualize=true → 同一过滤规则 → 引用目录
```

只按官方插件 identity 过滤，保留其他插件和用户/项目自定义的同名技能。
插件市场目录、缓存 seed、安装记录不变；`plugins list` 仍可管理该插件。
过滤在 App 启动解析插件技能根时完成，主会话与 workflow child 使用同一份结果；
普通 subagent 继续继承父会话技能端口。恢复会话同样按当前启动入口重新装配。

Desktop 本地和附着的 SSH/WSL/Docker workspace 继续走 stdio 协议；手机 `/remote`
复用同一个 shared host。此变更不改 workspace identity、owner/lease、队列、事件流、
snapshot 或恢复逻辑；桌面 continuous 与手机 replayable 边界保持不变。

## 验证

- 无配置时协议主会话、草稿和 workflow child 可发现官方技能，普通终端不加载它。
- 显式关闭、卸载或全局禁用时不提供官方技能。保留项目同名技能和其他内置技能。
- 用户和项目旧值、已有迁移标记、重复读取与手动切换均按原值和配置优先级生效。读取不写盘。
- Desktop 模型请求在互动能力可用时包含主动加载提示和会话目录，关闭时仍可建议静态图。
- CLI 集成测试检查技能发现、正文读取和模型请求；不改协议或 Renderer 交互。
