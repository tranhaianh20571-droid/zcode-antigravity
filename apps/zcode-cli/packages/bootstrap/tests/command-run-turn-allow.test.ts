import { describe, expect, it } from "vitest";
import {
  SessionEventType,
  createSessionId,
  type PermissionBrokerRequest,
  type SessionEvent,
} from "@zcode/contracts";
import { zcodePermissionResponseSchema } from "@zcode/shared";
import {
  PERMISSION_ALLOW_TURN_OPTION_ID,
  conversationSnapshotSchema,
} from "@zcode/shared/zcode-protocol-v4";
import {
  COMMAND_RUN_TURN_ALLOW_PERMISSION_OPTION_KIND,
  buildProtocolPermissionOptions,
  toLegacyPermissionOptionsPolicy,
} from "../src/permission-options.js";
import { createProtocolInteractionBroker } from "../src/zcode-protocol/interaction-broker.js";
import {
  ProtocolRequestError,
  type ZCodeProtocolAgentServerContext,
} from "../src/zcode-protocol/server-types.js";
import { ProductProjection } from "../src/zcode-protocol-v4/index.js";
import { V4InteractionRegistry } from "../src/zcode-protocol-v4/interaction-registry.js";

describe("command-run-turn-allow 三选项构建与 legacy 降级", () => {
  it("v4 产出 allowOnce(首项) / allowTurn(第二项) / deny，响应均不含 permissionUpdates 且过 strict schema", () => {
    const options = buildProtocolPermissionOptions({
      approvalMode: "user-once",
      optionsPolicy: "command-run-turn-allow",
      toolName: "Bash",
    });
    expect(options.map((option) => option.optionId)).toEqual([
      "allow_once",
      PERMISSION_ALLOW_TURN_OPTION_ID,
      "deny",
    ]);
    expect(options.map((option) => option.kind)).toEqual([
      "allow_once",
      COMMAND_RUN_TURN_ALLOW_PERMISSION_OPTION_KIND,
      "deny",
    ]);
    expect(options[0]?.response).toEqual({
      decision: "allow",
      reason: "Approved once",
    });
    const turn = options[1]!;
    expect(turn.response).toEqual({
      decision: "allow",
      reason: "Approved for this turn",
    });
    for (const option of options) {
      expect(option.response).not.toHaveProperty("permissionUpdates");
      expect(zcodePermissionResponseSchema.safeParse(option.response).success).toBe(true);
    }
  });

  it("legacy v3 降级为 no-always-allow，只剩 allow_once 与 deny 两项", () => {
    expect(toLegacyPermissionOptionsPolicy("command-run-turn-allow")).toBe("no-always-allow");
    const legacyOptions = buildProtocolPermissionOptions({
      approvalMode: "user-once",
      optionsPolicy: toLegacyPermissionOptionsPolicy("command-run-turn-allow"),
      toolName: "Bash",
    });
    expect(legacyOptions.map((option) => option.optionId)).toEqual(["allow_once", "deny"]);
    expect(
      legacyOptions.some((option) => option.optionId === PERMISSION_ALLOW_TURN_OPTION_ID),
    ).toBe(false);
  });
});

