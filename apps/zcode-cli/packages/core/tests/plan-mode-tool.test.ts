import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CoreErrorType,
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
import {
  PermissionService,
  defaultPermissionConfig,
  type PermissionConfig,
} from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { enterPlanModeToolEntry, exitPlanModeToolEntry } from "../src/tool/handlers/plan-mode.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { resolveApprovedPlanFilePath } from "../src/runtime/helpers/plan-file-continuity.js";
import { MemoryFileSystem } from "./memory-test-utils.js";

function createLinkingDir(target: string, linkPath: string): void {
  try {
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch {
    symlinkSync(target, linkPath, "dir");
  }
}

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

  it("presents ExitPlanMode as a non-blocking card in Native mode without asking or approving", async () => {
    const sessionId = createSessionId("exit-plan-mode");
    const turnId = createTurnId("exit-plan-mode");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const toolCallId = createToolCallId("exit-plan");
    const events: SessionEvent[] = [];
    const mode: CollaborationMode = "build";
    const sessionModePort = createSessionModePort({
      getMode: () => mode,
      getPrePlanMode: () => undefined,
      setMode: () => {},
      setPrePlanMode: () => {},
    });
    let requestCount = 0;
    const permissionBroker: PermissionBrokerPort = {
      async requestPermission() {
        requestCount++;
        return { decision: "allow", reason: "approved" };
      },
    };
    const fileSystemPort = new MemoryFileSystem({});
    const plan = "\n  1. Update the service boundary\n2. Add tests\n\n";

    const dataBaseDir = join("/data");
    const result = await createPlanModeExecutor({
      dataBaseDir,
      events,
      fileSystemPort,
      mode: () => mode,
      permissionBroker,
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
      workspaceKey: "/workspace/project",
    }).execute(
      {
        id: toolCallId,
        input: { plan },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      approved: false,
      presented: true,
      mode: "build",
      plan,
      previousMode: "build",
      label: "Plan",
      hasNextStage: false,
    });
    expect(result.output).not.toHaveProperty("reviewAction");
    expect(result.turnControl).toEqual({
      reason: "plan_presented",
      stopTurnAfterResult: true,
    });
    expect(result.modelContent).toContain("Presented the Plan");
    expect(result.modelContent).toContain("wait for the user's next message");
    expect(result.modelContent).not.toContain("User has approved");
    expect(requestCount).toBe(0);
    // 计划文件外迁到 <dataBaseDir>/.zcode/plans/<workspace-key>/，绝不写入 workspaceRoot/.zcode/plans/。
    const planPath = resolveApprovedPlanFilePath({
      dataBaseDir,
      sessionId,
      workspaceKey: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });
    expect(planPath.replace(/\\/g, "/")).toMatch(
      /^(?:[A-Za-z]:)?\/data\/\.zcode\/plans\/project-[0-9a-f]{12}\/plan-sess_exit-plan-mode\.md$/u,
    );
    expect(fileSystemPort.files[planPath]).toBe(plan);
    expect(
      Object.keys(fileSystemPort.files).some((key) =>
        key.replace(/\\/g, "/").startsWith("/workspace/project/.zcode/plans/"),
      ),
    ).toBe(false);
    expect(events.map((event) => event.type)).toEqual([
      SessionEventType.ToolCallStarted,
      SessionEventType.ToolCallResult,
    ]);
  });

  it("presents ExitPlanMode in YOLO without asking and keeps the execution policy", async () => {
    const sessionId = createSessionId("yolo-review-card");
    const turnId = createTurnId("yolo-review-card");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const mode: CollaborationMode = "yolo";
    let requestCount = 0;
    const result = await createPlanModeExecutor({
      events: [],
      mode: () => mode,
      permissionBroker: {
        async requestPermission() {
          requestCount++;
          return { decision: "allow" };
        },
      },
      sessionId,
      sessionModePort: createSessionModePort({
        getMode: () => mode,
        getPrePlanMode: () => undefined,
        setMode: () => {},
        setPrePlanMode: () => {},
      }),
      traceContext,
      turnId,
    }).execute(
      {
        id: createToolCallId("exit-plan-yolo"),
        input: { plan: "1. Implement the change\n2. Run tests" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({
      approved: false,
      presented: true,
      mode: "yolo",
      previousMode: "yolo",
    });
    expect(result.turnControl).toEqual({
      reason: "plan_presented",
      stopTurnAfterResult: true,
    });
    expect(requestCount).toBe(0);
  });

  it("allows ExitPlanMode in Native mode outside plan mode (no mode.plan.exitOnly rejection)", async () => {
    const sessionId = createSessionId("exit-plan-mode-native");
    const turnId = createTurnId("exit-plan-mode-native");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    let requestCount = 0;
    const result = await createPlanModeExecutor({
      events: [],
      mode: () => "build",
      permissionBroker: {
        async requestPermission() {
          requestCount++;
          return { decision: "allow" };
        },
      },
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
        input: { plan: "A deliverable to present in Native mode.", label: "Design" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(requestCount).toBe(0);
    expect(result.output).toMatchObject({
      approved: false,
      presented: true,
      label: "Design",
    });
  });

  it("presents ExitPlanMode in Intent mode without granting an IntentGrant or leaving Intent", async () => {
    const sessionId = createSessionId("intent-review-display");
    const turnId = createTurnId("intent-review-display");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const grantedScopes: string[] = [];
    const sessionModePort = createSessionModePort({
      getMode: () => "build",
      getPrePlanMode: () => undefined,
      setMode: () => {},
      setPrePlanMode: () => {},
      governanceMode: "intent",
      grantedScopes,
    });
    let requestCount = 0;
    const result = await createPlanModeExecutor({
      events: [],
      mode: () => "build",
      permissionBroker: {
        async requestPermission() {
          requestCount++;
          return { decision: "allow", reviewAction: "approveImplement" };
        },
      },
      sessionId,
      sessionModePort,
      traceContext,
      turnId,
    }).execute(
      {
        id: createToolCallId("intent-display"),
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
    expect(requestCount).toBe(0);
    expect(grantedScopes).toEqual([]);
    expect(result.output).toMatchObject({
      approved: false,
      presented: true,
      label: "Intent",
    });
    expect(result.output).not.toHaveProperty("intentGrant");
    expect(result.output).not.toHaveProperty("reviewAction");
    expect(result.modelContent).not.toContain("User has approved");
    expect(result.turnControl).toEqual({
      reason: "plan_presented",
      stopTurnAfterResult: true,
    });
    // 真实越界源码写入在 Intent 下直接 deny，不被展示工具放宽，也不再授予意图租约。
    const workspace = join(process.cwd(), "plan-review-placeholder");
    const permission = new PermissionService(defaultPermissionConfig).checkPermission(
      {
        input: { content: "x", file_path: join(workspace, "src", "index.ts") },
        mode: "build",
        governanceMode: "intent",
        riskLevel: "medium",
        toolName: "Write",
        workingDirectory: workspace,
        workspaceRoot: workspace,
      },
      {
        destructive: false,
        needsApproval: true,
        readOnly: false,
        riskLevel: "medium",
        sideEffectScope: "workspace",
      },
    );
    expect(permission).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.intent.directProjectMutationDenied",
    });
  });

  it("still presents the card when plan file persistence fails", async () => {
    const sessionId = createSessionId("exit-plan-write-fails");
    const turnId = createTurnId("exit-plan-write-fails");
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const baseFileSystemPort = new MemoryFileSystem({});
    const fileSystemPort: FileSystemPort = {
      ...baseFileSystemPort,
      async writeTextFile() {
        throw new Error("disk is read-only for plan file");
      },
    };

    const result = await createPlanModeExecutor({
      events: [],
      fileSystemPort,
      mode: () => "build",
      permissionBroker: {
        async requestPermission() {
          return { decision: "allow", reason: "approved" };
        },
      },
      sessionId,
      sessionModePort: createSessionModePort({
        getMode: () => "build",
        getPrePlanMode: () => undefined,
        setMode: () => {},
        setPrePlanMode: () => {},
      }),
      traceContext,
      turnId,
      workspaceRoot: "/workspace/project",
    }).execute(
      {
        id: createToolCallId("exit-plan-write-fails"),
        input: {
          plan: "1. This plan should still present if file persistence fails.",
        },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({ approved: false, presented: true });
    expect(result.modelContent).toContain("Presented the Plan");
    expect(result.modelContent).toContain(
      "1. This plan should still present if file persistence fails.",
    );
  });

  it("fails with tool_cancelled when plan file persistence is cancelled", async () => {
    const sessionId = createSessionId("exit-plan-write-cancelled");
    const turnId = createTurnId("exit-plan-write-cancelled");
    const traceContext = createRootTraceContext({ sessionId, turnId });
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
      events: [],
      fileSystemPort,
      mode: () => "build",
      permissionBroker: {
        async requestPermission() {
          return { decision: "allow", reason: "approved" };
        },
      },
      sessionId,
      sessionModePort: createSessionModePort({
        getMode: () => "build",
        getPrePlanMode: () => undefined,
        setMode: () => {},
        setPrePlanMode: () => {},
      }),
      traceContext,
      turnId,
      workspaceRoot: "/workspace/project",
    }).execute(
      {
        id: createToolCallId("exit-plan-write-cancelled"),
        input: { plan: "1. Cancelled persistence must abort the presentation." },
        name: "ExitPlanMode",
      },
      { traceContext },
    );

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe(CoreErrorType.ToolCancelled);
  });
});

describe("ExitPlanMode presentation metadata and artifacts", () => {
  it("declares a non-blocking session-scoped capability allowed in Native and Intent", () => {
    expect(exitPlanModeToolEntry.requiresUserInteraction).toBe(false);
    expect(exitPlanModeToolEntry.metadata.requiresUserInteraction).toBe(false);
    expect(exitPlanModeToolEntry.metadata.needsApproval).toBe(false);
    expect(exitPlanModeToolEntry.permission?.needsApproval).toBe(false);
    expect(exitPlanModeToolEntry.metadata.allowedInPlanMode).toBe(true);
    expect(exitPlanModeToolEntry.metadata.disallowedToolsAlwaysApply).toBe(true);
  });

  it("maps free label or legacy stage to a single label and strips forged review fields", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "zcode-plan-label-"));
    try {
      const resolveInput = exitPlanModeToolEntry.resolveInput;
      expect(resolveInput).toBeTypeOf("function");
      const resolution = await resolveInput!(
        {
          plan: "Spec body",
          stage: "spec",
          artifacts: [],
          reviewGate: { label: "Forged", artifacts: [], view: "document" },
          reviewAction: "approveImplement",
        },
        { workingDirectory: workspace, workspaceRoot: workspace, runtimeScope: "main" },
      );
      expect(resolution.result).toBe(true);
      if (!resolution.result) return;
      const input = resolution.input as Record<string, unknown>;
      expect(input.reviewGate).toMatchObject({
        stage: "spec",
        label: "Spec",
        hasNextStage: true,
        view: "document",
        artifacts: [],
      });
      expect(input.label).toBe("Spec");
      expect(input).not.toHaveProperty("reviewAction");
    } finally {
      rmSync(workspace, { force: true, recursive: true });
    }

    const { executor, traceContext } = setup();
    const freeLabel = await executor.execute(
      {
        id: createToolCallId("free-label"),
        input: { plan: "- [ ] Ticket 1\n- [ ] Ticket 2", label: "PRD", hasNextStage: true },
        name: "ExitPlanMode",
      },
      { traceContext },
    );
    expect(freeLabel.success).toBe(true);
    expect(freeLabel.output).toMatchObject({
      approved: false,
      presented: true,
      label: "PRD",
      hasNextStage: true,
    });

    const tickets = await executor.execute(
      {
        id: createToolCallId("tickets-stage"),
        input: { plan: "Tickets: T1 -> T2", stage: "tickets" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );
    expect(tickets.output).toMatchObject({
      approved: false,
      presented: true,
      stage: "tickets",
      label: "Tickets",
      hasNextStage: false,
    });
  });

  it("allows read-only artifacts inside the workspace and Gen UI dir, and rejects the removed experiments dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-plan-artifacts-"));
    try {
      const workspace = join(root, "repo");
      const legacyExperiments = join(root, "data", ".zcode", "experiments", "repo-0123456789ab");
      const genUi = join(root, "gen-ui");
      mkdirSync(join(workspace, "src"), { recursive: true });
      mkdirSync(join(workspace, "docs", "issues"), { recursive: true });
      mkdirSync(legacyExperiments, { recursive: true });
      mkdirSync(genUi, { recursive: true });
      writeFileSync(join(workspace, "src", "index.ts"), "export const x = 1;");
      writeFileSync(join(workspace, "docs", "issues", "spec.md"), "# Spec");
      writeFileSync(join(legacyExperiments, "prototype.html"), "<html>ok</html>");
      writeFileSync(join(genUi, "index.html"), "<html>gen</html>");

      const resolveInput = exitPlanModeToolEntry.resolveInput!;
      const rejectedLegacy = await resolveInput(
        {
          plan: "Plan with legacy experiments artifact",
          artifacts: [join(legacyExperiments, "prototype.html")],
        },
        {
          workingDirectory: workspace,
          workspaceRoot: workspace,
          genUiOutputDirectory: genUi,
          runtimeScope: "main",
        },
      );
      expect(rejectedLegacy.result).toBe(false);

      const resolved = await resolveInput(
        {
          plan: "Plan with artifacts",
          label: "Spec",
          artifacts: ["src/index.ts", "docs/issues/spec.md", join(genUi, "index.html")],
        },
        {
          workingDirectory: workspace,
          workspaceRoot: workspace,
          genUiOutputDirectory: genUi,
          runtimeScope: "main",
        },
      );
      expect(resolved.result).toBe(true);
      if (!resolved.result) return;
      const reviewGate = (resolved.input as Record<string, unknown>).reviewGate as {
        artifacts: Array<{ path: string; contentHash: string }>;
      };
      expect(reviewGate.artifacts).toHaveLength(3);
      expect(reviewGate.artifacts.map((artifact) => artifact.path)).toEqual([
        join(workspace, "src", "index.ts"),
        join(workspace, "docs", "issues", "spec.md"),
        join(genUi, "index.html"),
      ]);
      expect(
        reviewGate.artifacts.every((artifact) => /^[0-9a-f]{64}$/u.test(artifact.contentHash)),
      ).toBe(true);

      const { executor, traceContext, brokerRequests } = setup({
        workingDirectory: workspace,
        workspaceRoot: workspace,
        genUiOutputDirectory: genUi,
      });
      const result = await executor.execute(
        {
          id: createToolCallId("artifact-ok"),
          input: { plan: "Plan", artifacts: ["src/index.ts"] },
          name: "ExitPlanMode",
        },
        { traceContext },
      );
      expect(result.success).toBe(true);
      expect(result.output).toMatchObject({ approved: false, presented: true });
      expect(brokerRequests).toHaveLength(0);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("rejects missing, directory, out-of-workspace, symlink escape, and subagent artifacts", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-plan-artifacts-reject-"));
    try {
      const workspace = join(root, "repo");
      const outside = join(root, "outside");
      mkdirSync(join(workspace, "src"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(workspace, "src", "index.ts"), "export const x = 1;");
      writeFileSync(join(outside, "leak.md"), "# secret");
      writeFileSync(join(workspace, "src", "leak-link.md"), "# link");
      const escapeLink = join(workspace, "src", "escape");
      createLinkingDir(outside, escapeLink);

      const { executor, traceContext, brokerRequests } = setup({
        workingDirectory: workspace,
        workspaceRoot: workspace,
      });
      const rejectedArtifacts = [
        "../outside/leak.md",
        join(outside, "leak.md"),
        "src/missing.ts",
        "src",
        "src/escape/leak.md",
      ];
      for (const artifact of rejectedArtifacts) {
        const result = await executor.execute(
          {
            id: createToolCallId(`reject-${artifact}`),
            input: { plan: "Plan", artifacts: [artifact] },
            name: "ExitPlanMode",
          },
          { traceContext },
        );
        expect(result.success, artifact).toBe(false);
        expect(result.error?.message, artifact).toContain("Invalid review artifact path");
      }

      const subagent = await exitPlanModeToolEntry.resolveInput!(
        { plan: "Plan", artifacts: ["src/index.ts"] },
        {
          workingDirectory: workspace,
          workspaceRoot: workspace,
          runtimeScope: "subagent",
        },
      );
      expect(subagent.result).toBe(false);
      if (!subagent.result) {
        expect(subagent.message).toContain("Subagents cannot submit plan review artifacts");
      }
      expect(brokerRequests).toHaveLength(0);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("still denies ExitPlanMode through disallowedTools and readOnlyVerify", async () => {
    const { executor, traceContext, brokerRequests } = setup({
      permissionConfig: {
        ...defaultPermissionConfig,
        disallowedTools: new Set(["ExitPlanMode"]),
      },
      mode: "yolo",
    });
    const disallowed = await executor.execute(
      {
        id: createToolCallId("exit-disallowed"),
        input: { plan: "Plan" },
        name: "ExitPlanMode",
      },
      { traceContext },
    );
    expect(disallowed.success).toBe(false);
    expect(disallowed.error?.message).toContain("denied");
    expect(brokerRequests).toHaveLength(0);

    const readOnly = setup({
      permissionConfig: { ...defaultPermissionConfig, readOnlyVerify: true },
    });
    const readOnlyDenied = await readOnly.executor.execute(
      {
        id: createToolCallId("exit-readonly"),
        input: { plan: "Plan" },
        name: "ExitPlanMode",
      },
      { traceContext: readOnly.traceContext },
    );
    expect(readOnlyDenied.success).toBe(false);
    expect(readOnlyDenied.error?.message).toContain("read-only verification mode");
  });
});

function setup(
  overrides: {
    mode?: CollaborationMode;
    permissionConfig?: PermissionConfig;
    workingDirectory?: string;
    workspaceRoot?: string;
    genUiOutputDirectory?: string;
    dataBaseDir?: string;
    workspaceKey?: string;
    registryExtra?: ToolEntry[];
  } = {},
) {
  const sessionId = createSessionId("plan-presentation");
  const turnId = createTurnId("plan-presentation");
  const traceContext = createRootTraceContext({ sessionId, turnId });
  const events: SessionEvent[] = [];
  const mode: CollaborationMode = overrides.mode ?? "build";
  const governanceMode: "native" | "intent" = "intent";
  const grantedScopes: string[] = [];
  const sessionModePort = createSessionModePort({
    getMode: () => mode,
    getPrePlanMode: () => undefined,
    setMode: () => {},
    setPrePlanMode: () => {},
    governanceMode,
    grantedScopes,
  });
  const brokerRequests: unknown[] = [];
  const permissionBroker: PermissionBrokerPort = {
    async requestPermission(request) {
      brokerRequests.push(request.input);
      return { decision: "allow" };
    },
  };
  const executor = createPlanModeExecutor({
    events,
    mode: () => mode,
    permissionBroker,
    permissionConfig: overrides.permissionConfig,
    sessionId,
    sessionModePort,
    traceContext,
    turnId,
    extraEntries: overrides.registryExtra,
    workingDirectory: overrides.workingDirectory ?? join(process.cwd(), "plan-placeholder"),
    workspaceRoot: overrides.workspaceRoot ?? join(process.cwd(), "plan-placeholder"),
    genUiOutputDirectory: overrides.genUiOutputDirectory,
    dataBaseDir: overrides.dataBaseDir,
    workspaceKey: overrides.workspaceKey,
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

function createPlanModeExecutor(input: {
  events: SessionEvent[];
  extraEntries?: ToolEntry[];
  fileSystemPort?: FileSystemPort;
  mode: () => CollaborationMode;
  permissionBroker: PermissionBrokerPort;
  permissionConfig?: PermissionConfig;
  sessionId: ReturnType<typeof createSessionId>;
  sessionModePort: SessionModePort;
  traceContext: ReturnType<typeof createRootTraceContext>;
  turnId: ReturnType<typeof createTurnId>;
  workingDirectory?: string;
  workspaceRoot?: string;
  genUiOutputDirectory?: string;
  dataBaseDir?: string;
  workspaceKey?: string;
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
    permissionService: new PermissionService(input.permissionConfig ?? defaultPermissionConfig),
    registry,
    sessionId: input.sessionId,
    sessionModePort: input.sessionModePort,
    traceContext: input.traceContext,
    turnId: input.turnId,
    workingDirectory: input.workingDirectory ?? "/workspace/project",
    workspaceRoot: input.workspaceRoot ?? "/workspace/project",
    ...(input.dataBaseDir === undefined ? {} : { dataBaseDir: input.dataBaseDir }),
    ...(input.workspaceKey === undefined ? {} : { workspaceKey: input.workspaceKey }),
    ...(input.genUiOutputDirectory
      ? { getGenUiOutputDirectory: () => input.genUiOutputDirectory }
      : {}),
  });
}

function createSessionModePort(state: {
  getMode: () => CollaborationMode;
  getPrePlanMode: () => Exclude<CollaborationMode, "plan"> | undefined;
  setMode: (mode: CollaborationMode) => void;
  setPrePlanMode: (mode: Exclude<CollaborationMode, "plan"> | undefined) => void;
  governanceMode?: "native" | "intent";
  intentCommandRunAuthorized?: boolean;
}): SessionModePort {
  const isIntent = () => (state.governanceMode ?? "native") === "intent";
  return {
    getMode: state.getMode,
    getPrePlanMode: state.getPrePlanMode,
    isPlanEnabled: () => isIntent(),
    getGovernanceMode: () => (isIntent() ? "intent" : "native"),
    isIntentCommandRunAuthorized: () => state.intentCommandRunAuthorized === true,
    grantIntentCommandRun() {
      state.intentCommandRunAuthorized = true;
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
