import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSessionId,
  SessionEventType,
  type ExternalTurnHost,
  type ExternalTurnExecutorPort,
  type ModelCatalogEntry,
  type ModelSelection,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionRequestedPayload,
} from "@zcode/contracts";
import type { ExternalTurnPermissionRequest } from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";

const tempCleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of tempCleanups.splice(0)) {
    try {
      cleanup();
    } catch {
      // 清理阶段忽略异常
    }
  }
});

const AGY_SELECTION: ModelSelection = {
  providerId: "antigravity-profile-cmd-parity",
  modelId: "gemini-helium",
};

function catalogEntry(providerId: string, modelId: string, apiType: string): ModelCatalogEntry {
  return {
    providerId,
    modelId,
    providerApiType: apiType,
    reasoningLevels: ["low", "high"],
    defaultReasoningLevel: "high",
    contextWindow: 200_000,
    current: false,
  } as ModelCatalogEntry;
}

/** 与 acp-interaction-bridge 归一后传给 host.requestPermission 的 run_command 请求保持一致。 */
function agyCommandRequest(
  command: string,
  toolSummary: string,
  seq: number,
  commandShell: "powershell" | "posix" = "powershell",
): ExternalTurnPermissionRequest {
  return {
    commandShell,
    input: { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary },
    kind: "execute",
    mode: "yolo",
    reason: command,
    requestId: `acp-perm-call_${seq}`,
    riskLevel: "high",
    toolCallId: `call_${seq}`,
    toolName: "run_command",
  } as ExternalTurnPermissionRequest;
}

