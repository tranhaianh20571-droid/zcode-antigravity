import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

describe("review/confirm card tools", () => {
  it("retires EnterPlanMode: returns a stable retirement notice without switching modes", async () => {
    const sessionId = createSessionId("enter-plan-mode");
    const turnId = createTurnId("enter-plan-mode");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const toolCallId = createToolCallId("enter-plan");
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => undefined,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: () => {},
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
    expect(result.modelContent).toContain("EnterPlanMode is retired.");
    expect(result.modelContent).toContain("Native / Intent");
    expect(mode).toBe("build");
    expect(requestCount).toBe(0);
  });

  it("requests approval for ExitPlanMode in Native mode and returns the approved deliverable", async () => {
    const sessionId = createSessionId("exit-plan-mode");
    const turnId = createTurnId("exit-plan-mode");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const toolCallId = createToolCallId("exit-plan");
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => undefined,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: () => {},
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
      previousMode: "build",
    });
    expect(result.modelContent).toContain("User has approved");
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
    expect(events.map((event) => event.type)).toEqual([
      SessionEventType.PermissionRequested,
      SessionEventType.PermissionResolved,
      SessionEventType.ToolCallStarted,
      SessionEventType.ToolCallResult,
    ]);
  });

  it("still asks for ExitPlanMode approval in YOLO execution policy", async () => {
    const sessionId = createSessionId("yolo-review-card");
    const turnId = createTurnId("yolo-review-card");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "yolo";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => undefined,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: () => {},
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

    const exitResult = await executor.execute(
      {
        id: createToolCallId("exit-plan-yolo"),
        input: { plan: "1. Implement the change\n2. Run tests" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(exitResult.success).toBe(true);
    expect(exitResult.output).toMatchObject({ mode: "yolo", previousMode: "yolo" });
    expect(mode).toBe("yolo");
    expect(requestCount).toBe(1);
  });

  it("exits plan mode back to edit mode after approval (legacy compat)", async () => {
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

    const exitResult = await executor.execute(
      {
        id: createToolCallId("exit-plan-edit"),
        input: { plan: "1. Implement the change\n2. Run tests" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(exitResult.output).toMatchObject({ mode: "edit", previousMode: "edit" });
    expect(mode).toBe("edit");
    expect(requestCount).toBe(1);
  });

  it("allows ExitPlanMode in Native mode outside plan mode (no mode.plan.exitOnly rejection)", async () => {
    const sessionId = createSessionId("exit-plan-mode-native");
    const turnId = createTurnId("exit-plan-mode-native");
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
        id: createToolCallId("exit-plan-native"),
        input: { plan: "A deliverable to confirm in Native mode." },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(requestCount).toBe(1);
    expect(result.output).toMatchObject({ approved: true, label: "Review" });
  });

  it("grants a turn-scoped IntentGrant on approveImplement in Intent mode without leaving Intent", async () => {
    const sessionId = createSessionId("intent-review-grant");
    const turnId = createTurnId("intent-review-grant");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const grantedScopes: string[] = [];
    const grantedOptions: Array<{ summary?: string; targetPaths?: readonly string[] } | undefined> =
      [];
    const sessionModePort = createSessionModePort({
      getMode: () => "build",
      getPrePlanMode: () => undefined,
      setMode: () => {},
      setPrePlanMode: () => {},
      governanceMode: "intent",
      grantedScopes,
      grantedOptions,
    });
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission() {
        return { decision: "allow", reviewAction: "approveImplement" };
      },
    };
    const result = await createPlanModeExecutor({
      events: [],
      mode: () => "build",
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
    }).execute(
      {
        id: createToolCallId("intent-grant"),
        input: {
          plan: "Edit src/a.ts and src/b.ts to fix the bug.",
          label: "Intent",
          intentGrant: {
            scope: "source_files",
            summary: "Fix the bug in A/B",
            targetPaths: ["src/a.ts", "src/b.ts"],
          },
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(grantedScopes).toEqual(["source_files"]);
    expect(grantedOptions).toEqual([
      {
        summary: "Fix the bug in A/B",
        targetPaths: [
          resolve("/workspace/project", "src/a.ts"),
          resolve("/workspace/project", "src/b.ts"),
        ],
      },
    ]);
    expect(result.output).toMatchObject({
      approved: true,
      label: "Intent",
      reviewAction: "approveImplement",
      intentGrant: { scope: "source_files" },
    });
    expect(result.modelContent).toContain("User has approved");
  });

  it("exits plan mode when approved plan file write fails", async () => {
    const sessionId = createSessionId("exit-plan-write-fails");
    const turnId = createTurnId("exit-plan-write-fails");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => undefined,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: () => {},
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
    expect(result.modelContent).toContain("User has approved");
    expect(result.modelContent).toContain(
      "1. This plan should still exit if file persistence fails.",
    );
    expect(mode).toBe("build");
  });

  it("keeps review pending when approved plan file write is cancelled", async () => {
    const sessionId = createSessionId("exit-plan-write-cancelled");
    const turnId = createTurnId("exit-plan-write-cancelled");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const events: SessionEvent[] = [];
    let mode: CollaborationMode = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => undefined,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: () => {},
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
    expect(mode).toBe("build");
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
    let mode: CollaborationMode = "build";
    const grantedScopes: string[] = [];
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => undefined,
      setMode: (nextMode) => {
        mode = nextMode;
      },
      setPrePlanMode: () => {},
      governanceMode: "intent",
      grantedScopes,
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
      grantedScopes,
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
      mode: "build",
      planEnabled: true,
      reviewAction: "approveContinue",
      stage: "spec",
      label: "Spec",
      hasNextStage: true,
      stayedInPlanMode: true,
    });
    expect(result.modelContent).toContain("User approved the Spec review and chose to continue");
    expect(result.modelContent).not.toContain('stage="tickets"');
    expect(getMode()).toBe("build");
    expect(brokerRequests[0]).toMatchObject({
      reviewGate: {
        artifacts: [],
        stage: "spec",
        label: "Spec",
        hasNextStage: true,
        view: "document",
      },
      stage: "spec",
    });
    // 未授予越界源码写入权限：Intent 模式继续走 ask（不是 deny），且没有 intentGrants 时不可自动放行。
    const permission = new PermissionService(defaultPermissionConfig).checkPermission(
      {
        input: { content: "x", file_path: join(process.cwd(), "src", "index.ts") },
        mode: "build",
        governanceMode: "intent",
        riskLevel: "medium",
        toolName: "Write",
        workingDirectory: join(process.cwd(), "plan-review-placeholder"),
        workspaceRoot: join(process.cwd(), "plan-review-placeholder"),
      },
      writeCapability,
    );
    expect(permission).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "mode.intent.sourceWrite",
    });
  });

  it("treats a plain approval on an intermediate stage as approveContinue without granting an intent lease", async () => {
    const { executor, grantedScopes, traceContext, getMode } = setup({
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
      label: "Spec",
      hasNextStage: true,
      stayedInPlanMode: true,
      planEnabled: true,
    });
    expect(grantedScopes).toEqual([]);
    expect(getMode()).toBe("build");
  });

  it("stays in Intent mode after tickets approveImplement (no forced mode switch)", async () => {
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
      previousMode: "build",
      reviewAction: "approveImplement",
      stage: "tickets",
      label: "Tickets",
      stayedInPlanMode: true,
    });
    expect(getMode()).toBe("build");
  });

  it("keeps Intent state for saveOnly and stops the turn after the result", async () => {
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
      mode: "build",
      planEnabled: true,
      reviewAction: "saveOnly",
      stayedInPlanMode: true,
      label: "Plan",
    });
    expect(result.modelContent).toContain("save this Plan without implementing");
    expect(result.turnControl).toEqual({
      reason: "plan_review_save_only",
      stopTurnAfterResult: true,
    });
    expect(getMode()).toBe("build");
  });

  it("rejects refine feedback as a tool error when resolved before handler", async () => {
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
    expect(getMode()).toBe("build");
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
      let mode: CollaborationMode = "build";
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
          getPrePlanMode: () => undefined,
          setMode: (next) => {
            mode = next;
          },
          setPrePlanMode: () => {},
          governanceMode: "intent",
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
        expect(result.error?.message, artifact).toContain("Invalid review artifact path");
      }
      expect(brokerRequests).toHaveLength(0);
      expect(mode).toBe("build");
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
      let mode: CollaborationMode = "build";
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
          getPrePlanMode: () => undefined,
          setMode: (next) => {
            mode = next;
          },
          setPrePlanMode: () => {},
          governanceMode: "intent",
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
        label: "Spec",
        hasNextStage: true,
        view: "document",
      });
      expect(capturedInput.reviewGate.artifacts).toEqual([
        { contentHash: expect.stringMatching(/^[0-9a-f]{64}$/u), path: mutatedPath },
      ]);
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain("Review artifacts changed after review");
      expect(mode).toBe("build");
    } finally {
      rmSync(workspace, { force: true, recursive: true });
    }
  });

  it("supports free label, hasNextStage, adaptive task view and drops forged review fields", async () => {
    const { executor, brokerRequests, traceContext } = setup({
      permResponse: { decision: "allow", reviewAction: "approveContinue" },
    });
    const result = await executor.execute(
      {
        id: createToolCallId("free-label-review"),
        input: {
          plan: "- [ ] Ticket 1: scaffold\n- [ ] Ticket 2: blocked by Ticket 1",
          label: "PRD",
          hasNextStage: true,
          reviewGate: { artifacts: [], view: "document", label: "Forged" },
          reviewAction: "approveImplement",
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );
    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      approved: true,
      label: "PRD",
      hasNextStage: true,
      reviewAction: "approveContinue",
      stayedInPlanMode: true,
    });
    const captured = brokerRequests[0] as Record<string, unknown>;
    expect(captured.reviewGate).toMatchObject({
      label: "PRD",
      hasNextStage: true,
      view: "task_graph",
      artifacts: [],
    });
    expect(captured).not.toHaveProperty("reviewAction");
    expect(captured.reviewGate).not.toHaveProperty("label", "Forged");
    expect(result.modelContent).toContain("User approved the PRD review and chose to continue");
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
  governanceMode?: "native" | "intent";
  grantedScopes?: string[];
  grantedOptions?: Array<{ summary?: string; targetPaths?: readonly string[] } | undefined>;
}): SessionModePort {
  const isIntent = () => (state.governanceMode ?? "native") === "intent";
  return {
    getMode: state.getMode,
    getPrePlanMode: state.getPrePlanMode,
    isPlanEnabled: () => isIntent(),
    getGovernanceMode: () => (isIntent() ? "intent" : "native"),
    grantIntentScopes(scopes, options) {
      state.grantedScopes?.push(...scopes);
      state.grantedOptions?.push(options);
    },
    async enterPlanMode() {
      const previousMode = state.getMode();
      return { mode: previousMode, previousMode };
    },
    async exitPlanMode() {
      const currentMode = state.getMode();
      return { mode: currentMode === "plan" ? "build" : currentMode, previousMode: currentMode };
    },
  };
}
