import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SessionEventType,
  createFileSystemError,
  createRootTraceContext,
  createSessionId,
  createToolCallId,
  createTurnId,
  type CollaborationMode,
  type FileSystemPort,
  type PermissionBrokerPort,
  type SessionEvent,
  type SessionModePort,
  type ToolEntry,
} from "@zcode/contracts";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import {
  enterPlanModeToolEntry,
  exitPlanModeToolEntry,
} from "../src/tool/handlers/plan-mode.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { MemoryFileSystem } from "./memory-test-utils.js";

describe("plan mode tools", () => {
  it("enters plan mode without requesting approval", async () => {
    const sessionId = createSessionId("enter-plan-mode");
    const turnId = createTurnId("enter-plan-mode");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const toolCallId = createToolCallId("enter-plan");
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "build";
    let prePlanMode: Exclude<CollaborationMode, "plan"> | undefined;
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => prePlanMode,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: (nextMode) => {
        prePlanMode = nextMode;
      },
    });
    let requestCount = 0;
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission() {
        requestCount++;
        return { decision: "allow", reason: "approved" };
      },
    };

    const result = await createPlanModeExecutor({
      events,
      mode: () => mode,
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
    }).execute(
      {
        id: toolCallId,
        input: {},
        name: "EnterPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      mode: "plan",
      previousMode: "build",
    });
    expect(result.modelContent).toContain("Entered plan mode.");
    expect(result.modelContent).toContain("DO NOT write or edit any files yet");
    expect(mode).toBe("plan");
    expect(prePlanMode).toBe("build");
    expect(requestCount).toBe(0);
    expect(events.map((event) => event.type)).toEqual([
      SessionEventType.ToolCallStarted,
      SessionEventType.ToolCallResult,
    ]);
  });

  it("requests approval before exiting plan mode and returns the approved plan", async () => {
    const sessionId = createSessionId("exit-plan-mode");
    const turnId = createTurnId("exit-plan-mode");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const toolCallId = createToolCallId("exit-plan");
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "plan";
    let prePlanMode: Exclude<CollaborationMode, "plan"> | undefined = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => prePlanMode,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: (nextMode) => {
        prePlanMode = nextMode;
      },
    });
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission(request) {
        expect(request.toolName).toBe("ExitPlanMode");
        const approvedPlan = "\n  1. Update the service boundary\n2. Add tests\n\n";
        return {
          decision: "modify",
          modifiedInput: {
            ...(request.input as Record<string, unknown>),
            plan: approvedPlan,
          },
          reason: "approved with edits",
        };
      },
    };
    const fileSystemPort = new MemoryFileSystem({});

    const result = await createPlanModeExecutor({
      events,
      fileSystemPort,
      mode: () => mode,
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
    }).execute(
      {
        id: toolCallId,
        input: {
          plan: "1. Update the service boundary",
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      approved: true,
      mode: "build",
      plan: "\n  1. Update the service boundary\n2. Add tests\n\n",
      previousMode: "plan",
    });
    expect(result.modelContent).toContain("User has approved your plan");
    expect(result.modelContent).toContain("## Approved Plan");
    // MemoryFileSystem 保留实际写入键；Windows 上 node:path.join 使用反斜杠。
    const approvedPlanPath = join(
      "/workspace/project",
      ".zcode",
      "plans",
      "plan-sess_exit-plan-mode.md",
    );
    expect(fileSystemPort.files[approvedPlanPath]).toBe("\n  1. Update the service boundary\n2. Add tests\n\n");
    expect(mode).toBe("build");
    expect(prePlanMode).toBeUndefined();
    expect(events.map((event) => event.type)).toEqual([
      SessionEventType.PermissionRequested,
      SessionEventType.PermissionResolved,
      SessionEventType.ToolCallStarted,
      SessionEventType.ToolCallResult,
    ]);
  });

  it("asks for approval before exiting plan mode entered from yolo", async () => {
    const sessionId = createSessionId("yolo-plan-mode");
    const turnId = createTurnId("yolo-plan-mode");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "yolo";
    let prePlanMode: Exclude<CollaborationMode, "plan"> | undefined;
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => prePlanMode,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: (nextMode) => {
        prePlanMode = nextMode;
      },
    });
    let requestCount = 0;
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission() {
        requestCount++;
        return { decision: "allow" };
      },
    };
    const executor = createPlanModeExecutor({
      events,
      mode: () => mode,
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
    });

    const enterResult = await executor.execute(
      {
        id: createToolCallId("enter-plan-yolo"),
        input: {},
        name: "EnterPlanMode",
      },
      { traceContext },
    );
    const exitResult = await executor.execute(
      {
        id: createToolCallId("exit-plan-yolo"),
        input: { plan: "1. Implement the change\n2. Run tests" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(enterResult.success).toBe(true);
    expect(exitResult.success).toBe(true);
    expect(enterResult.output).toMatchObject({ mode: "plan", previousMode: "yolo" });
    expect(exitResult.output).toMatchObject({ mode: "yolo", previousMode: "plan" });
    expect(mode).toBe("yolo");
    expect(prePlanMode).toBeUndefined();
    expect(requestCount).toBe(1);
    expect(events.map((event) => event.type)).toEqual([
      SessionEventType.ToolCallStarted,
      SessionEventType.ToolCallResult,
      SessionEventType.PermissionRequested,
      SessionEventType.PermissionResolved,
      SessionEventType.ToolCallStarted,
      SessionEventType.ToolCallResult,
    ]);
  });

  it("exits plan mode back to edit mode after approval", async () => {
    const sessionId = createSessionId("edit-plan-mode");
    const turnId = createTurnId("edit-plan-mode");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "edit";
    let prePlanMode: Exclude<CollaborationMode, "plan"> | undefined;
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => prePlanMode,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: (nextMode) => {
        prePlanMode = nextMode;
      },
    });
    let requestCount = 0;
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission() {
        requestCount++;
        return { decision: "allow" };
      },
    };
    const executor = createPlanModeExecutor({
      events,
      mode: () => mode,
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
    });

    const enterResult = await executor.execute(
      {
        id: createToolCallId("enter-plan-edit"),
        input: {},
        name: "EnterPlanMode",
      },
      { traceContext },
    );
    const exitResult = await executor.execute(
      {
        id: createToolCallId("exit-plan-edit"),
        input: { plan: "1. Implement the change\n2. Run tests" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(enterResult.output).toMatchObject({ mode: "plan", previousMode: "edit" });
    expect(exitResult.output).toMatchObject({ mode: "edit", previousMode: "plan" });
    expect(mode).toBe("edit");
    expect(prePlanMode).toBeUndefined();
    expect(requestCount).toBe(1);
  });

  it("does not ask for ExitPlanMode approval outside plan mode", async () => {
    const sessionId = createSessionId("exit-plan-mode-denied");
    const turnId = createTurnId("exit-plan-mode-denied");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    let requestCount = 0;
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission() {
        requestCount++;
        return { decision: "allow" };
      },
    };

    const result = await createPlanModeExecutor({
      events: [],
      mode: () => "build",
      permissionBroker,
      sessionId,
      sessionModePort: createSessionModePort({
        getMode: () => "build",
        getPrePlanMode: () => undefined,
        setMode: () => {},
        setPrePlanMode: () => {},
      }),
      traceContext,
      turnId,
    }).execute(
      {
        id: createToolCallId("exit-plan-denied"),
        input: { plan: "A plan that should not be approved outside plan mode." },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("ExitPlanMode can only be used");
    expect(requestCount).toBe(0);
  });

  it("exits plan mode when approved plan file write fails", async () => {
    const sessionId = createSessionId("exit-plan-write-fails");
    const turnId = createTurnId("exit-plan-write-fails");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "plan";
    let prePlanMode: Exclude<CollaborationMode, "plan"> | undefined = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => prePlanMode,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: (nextMode) => {
        prePlanMode = nextMode;
      },
    });
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission() {
        return { decision: "allow", reason: "approved" };
      },
    };
    const baseFileSystemPort = new MemoryFileSystem({});
    const fileSystemPort: FileSystemPort = {
      ...baseFileSystemPort,
      async writeTextFile() {
        throw new Error("disk is read-only for plan file");
      },
    };

    const result = await createPlanModeExecutor({
      events,
      fileSystemPort,
      mode: () => mode,
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
      workspaceRoot: "/workspace/project",
    }).execute(
      {
        id: createToolCallId("exit-plan-write-fails"),
        input: {
          plan: "1. This plan should still exit if file persistence fails.",
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.modelContent).toContain("User has approved your plan");
    expect(result.modelContent).toContain(
      "1. This plan should still exit if file persistence fails.",
    );
    expect(mode).toBe("build");
    expect(prePlanMode).toBeUndefined();
  });

  it("keeps plan mode active when approved plan file write is cancelled", async () => {
    const sessionId = createSessionId("exit-plan-write-cancelled");
    const turnId = createTurnId("exit-plan-write-cancelled");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "plan";
    let prePlanMode: Exclude<CollaborationMode, "plan"> | undefined = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => prePlanMode,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: (nextMode) => {
        prePlanMode = nextMode;
      },
    });
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission() {
        return { decision: "allow", reason: "approved" };
      },
    };
    const baseFileSystemPort = new MemoryFileSystem({});
    const fileSystemPort: FileSystemPort = {
      ...baseFileSystemPort,
      async writeTextFile(request) {
        throw createFileSystemError({
          code: "cancelled",
          message: "plan file write was cancelled",
          path: request.path,
        });
      },
    };

    const result = await createPlanModeExecutor({
      events,
      fileSystemPort,
      mode: () => mode,
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
      workspaceRoot: "/workspace/project",
    }).execute(
      {
        id: createToolCallId("exit-plan-write-cancelled"),
        input: {
          plan: "1. Cancelled persistence should not exit plan mode.",
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe("tool_cancelled");
    expect(mode).toBe("plan");
    expect(prePlanMode).toBe("build");
  });
});

