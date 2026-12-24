// Ticket 05 Pass 5A-2：入口门控纯函数单测（0 次调用 / 明确目标直接路由 / 歧义才 Decider）。
import { describe, expect, it } from "vitest";
import {
  decideEntryGate,
  type EntryDeciderGateFacts,
} from "../src/zcode-protocol-v4/entry-decider/gate.js";

const WORKER_A = {
  agentId: "agent-a",
  executionId: "exec-a",
  description: "update the settings page",
};
const WORKER_B = {
  agentId: "agent-b",
  executionId: "exec-b",
  description: "fix the CLI build",
};

function facts(overrides: Partial<EntryDeciderGateFacts> = {}): EntryDeciderGateFacts {
  return {
    entry: "user_submit",
    readOnlyVerify: false,
    pendingInteractions: 0,
    runningWorkers: [],
    userText: "解释一下这个函数做什么",
    deciderEnabled: true,
    deciderConfigured: true,
    ...overrides,
  };
}

describe("entry decider gate 本地事实优先", () => {
  it("普通文本问答没有运行中 Worker → main，0 次 Decider", () => {
    expect(decideEntryGate(facts())).toEqual({ kind: "main", reason: "no_running_workers" });
  });

  it("单一运行中 Worker 的普通提问不构成歧义 → main ordinary_text", () => {
    expect(
      decideEntryGate(
        facts({ runningWorkers: [WORKER_A], userText: "what does this function do?" }),
      ),
    ).toEqual({ kind: "main", reason: "ordinary_text" });
  });

  it.each(["今天有什么进展", "如何修改设置？", "How can I use this?", "what changed?"])(
    "多名 Worker 运行时普通问答仍不外发 %s",
    (userText) => {
      expect(decideEntryGate(facts({ runningWorkers: [WORKER_A, WORKER_B], userText }))).toEqual({
        kind: "main",
        reason: "ordinary_text",
      });
    },
  );

  it("冲突目标不猜投第一个 Worker", () => {
    for (const selectedWorkerId of [undefined, "agent-a"]) {
      expect(
        decideEntryGate(
          facts({
            runningWorkers: [WORKER_A, WORKER_B],
            selectedWorkerId,
            userText: "@agent-a @agent-b change the port",
          }),
        ),
      ).toEqual({ kind: "main", reason: "explicit_target_unavailable" });
    }
  });

  it("非用户提交入口（模型工具循环/automation/system）一律 main not_user_submit", () => {
    for (const entry of ["tool_loop", "automation", "system"] as const) {
      expect(
        decideEntryGate(
          facts({
            entry,
            runningWorkers: [WORKER_A, WORKER_B],
            userText: "change the port to 9543",
          }),
        ),
      ).toEqual({ kind: "main", reason: "not_user_submit" });
    }
  });

  it("只读核对、挂起交互、急停/停止词、附件均 0 次调用回落主模型", () => {
    expect(
      decideEntryGate(
        facts({
          readOnlyVerify: true,
          runningWorkers: [WORKER_A, WORKER_B],
          userText: "change it",
        }),
      ),
    ).toEqual({ kind: "main", reason: "read_only_verify" });
    expect(
      decideEntryGate(
        facts({ pendingInteractions: 1, runningWorkers: [WORKER_A], userText: "change it" }),
      ),
    ).toEqual({ kind: "main", reason: "pending_interaction" });
    for (const text of ["stop", "暂停一下", "急停！", "please pause the worker"]) {
      expect(
        decideEntryGate(facts({ runningWorkers: [WORKER_A, WORKER_B], userText: text })),
      ).toEqual({ kind: "main", reason: "stop_or_emergency" });
    }
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A],
          userText: "change it",
          hasAttachmentsOrContext: true,
        }),
      ),
    ).toEqual({ kind: "main", reason: "attachments_require_main" });
  });

  it("明确目标（用户选中 Worker 或正文 @agentId）直接路由 Worker，0 次调用", () => {
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A, WORKER_B],
          selectedWorkerId: "agent-b",
          userText: "change the port to 9543",
        }),
      ),
    ).toEqual({
      kind: "worker",
      agentId: "agent-b",
      executionId: "exec-b",
      reason: "explicit_target",
    });
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A, WORKER_B],
          userText: "@agent-a change the port to 9543",
        }),
      ),
    ).toEqual({
      kind: "worker",
      agentId: "agent-a",
      executionId: "exec-a",
      reason: "explicit_target",
    });
  });

  it("明确目标指向已结束/不存在的 Worker → main explicit_target_unavailable，不猜投", () => {
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A],
          selectedWorkerId: "agent-gone",
          userText: "change the port",
        }),
      ),
    ).toEqual({ kind: "main", reason: "explicit_target_unavailable" });
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A],
          userText: "@agent-gone change the port",
        }),
      ),
    ).toEqual({ kind: "main", reason: "explicit_target_unavailable" });
  });

  it("多 Worker 或口头纠偏归属歧义且已启用配置 → 至多一次 Decider", () => {
    expect(
      decideEntryGate(
        facts({ runningWorkers: [WORKER_A, WORKER_B], userText: "change the port to 9543" }),
      ),
    ).toEqual({ kind: "decider", reason: "ambiguous_targets" });
    expect(
      decideEntryGate(facts({ runningWorkers: [WORKER_A], userText: "change the port to 9543" })),
    ).toEqual({ kind: "decider", reason: "ambiguous_correction" });
  });

  it("画笔锚点用途参与参考/执行意图判定", () => {
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A],
          inkAnchorPurpose: "reference",
          userText: "这个圈起来的按钮是做什么的？",
        }),
      ),
    ).toEqual({ kind: "main", reason: "ordinary_text" });
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A],
          inkAnchorPurpose: "reference",
          userText: "改成使用这个参考按钮",
        }),
      ),
    ).toEqual({ kind: "decider", reason: "ambiguous_intent" });
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A],
          inkAnchorPurpose: "target",
          userText: "这个按钮是做什么的？",
        }),
      ),
    ).toEqual({ kind: "decider", reason: "ambiguous_intent" });
  });

  it("Decider 未启用或未配置 → 歧义输入仍 main，0 次调用", () => {
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A, WORKER_B],
          userText: "change the port",
          deciderEnabled: false,
        }),
      ),
    ).toEqual({ kind: "main", reason: "decider_disabled" });
    expect(
      decideEntryGate(
        facts({
          runningWorkers: [WORKER_A, WORKER_B],
          userText: "change the port",
          deciderEnabled: true,
          deciderConfigured: false,
        }),
      ),
    ).toEqual({ kind: "main", reason: "decider_unconfigured" });
  });
});
