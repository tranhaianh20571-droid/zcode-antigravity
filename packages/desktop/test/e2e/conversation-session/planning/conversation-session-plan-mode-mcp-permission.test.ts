import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { clearAppData, DEFAULT_WORKSPACE, getE2EAppDataPaths } from "#e2e/helpers/desktop-app";
import {
  E2E_REPLY_TOKEN,
  getV4ConfigProjection,
  hasV4PermissionDialog,
  prepareV4ConversationE2E,
  sendV4Prompt,
  switchV4Mode,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4ComposerText,
  waitForV4UserMessageContaining,
} from "#e2e/helpers/v4-conversation";
import {
  getLatestUpstreamToolResultByToolCallId,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import { waitForToolCallBlockByToolName } from "#e2e/helpers/conversation-session-tool";

const PROMPT_MARKER = "E2E_PLAN_MODE_MCP_PERMISSION";
const LOOKUP_QUERY = "E2E_PLAN_MCP_LOOKUP_QUERY";
const LOOKUP_RESULT = `E2E_PLAN_MCP_LOOKUP_RESULT:${LOOKUP_QUERY}`;
const DESTRUCTIVE_MARKER = "E2E_PLAN_MCP_DESTRUCTIVE_ATTEMPT";
const RESET_RESULT = "E2E_PLAN_MCP_RESET_SHOULD_NOT_RUN";
const DENIAL_TEXT = "execution Worker";
const LOOKUP_TOOL_CALL_ID = "toolu_e2e_plan_mcp_lookup";
const RESET_TOOL_CALL_ID = "toolu_e2e_plan_mcp_reset";
const LOOKUP_TOOL_NAME = "mcp__plan_mode_e2e__lookup";
const RESET_TOOL_NAME = "mcp__plan_mode_e2e__reset";
const CASE_ROOT = join(DEFAULT_WORKSPACE, "plan-mode-mcp-permission-e2e");
const USER_CONFIG_FILE = join(getE2EAppDataPaths().storageRoot, "cli", "config.json");
const MCP_CALL_LOG = join(CASE_ROOT, "mcp-calls.ndjson");
const MCP_SERVER_SCRIPT = resolve(
  process.cwd(),
  "test/e2e/fixtures/mcp/plan-mode-mcp-permission-server.mjs",
);

// 05d R4：Intent 模式下主 Agent 只能只读/实验目录写入；非只读 MCP 在权限层直接 deny，
// 不弹审批浮层，也不调用 MCP server，返回 execution Worker 引导。
describe("会话区 Intent mode MCP 权限边界 E2E", () => {
  afterEach(async () => {
    await cleanupPlanModeMcpFixture();
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await cleanupPlanModeMcpFixture();
    await clearAppData();
  });

  it("Intent 模式对非只读与 destructive MCP 都在调用 server 前直接拒绝且无审批弹窗", async function () {
    this.timeout(180000);

    // 用户级 MCP 只在会话启动时加载，必须在 prepare 创建会话前写入。
    await writePlanModeMcpConfig();
    await prepareV4ConversationE2E();
    await switchV4Mode("intent");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === true, {
      timeout: 15_000,
      timeoutMsg: "切换 Intent 入口模式失败",
    });

    const prompt = [
      `${PROMPT_MARKER}: Attempt the MCP tools directly from the intent layer.`,
      `Call ${LOOKUP_TOOL_NAME} with query ${LOOKUP_QUERY}.`,
      `After lookup, call ${RESET_TOOL_NAME} with marker ${DESTRUCTIVE_MARKER}.`,
      `Do not call ExitPlanMode. Finish only after the MCP boundary is handled.`,
    ].join(" ");

    await sendV4Prompt(prompt);
    await waitForV4ComposerText("", "Intent MCP 首发后输入框没有清空");
    await waitForV4UserMessageContaining(PROMPT_MARKER);
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, LOOKUP_TOOL_NAME, RESET_TOOL_NAME],
        excludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "首轮请求没有暴露 Intent MCP E2E 工具 schema",
      60000,
    );

    await waitForToolCallBlockByToolName(LOOKUP_TOOL_NAME, 90000);
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, LOOKUP_TOOL_CALL_ID, DENIAL_TEXT],
        excludes: [LOOKUP_RESULT, "Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "非只读 MCP lookup 没有在调用 server 前被 Intent 权限层拒绝",
      60000,
    );

    await waitForToolCallBlockByToolName(RESET_TOOL_NAME, 60000);
    await waitForUpstreamRequest(
      {
        includes: [PROMPT_MARKER, RESET_TOOL_CALL_ID, DENIAL_TEXT],
        excludes: [RESET_RESULT, "Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
      },
      "destructive MCP reset 没有在调用 server 前被 Intent 权限层拒绝",
      60000,
    );
    const resetBlock = await waitForToolCallBlockStatus(RESET_TOOL_NAME, "stopped", 60000);
    expect(resetBlock.text).not.toContain("Running");

    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "Intent MCP 权限边界 case 完成后没有回到 idle",
      60000,
    );

    expect(await hasV4PermissionDialog()).toBe(false);
    const lookupResult = await getLatestUpstreamToolResultByToolCallId(LOOKUP_TOOL_CALL_ID);
    expect(lookupResult?.isError).toBe(true);
    expect(lookupResult?.content).toContain(DENIAL_TEXT);
    const resetResult = await getLatestUpstreamToolResultByToolCallId(RESET_TOOL_CALL_ID);
    expect(resetResult?.isError).toBe(true);
    expect(resetResult?.content).toContain(DENIAL_TEXT);

    const calls = await readMcpCalls();
    expect(calls.some((call) => call.tool === "lookup")).toBe(false);
    expect(calls.some((call) => call.tool === "reset")).toBe(false);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
  });
});