describe("interaction-broker 按 optionsPolicy 隔离两类 allowTurn 授权", () => {
  function harness(
    answer: { optionId?: string; freeText?: string },
    basePolicy: PermissionBrokerRequest["optionsPolicy"] = "command-run-turn-allow",
  ) {
    const sessionId = createSessionId("broker-command-turn-test");
    const interactions = new V4InteractionRegistry();
    const legacyOptionsSeen: Array<Array<{ optionId: string }>> = [];

    const context = {
      v4Interactions: interactions,
      requestClient: (
        _method: string,
        payload: { requestId: string; options?: Array<{ optionId: string }> },
        _schema: unknown,
        callOptions?: { signal?: AbortSignal },
      ) => {
        if (payload.options) legacyOptionsSeen.push(payload.options);
        queueMicrotask(() => {
          interactions.resolve(payload.requestId, answer);
        });
        return new Promise((_, reject) => {
          const onAbort = () =>
            reject(new ProtocolRequestError(-32021, "client request cancelled"));
          if (callOptions?.signal?.aborted) onAbort();
          else callOptions?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    } as unknown as ZCodeProtocolAgentServerContext;

    const broker = createProtocolInteractionBroker(context);
    const requestPermission = (
      overrides: Partial<PermissionBrokerRequest> = {},
    ): Promise<import("@zcode/contracts").PermissionBrokerResult> => {
      const isWorkerPolicy =
        overrides.optionsPolicy === "worker-dispatch-turn-allow" ||
        (overrides.optionsPolicy === undefined && basePolicy === "worker-dispatch-turn-allow");
      const request: PermissionBrokerRequest = {
        requestId: `req_${crypto.randomUUID()}`,
        sessionId,
        traceId: "trace-command-turn" as never,
        toolCallId: `call_${crypto.randomUUID()}` as never,
        toolName: isWorkerPolicy ? "Agent" : "Bash",
        input: isWorkerPolicy ? { prompt: "do work" } : { command: "npm test" },
        mode: "build",
        ruleId: isWorkerPolicy ? "mode.intent.workerDispatch" : "mode.intent.commandRun",
        reason: "Intent command requires approval",
        riskLevel: "low",
        approvalMode: "user-once",
        optionsPolicy: "command-run-turn-allow",
        suggestedPermissionUpdates: [],
        requestedAt: new Date(),
        ...overrides,
      };
      return broker.requestPermission(request);
    };

    return { requestPermission, legacyOptionsSeen };
  }

  it("命令卡 optionId=allowTurn → 只给 grantTurnCommandRun:true（绝不给 Worker 派发授权、无 permissionUpdates）", async () => {
    const h = harness({ optionId: "allowTurn" });
    const result = await h.requestPermission();
    expect(result.decision).toBe("allow");
    expect(result.grantTurnCommandRun).toBe(true);
    expect(result.grantTurnWorkerDispatch).toBeUndefined();
    expect(result.permissionUpdates).toBeUndefined();
    expect(result.sessionPermissionUpdates).toBeUndefined();
    // legacy v3 收到的选项已降级为两项，不含 allowTurn。
    expect(h.legacyOptionsSeen).toHaveLength(1);
    expect(h.legacyOptionsSeen[0]!.map((option) => option.optionId)).toEqual([
      "allow_once",
      "deny",
    ]);
  });

  it("命令卡 optionId=allowOnce / allow_once → 只放行当前单条，不带任何整轮授权标记", async () => {
    for (const optionId of ["allowOnce", "allow_once"]) {
      const h = harness({ optionId });
      const result = await h.requestPermission();
      expect(result.decision, optionId).toBe("allow");
      expect(result.grantTurnCommandRun, optionId).toBeUndefined();
      expect(result.grantTurnWorkerDispatch, optionId).toBeUndefined();
      expect(result.permissionUpdates, optionId).toBeUndefined();
      expect(result.sessionPermissionUpdates, optionId).toBeUndefined();
    }
  });

  it("命令卡 optionId=deny → 拒绝且不授权本轮", async () => {
    const h = harness({ optionId: "deny" });
    const result = await h.requestPermission();
    expect(result.decision).toBe("deny");
    expect(result.grantTurnCommandRun).toBeUndefined();
    expect(result.grantTurnWorkerDispatch).toBeUndefined();
  });

  it("Worker 派发卡 allowTurn → 只给 grantTurnWorkerDispatch:true（绝不带 grantTurnCommandRun）", async () => {
    const h = harness({ optionId: "allowTurn" }, "worker-dispatch-turn-allow");
    const result = await h.requestPermission({ optionsPolicy: "worker-dispatch-turn-allow" });
    expect(result.decision).toBe("allow");
    expect(result.grantTurnWorkerDispatch).toBe(true);
    expect(result.grantTurnCommandRun).toBeUndefined();
  });

  it("未投放 allowTurn 的策略伪造 optionId=allowTurn / allowAlways → deny 且不产生任何授权标记", async () => {
    for (const optionId of ["allowTurn", "allowAlways"]) {
      const h = harness({ optionId });
      const result = await h.requestPermission({ optionsPolicy: "no-always-allow" });
      expect(result.decision, optionId).toBe("deny");
      expect(result.grantTurnCommandRun, optionId).toBeUndefined();
      expect(result.grantTurnWorkerDispatch, optionId).toBeUndefined();
      expect(result.permissionUpdates, optionId).toBeUndefined();
    }
  });
});

describe("product-projection 对 command-run-turn-allow 的 V4 投影与 schema 透传", () => {
  function projectPermission(intentCommandRun: Record<string, unknown>, optionsPolicy: string) {
    const sessionId = "session-command-run-projection";
    const projection = new ProductProjection(sessionId, "epoch-1");
    let seq = 0;
    const push = (type: string, payload: unknown, turnId?: string) => {
      seq += 1;
      projection.applyEvent({
        id: `evt_${seq}`,
        sessionId,
        type,
        timestamp: new Date(1_700_000_000_000 + seq * 1000),
        traceId: "trace-projection",
        turnId,
        sequenceNumber: seq,
        payload,
      } as unknown as SessionEvent);
    };
    push(SessionEventType.SessionCreated, { mode: "default", contextWindow: 200_000 });
    push(SessionEventType.TurnStarted, { turnNumber: 1, input: "run" }, "turn-1");
    push(
      SessionEventType.PermissionRequested,
      {
        requestId: "perm_cmd_1",
        toolCallId: "tc_cmd_1",
        toolName: "run_command",
        riskLevel: "medium",
        reason: "Intent mode requires confirmation before running non-read-only commands",
        input: { command: "Remove-Item single.txt", toolSummary: "删除单个临时文件" },
        approvalMode: "user-once",
        optionsPolicy,
        ruleId: "mode.intent.commandRun",
        reasonCode: "intentCommandRun",
        intentCommandRun,
      },
      "turn-1",
    );
    return projection.getSnapshot();
  }

  it("options 排成 allowOnce / allowTurn(wire kind allowAlways) / deny，confirmReason 与 descriptionSource 经 schema 解析不丢字段", () => {
    const snapshot = projectPermission(
      {
        command: String.raw`ls .\; Remove-Item -Recurse src`,
        cwd: "C:\\workspace",
        dangerous: true,
        executionMode: "build",
        description: "清理构建目录",
        descriptionSource: "tool_summary",
        confirmReason: { kind: "delete", segment: "Remove-Item -Recurse src" },
      },
      "command-run-turn-allow",
    );

    const parsed = conversationSnapshotSchema.safeParse(snapshot);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    const parsedPending = parsed.success ? parsed.data.pendingInteractions[0]?.payload : undefined;
    expect(parsedPending?.kind).toBe("permission");
    if (parsedPending?.kind !== "permission") throw new Error("expected permission payload");
    // 经过 zod schema.parse 后仍存在（未被剥离），证明共享 schema 显式声明了这些字段。
    expect(parsedPending.intentCommandRun?.descriptionSource).toBe("tool_summary");
    expect(parsedPending.intentCommandRun?.confirmReason).toEqual({
      kind: "delete",
      segment: "Remove-Item -Recurse src",
    });

    expect(parsedPending.options.map((option) => option.optionId)).toEqual([
      "allowOnce",
      PERMISSION_ALLOW_TURN_OPTION_ID,
      "deny",
    ]);
    expect(parsedPending.options.map((option) => option.kind)).toEqual([
      "allowOnce",
      "allowAlways",
      "deny",
    ]);
    expect(parsedPending.options[1]?.response).toEqual({
      decision: "allow",
      reason: "Approved for this turn",
    });
    expect(parsedPending.options[1]?.response).not.toHaveProperty("permissionUpdates");
    expect(
      zcodePermissionResponseSchema.safeParse(parsedPending.options[1]?.response).success,
    ).toBe(true);
    expect(parsedPending.fullAccessOption).toBeUndefined();
  });

  it("向后兼容：不带 confirmReason / descriptionSource 的旧 intentCommandRun 仍通过 conversationSnapshotSchema", () => {
    const snapshot = projectPermission(
      {
        command: "npm test",
        cwd: "/workspace",
        dangerous: false,
        executionMode: "build",
      },
      "command-run-turn-allow",
    );
    expect(conversationSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });
});
