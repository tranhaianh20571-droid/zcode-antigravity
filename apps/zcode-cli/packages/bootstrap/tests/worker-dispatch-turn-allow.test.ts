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
  TURN_ALLOW_PERMISSION_OPTION_KIND,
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


describe("worker-dispatch-turn-allow 选项策略与 legacy 降级", () => {
  it("v4 产出 allowOnce / allowTurn / deny 三项，allowTurn 不含任何 permissionUpdates 且过 strict schema", () => {
    const options = buildProtocolPermissionOptions({
      approvalMode: "user-once",
      optionsPolicy: "worker-dispatch-turn-allow",
      toolName: "Agent",
    });
    expect(options.map((option) => option.optionId)).toEqual([
      "allow_once",
      PERMISSION_ALLOW_TURN_OPTION_ID,
      "deny",
    ]);
    expect(options.map((option) => option.kind)).toEqual([
      "allow_once",
      TURN_ALLOW_PERMISSION_OPTION_KIND,
      "deny",
    ]);
    const turn = options[1]!;
    expect(turn.response).toEqual({
      decision: "allow",
      reason: "Approved for this turn",
    });
    expect(turn.response).not.toHaveProperty("permissionUpdates");
    for (const option of options) {
      expect(zcodePermissionResponseSchema.safeParse(option.response).success).toBe(true);
    }
  });

  it("legacy v3 降级为 no-always-allow，只剩 allow_once 与 deny 两项", () => {
    expect(toLegacyPermissionOptionsPolicy("worker-dispatch-turn-allow")).toBe("no-always-allow");
    const legacyOptions = buildProtocolPermissionOptions({
      approvalMode: "user-once",
      optionsPolicy: toLegacyPermissionOptionsPolicy("worker-dispatch-turn-allow"),
      toolName: "Agent",
    });
    expect(legacyOptions.map((option) => option.optionId)).toEqual(["allow_once", "deny"]);
    expect(
      legacyOptions.some((option) => option.optionId === PERMISSION_ALLOW_TURN_OPTION_ID),
    ).toBe(false);
  });
});

describe("interaction-broker 对 allowTurn 的 v4 应答解析", () => {
  function harness(answer: { optionId?: string; freeText?: string }) {
    const sessionId = createSessionId("broker-allow-turn-test");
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
      const request: PermissionBrokerRequest = {
        requestId: `req_${crypto.randomUUID()}`,
        sessionId,
        traceId: "trace-allow-turn" as never,
        toolCallId: `call_${crypto.randomUUID()}` as never,
        toolName: "Agent",
        input: { description: "d", prompt: "p" },
        mode: "build",
        ruleId: "mode.intent.workerDispatch",
        reason: "Intent Worker dispatch requires approval",
        riskLevel: "low",
        approvalMode: "user-once",
        optionsPolicy: "worker-dispatch-turn-allow",
        suggestedPermissionUpdates: [],
        requestedAt: new Date(),
        ...overrides,
      };
      return broker.requestPermission(request);
    };

    return { requestPermission, legacyOptionsSeen };
  }

  it("optionId=allowTurn 精确返回 allow + grantTurnWorkerDispatch:true 且无 permissionUpdates / sessionPermissionUpdates；v3 收到的选项已降级", async () => {
    const h = harness({ optionId: "allowTurn" });
    const result = await h.requestPermission();
    expect(result.decision).toBe("allow");
    expect(result.reason).toBe("Approved for this turn");
    expect(result.grantTurnWorkerDispatch).toBe(true);
    expect(result.permissionUpdates).toBeUndefined();
    expect(result.sessionPermissionUpdates).toBeUndefined();
    // legacy v3 反向 RPC 参数里绝不包含 allowTurn（防旧客户端回传原文造成半授权）
    expect(h.legacyOptionsSeen).toHaveLength(1);
    expect(h.legacyOptionsSeen[0]!.map((option) => option.optionId)).toEqual([
      "allow_once",
      "deny",
    ]);
  });

  it("allowOnce 与 deny 不携带 grantTurnWorkerDispatch", async () => {
    const once = harness({ optionId: "allowOnce" });
    const onceResult = await once.requestPermission();
    expect(onceResult).toMatchObject({ decision: "allow" });
    expect(onceResult.grantTurnWorkerDispatch).toBeUndefined();
    expect(onceResult.sessionPermissionUpdates).toBeUndefined();

    const deny = harness({ optionId: "deny" });
    const denyResult = await deny.requestPermission();
    expect(denyResult.decision).toBe("deny");
    expect(denyResult.grantTurnWorkerDispatch).toBeUndefined();
  });

  it("伪造防护：未投放 allowTurn 的请求收到 optionId=allowTurn 或 allowAlways 一律拒绝且不授权本轮", async () => {
    // no-always-allow 请求不含 allowTurn，伪造 optionId=allowTurn 命中不了 exact
    const forgedTurn = harness({ optionId: "allowTurn" });
    const forgedTurnResult = await forgedTurn.requestPermission({
      optionsPolicy: "no-always-allow",
    });
    expect(forgedTurnResult.decision).toBe("deny");
    expect(forgedTurnResult.grantTurnWorkerDispatch).toBeUndefined();

    // worker-dispatch-turn-allow 也不投放持久化 allow_always，伪造 allowAlways 不能误拿项目规则或放行
    const forgedAlways = harness({ optionId: "allowAlways" });
    const forgedAlwaysResult = await forgedAlways.requestPermission();
    expect(forgedAlwaysResult.decision).toBe("deny");
    expect(forgedAlwaysResult.grantTurnWorkerDispatch).toBeUndefined();
    expect(forgedAlwaysResult.permissionUpdates).toBeUndefined();
  });
});