describe("ExitPlanMode review gate stages", () => {
  const writeCapability = {
    destructive: false,
    needsApproval: true,
    readOnly: false,
    riskLevel: "medium" as const,
    sideEffectScope: "workspace" as const,
  };

  function setup(
    overrides: {
      permResponse?: Record<string, unknown>;
      onPermission?: (input: unknown) => Promise<void> | void;
      registryExtra?: ToolEntry[];
    } = {},
  ) {
    const sessionId = createSessionId("plan-review-gate");
    const turnId = createTurnId("plan-review-gate");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "plan";
    let prePlanMode: Exclude<CollaborationMode, "plan"> | undefined = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => prePlanMode,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: (nextMode) => {
        prePlanMode = nextMode;
      },
    });
    const brokerRequests: unknown[] = [];
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission(request) {
        brokerRequests.push(request.input);
        await overrides.onPermission?.(request.input);
        return (overrides.permResponse ?? { decision: "allow" }) as never;
      },
    };
    const executor = createPlanModeExecutor({
      events,
      mode: () => mode,
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
      extraEntries: overrides.registryExtra,
      workspaceRoot: join(process.cwd(), "plan-review-placeholder"),
    });
    return {
      executor,
      events,
      brokerRequests,
      sessionModePort,
      sessionId,
      traceContext,
      turnId,
      getMode: () => mode,
    };
  }

  it("keeps plan mode and source-write denial after spec approveContinue", async () => {
    const { executor, brokerRequests, traceContext, getMode } = setup({
      permResponse: { decision: "allow", reviewAction: "approveContinue" },
    });

    const result = await executor.execute(
      {
        id: createToolCallId("spec-condition"),
        input: {
          plan: "Implement the spec in two tickets.",
          stage: "spec",
          artifacts: [],
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      approved: true,
      mode: "plan",
      planEnabled: true,
      reviewAction: "approveContinue",
      stage: "spec",
      stayedInPlanMode: true,
    });
    expect(result.modelContent).toContain('stage="tickets"');
    expect(getMode()).toBe("plan");
    expect(brokerRequests[0]).toMatchObject({
      reviewGate: { artifacts: [], stage: "spec", view: "document" },
      stage: "spec",
    });

    // 仍留在 Plan 态：源码写入继续被 Plan 闸门拒绝。
    const permission = new PermissionService(defaultPermissionConfig).checkPermission(
      {
        input: { content: "x", file_path: join(process.cwd(), "src", "index.ts") },
        mode: "plan",
        planEnabled: true,
        riskLevel: "medium",
        toolName: "Write",
        workingDirectory: join(process.cwd(), "plan-review-placeholder"),
        workspaceRoot: join(process.cwd(), "plan-review-placeholder"),
      },
      writeCapability,
    );
    expect(permission).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
  });

  it("treats a plain approval of a spec review as continue-in-plan (clients without stage buttons)", async () => {
    const { executor, traceContext, getMode } = setup({
      permResponse: { decision: "allow" },
    });

    const result = await executor.execute(
      {
        id: createToolCallId("spec-plain-approve"),
        input: { plan: "Spec only", stage: "spec", artifacts: [] },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      reviewAction: "approveContinue",
      stage: "spec",
      stayedInPlanMode: true,
      planEnabled: true,
    });
    expect(getMode()).toBe("plan");
  });

  it("exits plan mode after tickets approveImplement", async () => {
    const { executor, traceContext, getMode } = setup({
      permResponse: { decision: "allow", reviewAction: "approveImplement" },
    });

    const result = await executor.execute(
      {
        id: createToolCallId("tickets-implement"),
        input: {
          plan: "Tickets: T1 -> T2",
          stage: "tickets",
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      mode: "build",
      previousMode: "plan",
      reviewAction: "approveImplement",
      stage: "tickets",
      stayedInPlanMode: false,
    });
    expect(getMode()).toBe("build");
  });

  it("keeps plan mode for saveOnly and stops the turn after the result", async () => {
    const { executor, traceContext, getMode } = setup({
      permResponse: { decision: "allow", reviewAction: "saveOnly" },
    });

    const result = await executor.execute(
      {
        id: createToolCallId("plan-save-only"),
        input: {
          plan: "Save this plan for later.",
          stage: "plan",
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      mode: "plan",
      planEnabled: true,
      reviewAction: "saveOnly",
      stayedInPlanMode: true,
    });
    expect(result.modelContent).toContain("save this plan without implementing");
    expect(result.turnControl).toEqual({
      reason: "plan_review_save_only",
      stopTurnAfterResult: true,
    });
    expect(getMode()).toBe("plan");
  });

  it("keeps plan mode when refine feedback denies ExitPlanMode", async () => {
    const { executor, traceContext, getMode } = setup({
      permResponse: {
        decision: "deny",
        reason: "Add rollout steps.",
        reasonSource: "plan_approval_feedback",
      },
    });

    const result = await executor.execute(
      {
        id: createToolCallId("spec-refine"),
        input: { plan: "Spec v1", stage: "spec" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      reasonSource: "plan_approval_feedback",
      type: "permission_denied",
    });
    expect(getMode()).toBe("plan");
  });

  it("rejects artifacts outside the plan whitelist before requesting approval", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-plan-review-"));
    try {
      mkdirSync(join(workspace, "src"), { recursive: true });
      mkdirSync(join(workspace, "docs", "issues"), { recursive: true });
      writeFileSync(join(workspace, "src", "index.ts"), "export const x = 1;");
      const sessionId = createSessionId("plan-review-invalid-artifact");
      const turnId = createTurnId("plan-review-invalid-artifact");
      const traceContext = createRootTraceContext({ sessionId, turnId });
      let mode: CollaborationMode = "plan";
      const brokerRequests: unknown[] = [];
      const executor = createPlanModeExecutor({
        events: [],
        mode: () => mode,
        permissionBroker: {
          async requestPermission(request) {
            brokerRequests.push(request.input);
            return { decision: "allow" };
          },
        },
        sessionId,
        sessionModePort: createSessionModePort({
          getMode: () => mode,
          getPrePlanMode: () => "build",
          setMode: (next) => {
            mode = next;
          },
          setPrePlanMode: () => {},
        }),
        traceContext,
        turnId,
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });

      for (const artifact of ["src/index.ts", "../outside/leak.md", "docs/issues/missing.md"]) {
        const result = await executor.execute(
          {
            id: createToolCallId(`invalid-${artifact}`),
            input: { plan: "Spec", stage: "spec", artifacts: [artifact] },
            name: "ExitPlanMode",
          },
          { traceContext },
        );
        expect(result.success, artifact).toBe(false);
        expect(result.error?.message, artifact).toContain("Invalid plan artifact path");
      }
      expect(brokerRequests).toHaveLength(0);
      expect(mode).toBe("plan");
    } finally {
      rmSync(workspace, { force: true, recursive: true });
    }
  });

  it("records artifact hashes in reviewGate and rejects approval after artifact mutation", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-plan-review-mutation-"));
    try {
      mkdirSync(join(workspace, "docs", "issues"), { recursive: true });
      const specPath = join(workspace, "docs", "issues", "spec.md");
      writeFileSync(specPath, "# Spec v1");
      const sessionId = createSessionId("plan-review-artifact-changed");
      const turnId = createTurnId("plan-review-artifact-changed");
      const traceContext = createRootTraceContext({ sessionId, turnId });
      let mode: CollaborationMode = "plan";
      let capturedInput: any;
      let mutatedPath = "";
      const executor = createPlanModeExecutor({
        events: [],
        mode: () => mode,
        permissionBroker: {
          async requestPermission(request) {
            capturedInput = request.input;
            // 模拟审批挂起期间规划产物被外部修改，随后用户提交旧批准。
            writeFileSync(specPath, "# Spec v2");
            mutatedPath = specPath;
            return { decision: "allow", reviewAction: "approveContinue" };
          },
        },
        sessionId,
        sessionModePort: createSessionModePort({
          getMode: () => mode,
          getPrePlanMode: () => "build",
          setMode: (next) => {
            mode = next;
          },
          setPrePlanMode: () => {},
        }),
        traceContext,
        turnId,
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });

      const result = await executor.execute(
        {
          id: createToolCallId("artifact-changed"),
          input: {
            plan: "Spec review",
            stage: "spec",
            artifacts: ["docs/issues/spec.md"],
          },
          name: "ExitPlanMode",
        },
        { traceContext },
      );

      expect(capturedInput.reviewGate).toMatchObject({
        stage: "spec",
        view: "document",
      });
      expect(capturedInput.reviewGate.artifacts).toEqual([
        { contentHash: expect.stringMatching(/^[0-9a-f]{64}$/u), path: mutatedPath },
      ]);
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain("Plan artifacts changed after review");
      expect(mode).toBe("plan");
    } finally {
      rmSync(workspace, { force: true, recursive: true });
    }
  });
});