// 修复原因：工作区级 MCP 现在需要用户信任（docs/settings-mcp-list.md），未信任时工具不注册，
// lookup 永远不会执行。本用例验证 Intent 权限边界而非信任流程，因此改用用户级配置声明
// server，并在结束时恢复原用户配置。
let originalUserConfigText: string | null | undefined;

async function writePlanModeMcpConfig() {
  await mkdir(CASE_ROOT, { recursive: true });
  await mkdir(dirname(USER_CONFIG_FILE), { recursive: true });
  originalUserConfigText = await readFile(USER_CONFIG_FILE, "utf-8").catch(() => null);
  const userConfig = (originalUserConfigText ? JSON.parse(originalUserConfigText) : {}) as {
    mcp?: { servers?: Record<string, unknown> };
  };
  userConfig.mcp = {
    ...userConfig.mcp,
    servers: {
      ...userConfig.mcp?.servers,
      plan_mode_e2e: {
        type: "stdio",
        command: process.execPath,
        args: [MCP_SERVER_SCRIPT],
        env: {
          E2E_PLAN_MCP_CALL_LOG: MCP_CALL_LOG,
        },
        timeoutMs: 30000,
      },
    },
  };
  await writeFile(USER_CONFIG_FILE, `${JSON.stringify(userConfig, null, 2)}\n`, "utf-8");
}

async function cleanupPlanModeMcpFixture() {
  await rm(CASE_ROOT, { recursive: true, force: true });
  if (originalUserConfigText === undefined) return;
  if (originalUserConfigText === null) {
    await rm(USER_CONFIG_FILE, { force: true });
  } else {
    await writeFile(USER_CONFIG_FILE, originalUserConfigText, "utf-8");
  }
  originalUserConfigText = undefined;
}

interface McpCallLogEntry {
  tool?: string;
}

async function waitForToolCallBlockStatus(toolName: string, status: string, timeoutMs: number) {
  let latest = await waitForToolCallBlockByToolName(toolName, timeoutMs);
  await browser.waitUntil(
    async () => {
      latest = await waitForToolCallBlockByToolName(toolName, timeoutMs);
      return latest.status === status;
    },
    {
      timeout: timeoutMs,
      timeoutMsg: `tool block ${toolName} 没有进入 ${status}; latest=${JSON.stringify(latest)}`,
    },
  );
  return latest;
}

async function readMcpCalls(): Promise<McpCallLogEntry[]> {
  try {
    const raw = await readFile(MCP_CALL_LOG, "utf-8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as McpCallLogEntry);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}
