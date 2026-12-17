import { describe, expect, it } from "vitest";
import {
  CLAUDE_MEM_DISABLED_TOOL_MESSAGE,
  CLAUDE_MEM_PLATFORM_SOURCE,
  ClaudeMemRuntimeBridge,
  containsClaudeMemPrivateTag,
  countClaudeMemMeaningfulUnits,
  hasClaudeMemMeaningfulText,
  isClaudeMemSkippedToolName,
  type ClaudeMemRuntimePort,
} from "@zcode/contracts/claude-mem";

interface FakePortCalls {
  readonly calls: Array<{ readonly method: string; readonly input: unknown }>;
}

function createFakePort(): { port: ClaudeMemRuntimePort; calls: FakePortCalls["calls"] } {
  const calls: FakePortCalls["calls"] = [];
  const record =
    (method: string) =>
    (input: unknown) => {
      calls.push({ input, method });
    };
  const port: ClaudeMemRuntimePort = {
    async resolveSettings() {
      return {
        enabled: true,
        rulesInjectMode: "file",
        workerPort: 37877,
        dataDir: "/tmp/claude-mem",
        settingsPath: "/tmp/claude-mem/settings.json",
      };
    },
    resetSession() {},
    async getContextInject() {
      return null;
    },
    async getSmartRules() {
      return null;
    },
    captureSessionInit: record("captureSessionInit"),
    captureObservation: record("captureObservation"),
    captureSummarize: record("captureSummarize"),
    captureSessionEnd: record("captureSessionEnd"),
    async flushPendingCaptures() {},
    async memorySearch() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
    async memoryTimeline() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
    async memoryGetObservations() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
    async memoryTranscriptSegment() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
    async memorySave() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
  };
  return { calls, port };
}

describe("ClaudeMemRuntimeBridge pure helpers", () => {
  it("counts CJK characters as meaningful units and Latin words by whitespace", () => {
    expect(countClaudeMemMeaningfulUnits("继续")).toBe(2);
    expect(countClaudeMemMeaningfulUnits("好的")).toBe(2);
    expect(countClaudeMemMeaningfulUnits("ok")).toBe(1);
    expect(countClaudeMemMeaningfulUnits("修复登录刷新竞态")).toBe(8);
    expect(countClaudeMemMeaningfulUnits("修复登录bug")).toBe(5);
    expect(countClaudeMemMeaningfulUnits("Please fix the login race condition")).toBe(6);
    expect(countClaudeMemMeaningfulUnits("修复 login race")).toBe(4);
    expect(countClaudeMemMeaningfulUnits("```ts\nconst x = 1\n```")).toBe(0);
    expect(countClaudeMemMeaningfulUnits("<system-reminder>hi</system-reminder>")).toBe(1);
    expect(countClaudeMemMeaningfulUnits("https://example.com/a/b")).toBe(0);
    // 修复原因：旧 `<[^>]+>` 会把比较表达式误当标签整段剥离；只应剥离 `<tag ...>` / `</tag>`。
    expect(countClaudeMemMeaningfulUnits("a < b and c > d")).toBe(5);
    expect(hasClaudeMemMeaningfulText("a < b and c > d")).toBe(true);

    expect(hasClaudeMemMeaningfulText("继续")).toBe(false);
    expect(hasClaudeMemMeaningfulText("好的")).toBe(false);
    expect(hasClaudeMemMeaningfulText("ok")).toBe(false);
    expect(hasClaudeMemMeaningfulText("修复登录bug")).toBe(true);
    expect(hasClaudeMemMeaningfulText("修复登录刷新竞态")).toBe(true);
  });

  it("treats unclosed <private> tags as private to the end of text", () => {
    expect(containsClaudeMemPrivateTag("hello <private>secret value")).toBe(true);
    expect(containsClaudeMemPrivateTag("<private>secret</private>")).toBe(true);
    expect(containsClaudeMemPrivateTag("normal prompt")).toBe(false);
    expect(containsClaudeMemPrivateTag({ text: "x <private>y" })).toBe(true);
  });

  it("uses one shared skip set for read-only tools, subagents and side tools", () => {
    for (const skipped of [
      "Read",
      "Glob",
      "Grep",
      "read_file",
      "grep_search",
      "find_by_name",
      "list_dir",
      "view_file",
      "WebFetch",
      "WebSearch",
      "fetch_url",
      "web_search",
      "Agent",
      "Task",
      "TodoWrite",
      "todo_write",
      "invoke_subagent",
      "start_subagent",
      "swarm",
      "memory_search",
      "memory_timeline",
      "memory_get_observations",
      "memory_transcript_segment",
      "memory_save",
      "mcp__zcode-host__memory_search",
    ]) {
      expect(isClaudeMemSkippedToolName(skipped), skipped).toBe(true);
    }
    for (const captured of [
      "Edit",
      "Write",
      "Bash",
      "edit_file",
      "run_command",
      "search_replace",
      "find_and_replace",
      "replace_file_content",
      "write_to_file",
      "notebook_edit",
    ]) {
      expect(isClaudeMemSkippedToolName(captured), captured).toBe(false);
    }
  });
});