function buildExternalCommandRuntime(options: {
  governanceMode?: "intent" | "native";
  mode?: "yolo" | "guarded" | "build";
  script: (input: {
    host: ExternalTurnHost;
    turnIndex: number;
    runtime: { isIntentCommandRunAuthorized?: () => boolean };
  }) => Promise<void>;
  brokerDecision: (index: number) => PermissionBrokerResult;
}) {
  const workDir = mkdtempSync(join(tmpdir(), "ext-cmd-perm-"));
  const sessionId = createSessionId(`ext-cmd-parity-${Date.now()}-${Math.random()}`);
  const brokerRequests: PermissionBrokerRequest[] = [];
  const eventStore = createTestSessionEventStore();
  let turnIndex = 0;

  const externalTurnExecutor = {
    supportsSelection: (selection: ModelSelection) =>
      selection.providerId === AGY_SELECTION.providerId,
    executeTurn: async (
      req: Parameters<NonNullable<ExternalTurnExecutorPort["executeTurn"]>>[0],
    ) => {
      turnIndex += 1;
      await options.script({
        host: req.host,
        turnIndex,
        runtime: runtimeRef.current ?? {},
      });
      return { response: "done", stopReason: "end_turn" as never, toolCallCount: 0 };
    },
  } as unknown as ExternalTurnExecutorPort;

  const runtimeRef: { current?: ReturnType<typeof createTestAgentRuntime> } = {};
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      mode: options.mode ?? "yolo",
      governanceMode: options.governanceMode ?? "intent",
      modelSelection: AGY_SELECTION,
      workingDirectory: workDir,
      titleGeneration: { enabled: false },
      subagents: { alwaysBackground: false },
    },
    {
      eventStore,
      modelCatalogPort: {
        listModels: () => [
          catalogEntry(AGY_SELECTION.providerId, AGY_SELECTION.modelId, "antigravity-acp"),
        ],
      },
      externalTurnExecutor,
      permissionBroker: {
        async requestPermission(request: PermissionBrokerRequest) {
          brokerRequests.push(request);
          return options.brokerDecision(brokerRequests.length);
        },
      },
    },
  );
  runtimeRef.current = runtime;
  tempCleanups.push(() => {
    try {
      runtime.beginShutdown();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  return {
    runtime,
    sessionId,
    brokerRequests,
    async permissionRequestedPayloads(): Promise<PermissionRequestedPayload[]> {
      const events = await eventStore.getEvents(sessionId);
      return events
        .filter((event) => event.type === SessionEventType.PermissionRequested)
        .map((event) => event.payload as PermissionRequestedPayload);
    },
  };
}

describe("Antigravity 外部命令经 Zeno 权限层（与原生一致的风险语义）", () => {
  it("Intent+YOLO：PowerShell 只读列目录不弹窗、不发 PermissionRequested，直接回 allow", async () => {
    const decisions: string[] = [];
    const ctx = buildExternalCommandRuntime({
      script: async ({ host }) => {
        const d = await host.requestPermission(
          agyCommandRequest(
            "Get-ChildItem -Path . -Recurse -Depth 2 | Select-Object Mode, Length, FullName | Format-Table -AutoSize",
            "列出当前目录文件（只读）",
            1,
          ),
        );
        decisions.push(d.decision);
      },
      brokerDecision: () => ({ decision: "deny" }),
    });

    await ctx.runtime.executeTurn("只读列一下目录");
    expect(decisions).toEqual(["allow"]);
    expect(ctx.brokerRequests).toHaveLength(0);
    expect(await ctx.permissionRequestedPayloads()).toHaveLength(0);
  });

  it("Intent+YOLO：绕过样例 ls .\\; Remove-Item ... 判非只读并命中危险删除，弹三选项且 toolName 归一为 Bash", async () => {
    const command = "ls .\\; Remove-Item -Recurse -Force .\\__zcode_never_exists__";
    const decisions: string[] = [];
    const ctx = buildExternalCommandRuntime({
      script: async ({ host }) => {
        const d = await host.requestPermission(
          agyCommandRequest(command, "查看目录并清理不存在目录", 1),
        );
        decisions.push(d.decision);
      },
      brokerDecision: () => ({ decision: "deny", reason: "user rejected" }),
    });

    await ctx.runtime.executeTurn("跑绕过样例");
    expect(decisions).toEqual(["deny"]);
    expect(ctx.brokerRequests).toHaveLength(1);

    const req = ctx.brokerRequests[0]!;
    expect(req.toolName).toBe("Bash");
    expect(req.input).toMatchObject({ command });
    expect(req.optionsPolicy).toBe("command-run-turn-allow");
    expect(req.approvalMode).toBe("user-once");
    expect(req.intentCommandRun).toMatchObject({
      command,
      dangerous: true,
      description: "查看目录并清理不存在目录",
      descriptionSource: "tool_summary",
      confirmReason: { kind: "delete" },
    });

    const events = await ctx.permissionRequestedPayloads();
    expect(events).toHaveLength(1);
    expect(events[0]?.toolName).toBe("Bash");
    expect(events[0]?.optionsPolicy).toBe("command-run-turn-allow");
  });

  it("Intent+YOLO：点「只允许这一条」只放行本条，下一条非只读仍弹，轮末不残留整轮授权", async () => {
    const ctx = buildExternalCommandRuntime({
      script: async ({ host, turnIndex, runtime }) => {
        const first = await host.requestPermission(
          agyCommandRequest(
            "Remove-Item -Recurse -Force .\\__zcode_a__",
            "删 A",
            turnIndex * 10 + 1,
          ),
        );
        expect(first.decision).toBe("allow");
        expect(runtime.isIntentCommandRunAuthorized?.()).toBe(false);
        const second = await host.requestPermission(
          agyCommandRequest(
            "Remove-Item -Recurse -Force .\\__zcode_b__",
            "删 B",
            turnIndex * 10 + 2,
          ),
        );
        expect(second.decision).toBe("allow");
      },
      brokerDecision: () => ({ decision: "allow", grantTurnCommandRun: false }),
    });

    await ctx.runtime.executeTurn("第一轮两条非只读");
    expect(ctx.brokerRequests).toHaveLength(2);
    expect(ctx.runtime.isIntentCommandRunAuthorized?.()).toBe(false);

    await ctx.runtime.executeTurn("第二轮继续跑");
    expect(ctx.brokerRequests).toHaveLength(4);
  });

  it("Intent+YOLO：点「允许本轮运行命令」本轮后续非只读命令不再弹窗，下一轮重新确认", async () => {
    const observed: string[] = [];
    const ctx = buildExternalCommandRuntime({
      script: async ({ host, turnIndex, runtime }) => {
        if (turnIndex === 1) {
          const first = await host.requestPermission(
            agyCommandRequest("Remove-Item -Recurse -Force .\\__zcode_a__", "删 A", 1),
          );
          expect(first.decision).toBe("allow");
          expect(runtime.isIntentCommandRunAuthorized?.()).toBe(true);
          const second = await host.requestPermission(
            agyCommandRequest("Remove-Item -Recurse -Force .\\__zcode_b__", "删 B", 2),
          );
          observed.push(second.decision);
          return;
        }
        const nextTurn = await host.requestPermission(
          agyCommandRequest("Remove-Item -Recurse -Force .\\__zcode_c__", "删 C", 10),
        );
        observed.push(nextTurn.decision);
      },
      brokerDecision: (index) =>
        index === 1 ? { decision: "allow", grantTurnCommandRun: true } : { decision: "deny" },
    });

    await ctx.runtime.executeTurn("批准本轮运行命令");
    expect(ctx.brokerRequests).toHaveLength(1);
    expect(observed).toEqual(["allow"]);
    expect(ctx.runtime.isIntentCommandRunAuthorized?.()).toBe(false);

    await ctx.runtime.executeTurn("下一轮重新确认");
    expect(ctx.brokerRequests).toHaveLength(2);
    expect(observed).toEqual(["allow", "deny"]);
  });
});
