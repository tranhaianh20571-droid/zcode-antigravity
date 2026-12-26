import { describe, expect, it, vi } from "vitest";
import {
  createBuiltInWorkerAgentProfile,
  withBuiltInReadOnlyWorkerProfile,
} from "../src/subagent/profile.js";
import { buildWorkerSystemPrompt } from "../src/subagent/worker.js";
import { workerWorktreeToolEntry } from "../src/tool/handlers/agent.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

function contextWithPort(port: Record<string, unknown>): ToolExecutionContext {
  return {
    toolCallId: "toolu_worker_worktree_1",
    workerWorktreeControlPort: port,
  } as unknown as ToolExecutionContext;
}

describe("只读 Worker 变体与 WorkerWorktree 工具", () => {
  it("read_only 变体复用 Explore 只读工具面且无写/派发工具，并带只读安全段", () => {
    const base = createBuiltInWorkerAgentProfile();
    const variant = withBuiltInReadOnlyWorkerProfile(base);
    expect(variant.readOnly).toBe(true);
    expect(variant.tools).toContain("Read");
    expect(variant.tools).toContain("Bash");
    expect(variant.tools).not.toContain("Write");
    expect(variant.tools).not.toContain("Edit");
    expect(variant.tools).not.toContain("Agent");
    expect(variant.systemPrompt).toContain("## Read-only mode");
    expect(base.readOnly).toBeUndefined();
    expect(base.tools).toEqual(["*"]);
  });

  it("WorkerWorktree 转发 diff / merge / discard，并用 toolCallId 作为 operationId", async () => {
    const port = {
      inspect: vi.fn(async () => ({ status: "has_changes", files: [], summary: "1 file" })),
      merge: vi.fn(async () => ({
        status: "merged",
        operationId: "toolu_worker_worktree_1",
        appliedFiles: ["a.ts"],
        cleaned: true,
      })),
      discard: vi.fn(async () => ({ status: "discarded" })),
    };
    const context = contextWithPort(port);
    await workerWorktreeToolEntry.handler!(
      { agentId: "agent_1", action: "diff", includePatch: true, maxBytes: 4096 },
      context,
    );
    expect(port.inspect).toHaveBeenCalledWith("agent_1", {
      includePatch: true,
      maxBytes: 4096,
    });
    await workerWorktreeToolEntry.handler!(
      { agentId: "agent_1", action: "merge" },
      context,
    );
    expect(port.merge).toHaveBeenCalledWith("agent_1", {
      operationId: "toolu_worker_worktree_1",
    });
    await workerWorktreeToolEntry.handler!(
      { agentId: "agent_1", action: "discard" },
      context,
    );
    expect(port.discard).toHaveBeenCalledWith("agent_1", {
      operationId: "toolu_worker_worktree_1",
    });
  });

  it("无 Host 端口时 WorkerWorktree fail-closed", async () => {
    await expect(
      workerWorktreeToolEntry.handler!(
        { agentId: "agent_1", action: "diff" },
        { toolCallId: "toolu_x" } as unknown as ToolExecutionContext,
      ),
    ).rejects.toThrow(/not available/i);
  });

  it("只读 Worker prompt 含只读安全段，正常 Worker 不含", () => {
    expect(buildWorkerSystemPrompt({ readOnly: true })).toContain("## Read-only mode");
    expect(buildWorkerSystemPrompt()).not.toContain("## Read-only mode");
  });
});
