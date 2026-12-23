# Triage 标签

Skills 使用五个 canonical triage roles。本仓库是 local-markdown issue tracker，没有远端 label；每个 role 对应 issue 文件里的 `Status:` 行取值，字符串与 role name 相同。

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

当某个 skill 提到 role（例如 “apply the AFK-ready triage label”）时，写对应的 `Status:` 值，不创建 GitHub/GitLab 标签。

## 本仓库追加的两个生命周期状态

除五个 canonical roles 外，`docs/agents/issue-tracker.md` 还约定了两个实施期状态：

| Status        | 何时使用         |
| ------------- | ---------------- |
| `in-progress` | 任务开始实施     |
| `done`        | 任务完成并已验证 |

`triage` 只负责在五个 canonical roles 之间迁移；`in-progress` / `done` 由实施流程写入，不要把它们当作 triage 目标。