describe("ClaudeMemRuntimeBridge turn capture", () => {
  it("captures non-read-only observations on a trivial prompt turn and summarizes", () => {
    const { port, calls } = createFakePort();
    const bridge = new ClaudeMemRuntimeBridge({ client: port });
    expect(
      bridge.beginTurn({
        sessionId: "sess-1",
        project: "proj",
        cwd: "/workspace",
        prompt: "继续",
        observedModel: "model-a",
      }),
    ).toBe(true);
    expect(calls).toHaveLength(0);
    bridge.recordToolCompletion({
      sessionId: "sess-1",
      project: "proj",
      cwd: "/workspace",
      toolName: "Edit",
      toolInput: { file_path: "/workspace/a.ts" },
      toolResponse: { ok: true },
      toolUseId: "edit-1",
    });
    bridge.endTurn({
      sessionId: "sess-1",
      status: "completed",
      lastAssistantMessage: "已完成修改。",
      observedModel: "model-a",
    });
    expect(calls.map((call) => call.method)).toEqual([
      "captureSessionInit",
      "captureObservation",
      "captureSummarize",
    ]);
    expect(calls[0]!.input).toMatchObject({
      contentSessionId: "sess-1",
      project: "proj",
      prompt: "继续",
      platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
    });
    expect(calls[1]!.input).toMatchObject({
      contentSessionId: "sess-1",
      toolName: "Edit",
      platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
    });
    expect(calls[2]!.input).toMatchObject({
      contentSessionId: "sess-1",
      lastAssistantMessage: "已完成修改。",
      observedModel: "model-a",
      platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
    });
    expect(bridge.getPreviousTurnFiles("sess-1")).toEqual(["/workspace/a.ts"]);
  });

  it("keeps trivial turns with no observations at zero capture requests", () => {
    const { port, calls } = createFakePort();
    const bridge = new ClaudeMemRuntimeBridge({ client: port });
    bridge.beginTurn({ sessionId: "sess-short", prompt: "hi there" });
    bridge.recordToolCompletion({ sessionId: "sess-short", toolName: "Read" });
    bridge.endTurn({
      sessionId: "sess-short",
      status: "completed",
      lastAssistantMessage: "done",
    });
    expect(calls).toHaveLength(0);
  });

  it("captures Chinese prompts that are not trivial", () => {
    const { port, calls } = createFakePort();
    const bridge = new ClaudeMemRuntimeBridge({ client: port });
    bridge.beginTurn({ sessionId: "sess-zh", prompt: "修复登录bug" });
    expect(calls.map((call) => call.method)).toEqual(["captureSessionInit"]);
    bridge.endTurn({
      sessionId: "sess-zh",
      status: "completed",
      lastAssistantMessage: "修复完成。",
    });
    expect(calls.map((call) => call.method)).toEqual([
      "captureSessionInit",
      "captureSummarize",
    ]);
  });

  it("drops observations and summaries for private, cancelled and failed turns", () => {
    const { port, calls } = createFakePort();
    const bridge = new ClaudeMemRuntimeBridge({ client: port });
    bridge.beginTurn({ sessionId: "sess-private", prompt: "<private>secret do not store" });
    bridge.recordToolCompletion({
      sessionId: "sess-private",
      toolName: "Edit",
      toolInput: { file_path: "/workspace/secret.ts" },
    });
    bridge.endTurn({
      sessionId: "sess-private",
      status: "completed",
      lastAssistantMessage: "done",
    });
    expect(calls).toHaveLength(0);

    bridge.beginTurn({ sessionId: "sess-cancel", prompt: "Please edit the file" });
    bridge.recordToolCompletion({
      sessionId: "sess-cancel",
      toolName: "Edit",
      toolInput: { file_path: "/workspace/a.ts" },
    });
    bridge.endTurn({
      sessionId: "sess-cancel",
      status: "cancelled",
      lastAssistantMessage: "cancelled",
    });
    expect(calls.filter((call) => call.method === "captureSummarize")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "captureObservation")).toHaveLength(1);
  });

  it("skips subagent and web side tools in native turns", () => {
    const { port, calls } = createFakePort();
    const bridge = new ClaudeMemRuntimeBridge({ client: port });
    bridge.beginTurn({ sessionId: "sess-skip", prompt: "Please inspect the project" });
    for (const toolName of ["Agent", "Task", "TodoWrite", "WebFetch", "WebSearch", "Read"]) {
      bridge.recordToolCompletion({ sessionId: "sess-skip", toolName });
    }
    bridge.recordToolCompletion({
      sessionId: "sess-skip",
      toolName: "Edit",
      toolInput: { file_path: "/workspace/a.ts" },
    });
    expect(calls.filter((call) => call.method === "captureObservation")).toHaveLength(1);
  });

  it("sends session-end through the shared bridge with the zcode platform source", () => {
    const { port, calls } = createFakePort();
    const bridge = new ClaudeMemRuntimeBridge({ client: port });
    bridge.endSession({ sessionId: "sess-end", reason: "session_closed" });
    expect(calls).toEqual([
      {
        method: "captureSessionEnd",
        input: {
          contentSessionId: "sess-end",
          platformSource: CLAUDE_MEM_PLATFORM_SOURCE,
          reason: "session_closed",
        },
      },
    ]);
  });
});
