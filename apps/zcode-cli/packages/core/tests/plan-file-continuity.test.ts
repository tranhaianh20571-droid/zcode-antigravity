import { describe, expect, it } from "vitest";
import { createRootTraceContext, createSessionId, createTurnId } from "@zcode/contracts";
import { resolveWorkspacePlansDir } from "@zcode/shared/managed-worktree";
import { MemoryFileSystem } from "./memory-test-utils.js";
import {
  formatPlanFileReference,
  readApprovedPlanFileReferenceEntry,
  resolveApprovedPlanFilePath,
  resolveLegacyApprovedPlanFilePath,
  writeApprovedPlanFile,
} from "../src/runtime/helpers/plan-file-continuity.js";

describe("plan file continuity", () => {
  it("resolves approved plan file under dataBaseDir/.zcode/plans/<workspace-key> with sanitized session id", () => {
    const path = resolveApprovedPlanFilePath({
      dataBaseDir: "/data",
      sessionId: "session:with/slashes",
      workspaceKey: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });

    const expectedDir = resolveWorkspacePlansDir({
      dataBaseDir: "/data",
      workspaceKey: "/workspace/project",
      workspacePath: "/workspace/project",
    });
    const normalize = (value: string) => value.replace(/\\/g, "/").replace(/^[A-Za-z]:\//u, "/");
    expect(normalize(path)).toBe(`${normalize(expectedDir)}/plan-session-with-slashes.md`);
    expect(normalize(path)).not.toContain("/workspace/project/.zcode/plans");
  });

  it("prefers workspaceIdentity for the deterministic workspace key and never writes inside workspaceRoot", () => {
    const byIdentity = resolveApprovedPlanFilePath({
      dataBaseDir: "/data",
      sessionId: "s1",
      workspaceIdentity: "  remote:ssh:host:/repo  ",
      workspacePath: "/workspace/a",
      workspaceRoot: "/workspace/a",
    });
    const bySameIdentity = resolveApprovedPlanFilePath({
      dataBaseDir: "/data",
      sessionId: "s1",
      workspaceIdentity: "remote:ssh:host:/repo",
      workspacePath: "/workspace/b",
      workspaceRoot: "/workspace/b",
    });
    expect(byIdentity).toBe(bySameIdentity);
    expect(byIdentity.replace(/\\/g, "/")).toMatch(/\/data\/\.zcode\/plans\//u);
  });

  it("writes the approved plan byte-for-byte through FileSystemPort using the deterministic external path", async () => {
    const fileSystemPort = new MemoryFileSystem({});
    const sessionId = createSessionId("plan-file-write");
    const traceContext = createRootTraceContext({
      sessionId,
      turnId: createTurnId("turn-plan-file-write"),
    });
    const approvedPlan = "\n  1. Read current code\n2. Add compact reminder\n\n";

    const result = await writeApprovedPlanFile({
      dataBaseDir: "/data",
      fileSystemPort,
      plan: approvedPlan,
      sessionId,
      traceContext,
      workspaceKey: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });

    expect(result.path.replace(/\\/g, "/")).toMatch(
      /^(?:[A-Za-z]:)?\/data\/\.zcode\/plans\/project-[0-9a-f]{12}\/plan-sess_plan-file-write\.md$/u,
    );
    expect(fileSystemPort.files[result.path]).toBe(approvedPlan);
    expect(
      Object.keys(fileSystemPort.files).some((key) =>
        key.replace(/\\/g, "/").startsWith("/workspace/project/.zcode/plans/"),
      ),
    ).toBe(false);
  });

  it("formats the plan_file_reference reminder body", () => {
    expect(
      formatPlanFileReference({
        planContent: "1. Keep the approved plan\n2. Verify after compact",
        planFilePath: "/data/.zcode/plans/project-0123456789ab/plan-session.md",
      }),
    ).toBe(
      [
        "A plan file exists from plan mode at: /data/.zcode/plans/project-0123456789ab/plan-session.md",
        "",
        "Plan contents:",
        "",
        "1. Keep the approved plan\n2. Verify after compact",
        "",
        "If this plan is relevant to the current work and not already complete, continue working on it.",
      ].join("\n"),
    );
  });

  it("returns a model-only plan_file_reference entry when the plan file exists at the new external path", async () => {
    const sessionId = createSessionId("plan-file-reference");
    const path = resolveApprovedPlanFilePath({
      dataBaseDir: "/data",
      sessionId,
      workspaceKey: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });
    const fileSystemPort = new MemoryFileSystem({
      [path]: "1. Preserve plan marker E2E_PLAN_FILE_CONTINUITY",
    });

    const entry = await readApprovedPlanFileReferenceEntry({
      dataBaseDir: "/data",
      fileSystemPort,
      sessionId,
      workspaceKey: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });

    expect(entry).toMatchObject({
      content: expect.stringContaining("A plan file exists from plan mode at:"),
      metadata: { source: "plan_file_reference" },
    });
    expect(entry?.content).toContain(path);
    expect(entry?.content).toContain("Plan contents:");
    expect(entry?.content).toContain("E2E_PLAN_FILE_CONTINUITY");
    expect(entry?.content).toContain(
      "If this plan is relevant to the current work and not already complete, continue working on it.",
    );
  });

  it("silently falls back to the legacy workspace plan path (read-only) when the new path is missing", async () => {
    const sessionId = createSessionId("plan-file-legacy-reference");
    const legacyPath = resolveLegacyApprovedPlanFilePath({
      sessionId,
      workspaceRoot: "/workspace/project",
    });
    expect(legacyPath.replace(/\\/g, "/").replace(/^[A-Za-z]:\//u, "/")).toBe(
      "/workspace/project/.zcode/plans/plan-sess_plan-file-legacy-reference.md",
    );
    const fileSystemPort = new MemoryFileSystem({
      [legacyPath]: "1. Legacy plan marker E2E_LEGACY_PLAN",
    });

    const entry = await readApprovedPlanFileReferenceEntry({
      dataBaseDir: "/data",
      fileSystemPort,
      sessionId,
      workspaceKey: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });

    expect(entry?.metadata).toMatchObject({ source: "plan_file_reference" });
    expect(entry?.content).toContain(legacyPath);
    expect(entry?.content).toContain("E2E_LEGACY_PLAN");
    // 只读回退绝不向旧路径写入。
    expect(fileSystemPort.files[legacyPath]).toBe("1. Legacy plan marker E2E_LEGACY_PLAN");
  });

  it("returns undefined when neither the new nor the legacy plan file exists", async () => {
    const entry = await readApprovedPlanFileReferenceEntry({
      dataBaseDir: "/data",
      fileSystemPort: new MemoryFileSystem({}),
      sessionId: createSessionId("no-plan-file"),
      workspaceKey: "/workspace/project",
      workspaceRoot: "/workspace/project",
    });

    expect(entry).toBeUndefined();
  });
});
