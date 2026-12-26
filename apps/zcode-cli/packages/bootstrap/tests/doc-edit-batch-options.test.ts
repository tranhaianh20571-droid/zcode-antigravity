import { describe, expect, it } from "vitest";
import {
  SessionEventType,
  createSessionId,
  type PermissionBrokerRequest,
  type SessionEvent,
} from "@zcode/contracts";
import { zcodePermissionResponseSchema } from "@zcode/shared";
import { conversationSnapshotSchema } from "@zcode/shared/zcode-protocol-v4";
import {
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

describe("doc-edit-batch options policy", () => {
  it("offers only allowOnce and deny (no allowTurn / allowAlways / permissionUpdates) and passes strict response schema", () => {
    const options = buildProtocolPermissionOptions({
      approvalMode: "user-once",
      optionsPolicy: "doc-edit-batch",
      toolName: "RequestDocEdit",
      input: { reason: "why", files: [{ path: "docs/a.md", operation: "upsert", summary: "s" }] },
    });
    expect(options.map((option) => option.optionId)).toEqual(["allow_once", "deny"]);
    expect(options.map((option) => option.kind)).toEqual(["allow_once", "deny"]);
    for (const option of options) {
      expect(option.response).not.toHaveProperty("permissionUpdates");
      expect(zcodePermissionResponseSchema.safeParse(option.response).success).toBe(true);
    }
  });

  it("degrades doc-edit-batch to no-always-allow on legacy v3 clients", () => {
    expect(toLegacyPermissionOptionsPolicy("doc-edit-batch")).toBe("no-always-allow");
    const legacy = buildProtocolPermissionOptions({
      approvalMode: "user-once",
      optionsPolicy: toLegacyPermissionOptionsPolicy("doc-edit-batch"),
      toolName: "RequestDocEdit",
    });
    expect(legacy.map((option) => option.optionId)).toEqual(["allow_once", "deny"]);
  });
});

describe("interaction-broker doc-edit-batch approvedPaths extraction", () => {
  function harness(answer: {
    optionId?: string;
    freeText?: string;
    content?: Record<string, unknown>;
  }) {
    const sessionId = createSessionId("broker-doc-edit-test");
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
    const request: PermissionBrokerRequest = {
      approvalMode: "user-once",
      optionsPolicy: "doc-edit-batch",
      docEdit: {
        reason: "why",
        workspaceRoot: "/workspace",
        items: [
          { path: "/workspace/docs/a.md", displayPath: "docs/a.md", action: "modify", summary: "s" },
          { path: "/workspace/docs/b.md", displayPath: "docs/b.md", action: "delete", summary: "d" },
        ],
      },
      input: { reason: "why", files: [] },
      mode: "build",
      ruleId: "mode.intent.docEdit",
      reason: "Intent mode requires batch approval before changing 2 workspace documents",
      riskLevel: "medium",
      requestId: `req_${crypto.randomUUID()}`,
      sessionId,
      suggestedPermissionUpdates: [],
      toolCallId: `call_${crypto.randomUUID()}` as never,
      toolName: "RequestDocEdit",
      traceId: "trace-doc-edit" as never,
      requestedAt: new Date(),
    };
    return { broker, request, legacyOptionsSeen };
  }

  it("forwards sanitized approvedPaths on allowOnce", async () => {
    const h = harness({
      optionId: "allowOnce",
      content: { approvedPaths: [" /workspace/docs/a.md ", "", "/workspace/docs/b.md"] },
    });
    const result = await h.broker.requestPermission(h.request);
    expect(result.decision).toBe("allow");
    expect(result.approvedDocPaths).toEqual(["/workspace/docs/a.md", "/workspace/docs/b.md"]);
    expect(result.permissionUpdates).toBeUndefined();
    expect(result.grantTurnCommandRun).toBeUndefined();
    expect(result.grantTurnWorkerDispatch).toBeUndefined();
    // Legacy v3 options list was degraded to two options without allowTurn/allowAlways.
    expect(h.legacyOptionsSeen[0]!.map((option) => option.optionId)).toEqual(["allow_once", "deny"]);
  });

  it("treats absent approvedPaths as full selection and malformed structures as empty selection", async () => {
    const absent = harness({ optionId: "allowOnce" });
    const absentResult = await absent.broker.requestPermission(absent.request);
    expect(absentResult.decision).toBe("allow");
    expect(absentResult.approvedDocPaths).toBeUndefined();

    const malformed = harness({ optionId: "allowOnce", content: { approvedPaths: "docs/a.md" } });
    const malformedResult = await malformed.broker.requestPermission(malformed.request);
    expect(malformedResult.decision).toBe("allow");
    expect(malformedResult.approvedDocPaths).toEqual([]);

    const mixed = harness({ optionId: "allowOnce", content: { approvedPaths: [1, "docs/a.md"] } });
    const mixedResult = await mixed.broker.requestPermission(mixed.request);
    expect(mixedResult.approvedDocPaths).toEqual([]);
  });

  it("never attaches approvedDocPaths on deny and rejects forged allowAlways / allowTurn", async () => {
    const deny = harness({ optionId: "deny", content: { approvedPaths: ["/workspace/docs/a.md"] } });
    const denyResult = await deny.broker.requestPermission(deny.request);
    expect(denyResult.decision).toBe("deny");
    expect(denyResult.approvedDocPaths).toBeUndefined();

    for (const optionId of ["allowAlways", "allowTurn"]) {
      const forged = harness({ optionId, content: { approvedPaths: ["/workspace/docs/a.md"] } });
      const forgedResult = await forged.broker.requestPermission(forged.request);
      expect(forgedResult.decision, optionId).toBe("deny");
      expect(forgedResult.approvedDocPaths, optionId).toBeUndefined();
    }
  });
});

describe("product-projection docEdit payload", () => {
  it("projects docEdit through conversationSnapshotSchema with doc-edit-batch options", () => {
    const sessionId = "session-doc-edit-projection";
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
    push(SessionEventType.TurnStarted, { turnNumber: 1, input: "update docs" }, "turn-1");
    push(
      SessionEventType.PermissionRequested,
      {
        requestId: "perm_doc_1",
        toolCallId: "tc_doc_1",
        toolName: "RequestDocEdit",
        riskLevel: "medium",
        reason: "Intent mode requires batch approval before changing 2 workspace documents",
        input: { reason: "整理文档", files: [] },
        approvalMode: "user-once",
        optionsPolicy: "doc-edit-batch",
        ruleId: "mode.intent.docEdit",
        reasonCode: "intentDocEdit",
        docEdit: {
          reason: "整理文档",
          workspaceRoot: "/workspace",
          items: [
            { path: "/workspace/docs/a.md", displayPath: "docs/a.md", action: "modify", summary: "修改", details: "提纲" },
            { path: "/workspace/docs/new.md", displayPath: "docs/new.md", action: "create", summary: "新建" },
            { path: "/workspace/docs/old.md", displayPath: "docs/old.md", action: "delete", summary: "删除" },
          ],
        },
      },
      "turn-1",
    );
    const snapshot = projection.getSnapshot();
    const parsed = conversationSnapshotSchema.safeParse(snapshot);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    const pending = parsed.success ? parsed.data.pendingInteractions[0]?.payload : undefined;
    if (pending?.kind !== "permission") throw new Error("expected permission payload");
    expect(pending.docEdit).toEqual({
      reason: "整理文档",
      workspaceRoot: "/workspace",
      items: [
        { path: "/workspace/docs/a.md", displayPath: "docs/a.md", action: "modify", summary: "修改", details: "提纲" },
        { path: "/workspace/docs/new.md", displayPath: "docs/new.md", action: "create", summary: "新建" },
        { path: "/workspace/docs/old.md", displayPath: "docs/old.md", action: "delete", summary: "删除" },
      ],
    });
    expect(pending.options.map((option) => option.optionId)).toEqual(["allowOnce", "deny"]);
    expect(pending.options.map((option) => option.kind)).toEqual(["allowOnce", "deny"]);
    expect(pending.fullAccessOption).toBeUndefined();
  });
});
