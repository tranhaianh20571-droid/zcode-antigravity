import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionId, type PermissionBrokerRequest } from "@zcode/contracts";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { MemoryFileSystem } from "./memory-test-utils.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function createIntentRuntime(input: {
  allowWithGrant: boolean;
  calls: Array<{ file_path: string; content: string }>;
}) {
  const root = mkdtempSync(join(tmpdir(), "zcode-intent-grant-"));
  tempRoots.push(root);
  const workspace = join(root, "workspace");
  const experiments = join(root, "data", ".zcode", "experiments", "workspace-0123456789ab");
  mkdirSync(join(workspace, "src"), { recursive: true });
  mkdirSync(experiments, { recursive: true });
  const requests: PermissionBrokerRequest[] = [];
  let modelCalls = 0;
  const runtime = createTestAgentRuntime(
    createSessionId(`intent-grant-${input.allowWithGrant ? "grant" : "once"}-${Date.now()}`),
    {
      mode: "build",
      governanceMode: "intent",
      workingDirectory: workspace,
      experimentsDirectory: experiments,
    },
    {
      eventStore: createTestSessionEventStore(),
      fileSystemPort: new MemoryFileSystem({}),
      permissionBroker: {
        async requestPermission(request) {
          requests.push(request);
          return input.allowWithGrant
            ? {
                decision: "allow",
                intentGrantScopes: request.intentGrantScopes,
                intentGrantSummary: "Edit this source file",
                intentGrantTargetPaths: request.intentGrantTargetPaths,
              }
            : { decision: "allow" };
        },
      },
      modelFactory: createTestModelFactory({
        async generateText() {
          const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
          modelCalls++;
          if (modelCalls === 1) {
            return {
              finishReason: "tool-calls",
              text: "",
              usage,
              toolCalls: [
                { id: "intent-write-1", name: "Write", input: input.calls[0]! },
                { id: "intent-write-2", name: "Write", input: input.calls[1]! },
              ],
            };
          }
          return { finishReason: "stop", text: "done", usage };
        },
      }),
    },
  );
  return { runtime, requests, workspace };
}

describe("IntentGrant turn-scoped runtime lease", () => {
  it("writes a grant on allowIntent and reuses it for later matching actions in the same turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-grant-target-"));
    tempRoots.push(root);
    const target = join(root, "a.ts");
    const { runtime, requests } = createIntentRuntime({
      allowWithGrant: true,
      calls: [
        { content: "one", file_path: target },
        { content: "two", file_path: target },
      ],
    });

    await runtime.executeTurn("edit source");
    // 两次针对同一越界文件的写入只询问一次：首次 allowIntent 写入的 source_files 租约覆盖后续操作。
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      intentGrantScopes: ["source_files"],
      ruleId: "mode.intent.sourceWrite",
      toolName: "Write",
    });
    // turn 结束必须清空已写入的租约，下一次任务重新询问。
    expect((runtime as unknown as { intentGrants?: unknown[] }).intentGrants ?? []).toEqual([]);
  });

  it("does not write a lease on plain allowOnce and clears grants after the turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-grant-once-"));
    tempRoots.push(root);
    const target = join(root, "a.ts");
    const { runtime, requests } = createIntentRuntime({
      allowWithGrant: false,
      calls: [
        { content: "one", file_path: target },
        { content: "two", file_path: target },
      ],
    });
    await runtime.executeTurn("edit source");
    expect(requests).toHaveLength(2);
    expect((runtime as unknown as { intentGrants?: unknown[] }).intentGrants ?? []).toEqual([]);
  });

  it("clears active intent grants when switching back to Native mode", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-intent-grant-clear-"));
    tempRoots.push(root);
    const target = join(root, "a.ts");
    const { runtime, requests } = createIntentRuntime({
      allowWithGrant: true,
      calls: [
        { content: "one", file_path: target },
        { content: "two", file_path: target },
      ],
    });
    runtime.grantIntentScopes?.(["source_files"]);
    expect((runtime as unknown as { intentGrants?: unknown[] }).intentGrants).toHaveLength(1);
    await runtime.setExecutionState({ governanceMode: "native" });
    expect((runtime as unknown as { intentGrants?: unknown[] }).intentGrants ?? []).toEqual([]);
    await runtime.executeTurn("native write");
    // Native build 模式下两次 Write 都会询问（source_files 租约已随切回 Native 清空）。
    expect(requests).toHaveLength(2);
  });
});