function createPlanModeExecutor(input: {
  events: SessionEvent[];
  extraEntries?: ToolEntry[];
  fileSystemPort?: FileSystemPort;
  mode: () => CollaborationMode;
  permissionBroker: PermissionBrokerPort;
  sessionId: ReturnType<typeof createSessionId>;
  sessionModePort: SessionModePort;
  traceContext: ReturnType<typeof createRootTraceContext>;
  turnId: ReturnType<typeof createTurnId>;
  workingDirectory?: string;
  workspaceRoot?: string;
}) {
  const registry = createToolRegistry();
  registry.register(enterPlanModeToolEntry);
  registry.register(exitPlanModeToolEntry);
  for (const entry of input.extraEntries ?? []) registry.register(entry);

  return createToolExecutor({
    emitEvent: async (event) => {
      input.events.push(event);
    },
    fileSystemPort: input.fileSystemPort ?? new MemoryFileSystem({}),
    getMode: input.mode,
    permissionBroker: input.permissionBroker,
    permissionService: new PermissionService(defaultPermissionConfig),
    registry,
    sessionId: input.sessionId,
    sessionModePort: input.sessionModePort,
    traceContext: input.traceContext,
    turnId: input.turnId,
    workingDirectory: input.workingDirectory ?? "/workspace/project",
    workspaceRoot: input.workspaceRoot ?? "/workspace/project",
  });
}

function createSessionModePort(state: {
  getMode: () => CollaborationMode;
  getPrePlanMode: () => Exclude<CollaborationMode, "plan"> | undefined;
  setMode: (mode: CollaborationMode) => void;
  setPrePlanMode: (mode: Exclude<CollaborationMode, "plan"> | undefined) => void;
}): SessionModePort {
  return {
    getMode: state.getMode,
    getPrePlanMode: state.getPrePlanMode,
    async enterPlanMode() {
      const previousMode = state.getMode();
      if (previousMode !== "plan") {
        state.setPrePlanMode(previousMode);
      }
      state.setMode("plan");
      return { mode: "plan", previousMode };
    },
    async exitPlanMode() {
      if (state.getMode() !== "plan") {
        throw new Error("not in plan mode");
      }
      const mode = state.getPrePlanMode() ?? "build";
      state.setPrePlanMode(undefined);
      state.setMode(mode);
      return { mode, previousMode: "plan" };
    },
  };
}
