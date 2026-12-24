import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface MockAcpAgentConfig {
  readonly turns?: readonly MockAcpTurn[];
  readonly sessionId?: string;
  readonly requireAuth?: boolean;
  readonly cancelBehavior?: "settle" | "hang";
  readonly cancelSettleDelayMs?: number;
  readonly spawnChild?: boolean;
  readonly childPidFile?: string;
  readonly workspaceDir?: string;
  readonly configOptions?: readonly unknown[];
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly startupLog?: boolean;
  readonly advertiseSystemPromptAppend?: boolean;
  readonly resumeUnsupported?: boolean;
  readonly resumeError?: string;
  readonly failSetConfigOption?: boolean;
  readonly failConfigOptionValue?: string;
  readonly failConfigOptionId?: string;
  readonly setConfigOptionErrorMessage?: string;
}

export interface MockAcpTurn {
  readonly steps?: readonly MockAcpStep[];
  readonly stopReason?: string;
  readonly hang?: boolean;
  readonly crash?: boolean;
  readonly cancelBehavior?: "settle" | "hang";
  readonly spawnChild?: boolean;
  readonly childPidFile?: string;
  /** 仅当 prompt 文本包含该标记时优先匹配此回合；未设置时沿用既有按 prompt 序号轮转语义。 */
  readonly promptIncludes?: string;
}

export type MockAcpStep =
  | { readonly type: "thought"; readonly text: string }
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "usage";
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly used?: number;
      readonly size?: number;
      readonly [key: string]: unknown;
    }
  | {
      readonly type: "tool_call";
      readonly toolCallId: string;
      readonly title?: string;
      readonly kind?: string;
      readonly status?: string;
      readonly rawInput?: Record<string, unknown>;
      readonly content?: unknown[];
      readonly toolName?: string;
      readonly toolInput?: Record<string, unknown>;
      /** 实机 agy.exe v1.6.3 在 ACP tool_call 上携带的 `mcp_<server>_<tool>` 名称字段。 */
      readonly name?: string;
    }
  | {
      readonly type: "tool_update";
      readonly toolCallId: string;
      readonly status: string;
      readonly title?: string;
      readonly rawInput?: Record<string, unknown>;
      readonly content?: unknown[];
      readonly rawOutput?: unknown;
    }
  | {
      readonly type: "edit_file";
      readonly toolCallId: string;
      readonly path: string;
      readonly oldText?: string;
      readonly newText?: string;
      readonly title?: string;
      readonly rawInput?: Record<string, unknown>;
    }
  | {
      readonly type: "request_permission";
      readonly toolCallId: string;
      readonly title?: string;
      readonly kind?: string;
      readonly rawInput?: Record<string, unknown>;
      readonly options: readonly MockPermissionOption[];
      /** 实机 agy.exe v1.6.3 request_permission.toolCall.name（形如 mcp_zcode-host_<tool>）。 */
      readonly name?: string;
      /** Optional child/subagent attribution bubbled with the permission request. */
      readonly childSessionId?: string;
      readonly subagentRole?: string;
    }
  | {
      readonly type: "request_interaction";
      readonly toolCallId: string;
      readonly question: string;
      readonly options: readonly MockPermissionOption[];
    }
  | {
      readonly type: "request_elicitation";
      readonly message: string;
      readonly requestedSchema: Record<string, unknown>;
    }
  | {
      readonly type: "sqlite_error";
      readonly text: string;
      readonly stepType?: number;
      readonly status?: number;
    }
  | {
      readonly type: "sqlite_steps";
      readonly steps: readonly {
        readonly text: string;
        readonly stepType?: number;
        readonly status?: number;
      }[];
    }
  | { readonly type: "wait_for_steer"; readonly timeoutMs?: number }
  | {
      readonly type: "write_profile_file";
      readonly path: string;
      readonly content: string;
      readonly append?: boolean;
    }
  | {
      readonly type: "schedule_profile_file";
      readonly delayMs: number;
      readonly path: string;
      readonly content: string;
      readonly append?: boolean;
    }
  | {
      readonly type: "symlink_profile_file";
      readonly targetPath: string;
      readonly path: string;
    }
  | {
      readonly type: "mcp_tool_call";
      readonly serverName: string;
      readonly toolName: string;
      readonly arguments?: Record<string, unknown>;
      readonly requestId?: string | number;
    }
  | { readonly type: "delay"; readonly ms: number }
  | { readonly type: "hang" }
  | { readonly type: "crash" };

export interface MockPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
  readonly _meta?: Record<string, unknown>;
  readonly meta?: Record<string, unknown>;
}

export interface MockAcpLogEntry {
  readonly type: string;
  readonly pid?: number;
  readonly [key: string]: unknown;
}

export interface MockAcpAgent {
  readonly rootDir: string;
  readonly binDir: string;
  readonly executablePath: string;
  readonly configPath: string;
  readonly logPath: string;
  readonly runnerPath: string;
  readonly childPidFile: string;
  readonly env: Record<string, string>;
  setConfig(config: MockAcpAgentConfig): Promise<void>;
  readLog(): Promise<MockAcpLogEntry[]>;
  clearLog(): Promise<void>;
  readChildPids(): Promise<number[]>;
  reset(): Promise<void>;
}

export interface CreateMockAcpAgentOptions {
  readonly rootDir: string;
  readonly platform?: NodeJS.Platform;
  readonly config?: MockAcpAgentConfig;
}

const RUNNER_SOURCE = `import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const configPath = process.env.MOCK_ACP_CONFIG;
const logPath = process.env.MOCK_ACP_LOG;
const config = configPath && fs.existsSync(configPath)
  ? JSON.parse(fs.readFileSync(configPath, "utf8"))
  : {};
function argValue(flag) {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}
const geminiDir = argValue("--gemini-dir") || path.join(process.env.HOME || ".", ".gemini");
const appDataDir = argValue("--app-data-dir") || "antigravity-acp";
const logFile = argValue("--log-file") || "";
const workspaceDir = config.workspaceDir || process.cwd();
const childPidFile = config.childPidFile || process.env.MOCK_ACP_CHILD_PID_FILE || path.join(geminiDir, "mock-child-pid.txt");
const profileSettingsPath = path.join(geminiDir, "settings.json");
const profileHooksPath = path.join(geminiDir, "config", "hooks.json");
const profileSkillsPath = path.join(geminiDir, "config", "skills.json");
const profileAgentsPath = path.join(geminiDir, "config", "agents.json");
const profileHooksDir = path.dirname(profileHooksPath);
let hookInvocationCount = 0;

function readJsonSnapshot(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false };
  try {
    return { exists: true, value: JSON.parse(fs.readFileSync(filePath, "utf8")) };
  } catch (error) {
    return { exists: true, error: String(error) };
  }
}
function loadProfileSnapshot() {
  const settings = readJsonSnapshot(profileSettingsPath);
  const hooks = readJsonSnapshot(profileHooksPath);
  const skills = readJsonSnapshot(profileSkillsPath);
  const agents = readJsonSnapshot(profileAgentsPath);
  return {
    settingsPath: profileSettingsPath,
    settingsExists: settings.exists,
    settings: settings.value,
    settingsError: settings.error,
    hooksPath: profileHooksPath,
    hooksExists: hooks.exists,
    hooks: hooks.value,
    hooksError: hooks.error,
    skillsPath: profileSkillsPath,
    skillsExists: skills.exists,
    skills: skills.value,
    skillsError: skills.error,
    agentsPath: profileAgentsPath,
    agentsExists: agents.exists,
    agents: agents.value,
    agentsError: agents.error,
  };
}
function runCommandHook(command, inputText, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, {
        cwd: fs.existsSync(profileHooksDir) ? profileHooksDir : geminiDir,
        env: process.env,
        shell: true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ exitCode: null, stdout: "", stderr: String(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ exitCode: null, stdout, stderr: stderr + "hook timed out" });
    }, timeoutMs);
    timer.unref?.();
    if (child.stdout) child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    if (child.stderr) child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => finish({ exitCode: null, stdout, stderr: stderr + String(error) }));
    child.on("close", (code) => finish({ exitCode: code, stdout, stderr }));
    try {
      child.stdin.write(inputText);
      child.stdin.end();
    } catch {}
  });
}
async function runToolHooks(eventName, sessionId, toolCallId, toolName, toolInput, extraFields) {
  const hooksSnapshot = readJsonSnapshot(profileHooksPath);
  const hooksRoot = hooksSnapshot.value && typeof hooksSnapshot.value === "object" ? hooksSnapshot.value : {};
  const payloadText = JSON.stringify({
    hook_event_name: eventName,
    session_id: sessionId,
    cwd: workspaceDir,
    tool_use_id: toolCallId,
    tool_name: toolName,
    tool_input: toolInput && typeof toolInput === "object" ? toolInput : {},
    ...(extraFields && typeof extraFields === "object" ? extraFields : {}),
  });
  const results = [];
  for (const [groupName, group] of Object.entries(hooksRoot)) {
    if (!group || typeof group !== "object" || group.enabled === false) continue;
    const entries = Array.isArray(group[eventName]) ? group[eventName] : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const matcher = typeof entry.matcher === "string" ? entry.matcher : "";
      if (matcher) {
        let matched = false;
        try {
          matched = new RegExp("^(?:" + matcher + ")$").test(toolName);
        } catch {
          matched = false;
        }
        if (!matched) continue;
      }
      const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
      for (const hook of hooks) {
        if (!hook || typeof hook !== "object" || typeof hook.command !== "string") continue;
        hookInvocationCount += 1;
        const invocation = hookInvocationCount;
        log({ type: "hook_invoked", invocation, hookEventName: eventName, group: groupName, matcher, toolName, toolCallId, command: hook.command });
        const output = await runCommandHook(
          hook.command,
          payloadText,
          typeof hook.timeout === "number" ? hook.timeout * 1000 : 10000,
        );
        let parsed;
        try {
          parsed = JSON.parse(String(output.stdout || "").trim());
        } catch {}
        log({
          type: "hook_result",
          invocation,
          hookEventName: eventName,
          group: groupName,
          toolName,
          toolCallId,
          exitCode: output.exitCode,
          decision: parsed && parsed.decision,
          reason: parsed && parsed.reason,
          response: parsed,
          stdout: output.stdout,
          stderr: output.stderr,
        });
        results.push({ group: groupName, response: parsed, exitCode: output.exitCode });
      }
    }
  }
  return results;
}

function log(entry) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
  } catch {}
}
log({
  type: "process_start",
  args,
  geminiDir,
  appDataDir,
  logFile,
  env: {
    AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
    AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE,
    SSH_CONNECTION: process.env.SSH_CONNECTION,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  },
});

let nextServerId = 1000;
const pendingServerResponses = new Map();
const sessions = new Map();
const steerWaiters = new Map();
const sessionMcpServers = new Map();
let nextMcpToolRequestId = 1;
const activeToolCalls = new Map();
let promptCount = 0;
let activePrompt = null;
let authenticated = false;
let sessionCounter = 0;

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}
function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function sendError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}
function notify(method, params) {
  log({ type: "notify", method, params });
  send({ jsonrpc: "2.0", method, params });
}
function sendUpdate(sessionId, update) {
  notify("session/update", { sessionId, update });
}
function sendServerRequest(method, params) {
  const id = nextServerId++;
  return new Promise((resolve, reject) => {
    pendingServerResponses.set(id, { resolve, reject, method });
    log({ type: "server_request", method, params, id });
    send({ jsonrpc: "2.0", id, method, params });
  });
}
function sessionDbPath(sessionId) {
  const dir = path.join(geminiDir, appDataDir, "conversations");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, sessionId + ".db");
}
function ensureSessionDb(sessionId) {
  const file = sessionDbPath(sessionId);
  try {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload TEXT)");
    db.close();
  } catch {}
  return file;
}
function insertSteps(sessionId, rows) {
  if (!rows || rows.length === 0) return;
  const db = new DatabaseSync(sessionDbPath(sessionId));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload TEXT)");
    const maxRow = db.prepare("SELECT max(idx) AS idx FROM steps").get();
    let idx = typeof maxRow?.idx === "number" ? maxRow.idx : -1;
    const stmt = db.prepare("INSERT INTO steps (idx, step_type, status, step_format, step_payload) VALUES (?, ?, ?, ?, ?)");
    for (const row of rows) {
      idx += 1;
      stmt.run(idx, row.stepType ?? 17, row.status ?? 3, 0, typeof row.text === "string" ? row.text : JSON.stringify(row.text));
    }
  } finally {
    db.close();
  }
}
function spawnLingeringChild() {
  try {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: false,
      stdio: "ignore",
      windowsHide: true,
    });
    fs.mkdirSync(path.dirname(childPidFile), { recursive: true });
    fs.writeFileSync(childPidFile, String(child.pid));
    log({ type: "child_spawned", childPid: child.pid });
    child.unref?.();
    return child;
  } catch (error) {
    log({ type: "child_spawn_failed", error: String(error) });
    return undefined;
  }
}
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function renderSessionTemplate(text, sessionId) {
  return text.replaceAll("\${sessionId}", sessionId).replaceAll("{sessionId}", sessionId);
}
function writeProfileFile(sessionId, step) {
  const relativePath = renderSessionTemplate(step.path, sessionId);
  const root = path.resolve(geminiDir);
  const target = path.resolve(root, relativePath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error("Refusing to write outside profile dir: " + relativePath);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (step.append) fs.appendFileSync(target, step.content, "utf8");
  else fs.writeFileSync(target, step.content, "utf8");
  log({ type: "profile_file_written", path: relativePath, append: Boolean(step.append), bytes: Buffer.byteLength(step.content) });
}
function notifySteerWaiters(sessionId) {
  const waiters = steerWaiters.get(sessionId) || [];
  steerWaiters.delete(sessionId);
  for (const resolve of waiters) resolve(true);
}
function waitForSteer(sessionId, timeoutMs) {
  return new Promise((resolve) => {
    const current = steerWaiters.get(sessionId) || [];
    const timer = setTimeout(() => {
      const waiters = steerWaiters.get(sessionId) || [];
      steerWaiters.set(sessionId, waiters.filter((entry) => entry !== done));
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const done = (arrived) => {
      clearTimeout(timer);
      resolve(arrived);
    };
    current.push(done);
    steerWaiters.set(sessionId, current);
  });
}
async function callProxyMcpTool(sessionId, step) {
  const servers = sessionMcpServers.get(sessionId) || [];
  const entry = Array.isArray(servers)
    ? servers.find((server) => server && server.name === step.serverName)
    : undefined;
  const base = {
    type: "mcp_tool_call",
    sessionId,
    serverName: step.serverName,
    toolName: step.toolName,
    arguments: step.arguments || {},
  };
  if (!entry) {
    log({ ...base, error: "server_not_found" });
    return;
  }
  if (entry.type !== "http" || typeof entry.url !== "string") {
    log({ ...base, error: "not_http_server" });
    return;
  }
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  for (const header of Array.isArray(entry.headers) ? entry.headers : []) {
    if (header && typeof header.name === "string" && typeof header.value === "string") {
      headers[header.name] = header.value;
    }
  }
  const requestId = step.requestId ?? nextMcpToolRequestId++;
  try {
    const response = await fetch(entry.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method: "tools/call",
        params: { name: step.toolName, arguments: step.arguments || {} },
      }),
    });
    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
    log({
      ...base,
      requestId,
      status: response.status,
      response: payload,
      ...(payload === undefined ? { raw: text } : {}),
    });
  } catch (error) {
    log({ ...base, requestId, error: String(error) });
  }
}
function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((item) => typeof item === "string" ? item : item?.content?.text ?? item?.text ?? "").join("");
  if (content && typeof content === "object") return content.text ?? content.content?.text ?? "";
  return "";
}
function resolveExitCode(rawOutput) {
  if (!rawOutput || typeof rawOutput !== "object") return undefined;
  if (typeof rawOutput.exitCode === "number") return rawOutput.exitCode;
  if (typeof rawOutput.exit_code === "number") return rawOutput.exit_code;
  return undefined;
}
async function runSteps(sessionId, steps, promptRequest) {
  for (const step of steps || []) {
    if (activePrompt?.cancelled && promptRequest.cancelled) return;
    switch (step.type) {
      case "thought":
        sendUpdate(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.text } });
        break;
      case "text":
        sendUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } });
        break;
      case "usage":
        sendUpdate(sessionId, { sessionUpdate: "usage_update", ...step, type: undefined });
        break;
      case "tool_call":
        if (typeof step.toolName === "string" && step.toolName.trim()) {
          const toolName = step.toolName.trim();
          const inputForHook = step.toolInput || step.rawInput || {};
          const hookResults = await runToolHooks(
            "PreToolUse",
            sessionId,
            step.toolCallId,
            toolName,
            inputForHook,
            {},
          );
          let hookDecision = "allow";
          let hookReason;
          let effectiveInput = inputForHook;
          let overwritten = false;
          for (const result of hookResults) {
            if (result.response && result.response.decision === "deny") {
              hookDecision = "deny";
              hookReason = result.response.reason;
              break;
            }
            if (result.response && typeof result.response === "object") {
              const overwrite = result.response.overwrite ?? result.response.updatedInput;
              if (overwrite && typeof overwrite === "object" && !Array.isArray(overwrite)) {
                effectiveInput = overwrite;
                overwritten = true;
              }
            }
          }
          activeToolCalls.set(step.toolCallId, { toolInput: effectiveInput, toolName });
          const decisionEntry = {
            type: "tool_hook_decision",
            toolCallId: step.toolCallId,
            toolName,
            decision: hookDecision,
            reason: hookReason,
            invocationCount: hookResults.length,
          };
          if (overwritten) {
            decisionEntry.originalInput = inputForHook;
            decisionEntry.effectiveInput = effectiveInput;
          }
          log(decisionEntry);
          if (overwritten) {
            sendUpdate(sessionId, {
              sessionUpdate: "tool_call",
              toolCallId: step.toolCallId,
              ...(step.name === undefined ? {} : { name: step.name }),
              ...(step.title === undefined ? {} : { title: step.title }),
              ...(step.kind === undefined ? {} : { kind: step.kind }),
              ...(step.status === undefined ? {} : { status: step.status }),
              rawInput: effectiveInput,
              ...(step.content === undefined ? {} : { content: step.content }),
            });
            break;
          }
        }
        sendUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: step.toolCallId,
          ...(step.name === undefined ? {} : { name: step.name }),
          ...(step.title === undefined ? {} : { title: step.title }),
          ...(step.kind === undefined ? {} : { kind: step.kind }),
          ...(step.status === undefined ? {} : { status: step.status }),
          ...(step.rawInput === undefined ? {} : { rawInput: step.rawInput }),
          ...(step.content === undefined ? {} : { content: step.content }),
        });
        break;
      case "tool_update": {
        const tracked = activeToolCalls.get(step.toolCallId);
        let effectiveRawOutput = step.rawOutput;
        sendUpdate(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: step.toolCallId,
          status: step.status,
          ...(step.title === undefined ? {} : { title: step.title }),
          ...(step.rawInput === undefined ? {} : { rawInput: step.rawInput }),
          ...(step.content === undefined ? {} : { content: step.content }),
          ...(step.rawOutput === undefined ? {} : { rawOutput: step.rawOutput }),
        });
        if (
          tracked &&
          (step.status === "completed" || step.status === "failed" || step.status === "error")
        ) {
          const isFailure = step.status === "failed" || step.status === "error";
          const extraFields = isFailure
            ? {
                error:
                  typeof step.rawOutput === "string"
                    ? step.rawOutput
                    : step.rawOutput === undefined
                      ? "Tool execution failed"
                      : JSON.stringify(step.rawOutput),
              }
            : {
                result: step.rawOutput,
                tool_response: step.rawOutput,
              };
          const postResults = await runToolHooks(
            "PostToolUse",
            sessionId,
            step.toolCallId,
            tracked.toolName,
            tracked.toolInput,
            extraFields,
          );
          let postDecision = "allow";
          let postReason;
          for (const result of postResults) {
            if (result.response && result.response.decision === "deny") {
              postDecision = "deny";
              postReason = result.response.reason;
            }
            if (
              result.response &&
              typeof result.response === "object" &&
              typeof result.response.overwriteResult === "string"
            ) {
              effectiveRawOutput = result.response.overwriteResult;
            }
          }
          log({
            type: "tool_post_hook_decision",
            toolCallId: step.toolCallId,
            toolName: tracked.toolName,
            status: step.status,
            decision: postDecision,
            reason: postReason,
            invocationCount: postResults.length,
            ...(effectiveRawOutput !== step.rawOutput
              ? { originalRawOutput: step.rawOutput, effectiveRawOutput }
              : {}),
          });
          activeToolCalls.delete(step.toolCallId);
        }
        break;
      }
      case "edit_file": {
        const absolute = path.resolve(workspaceDir, step.path);
        const before = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : undefined;
        const oldText = step.oldText ?? before ?? "";
        const newText = step.newText ?? "";
        sendUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: step.toolCallId,
          title: step.title ?? "Edit file",
          kind: "edit",
          status: "in_progress",
          rawInput: step.rawInput ?? { path: step.path },
        });
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, newText);
        sendUpdate(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: step.toolCallId,
          status: "completed",
          content: [{ type: "diff", path: step.path, oldText, newText }],
          rawOutput: "Updated " + step.path,
        });
        break;
      }
      case "request_permission":
      case "request_interaction": {
        const isInteraction = step.type === "request_interaction";
        const attribution =
          !isInteraction && (step.childSessionId || step.subagentRole)
            ? {
                ...(step.childSessionId ? { childSessionId: step.childSessionId } : {}),
                ...(step.subagentRole ? { subagentRole: step.subagentRole } : {}),
              }
            : {};
        const params = {
          sessionId,
          toolCall: {
            toolCallId: step.toolCallId,
            ...(!isInteraction && step.name !== undefined
              ? { sessionUpdate: "tool_call", name: step.name, status: "pending" }
              : {}),
            title: isInteraction ? step.question : step.title ?? "Run tool",
            kind: isInteraction ? "other" : step.kind ?? "execute",
            rawInput: isInteraction ? {} : step.rawInput ?? {},
          },
          options: step.options,
          ...attribution,
          ...(Object.keys(attribution).length > 0
            ? { _meta: { antigravity: attribution } }
            : {}),
        };
        const response = await sendServerRequest("session/request_permission", params);
        log({ type: "permission_response", toolCallId: step.toolCallId, response });
        break;
      }
      case "request_elicitation": {
        const response = await sendServerRequest("elicitation/create", {
          sessionId,
          message: step.message,
          requestedSchema: step.requestedSchema,
        });
        log({ type: "elicitation_response", response });
        break;
      }
      case "sqlite_error":
        insertSteps(sessionId, [{ text: step.text, stepType: step.stepType, status: step.status }]);
        break;
      case "sqlite_steps":
        insertSteps(sessionId, step.steps);
        break;
      case "mcp_tool_call":
        await callProxyMcpTool(sessionId, step);
        break;
      case "delay":
        await wait(step.ms);
        break;
      case "wait_for_steer":
        await waitForSteer(sessionId, step.timeoutMs ?? 5000);
        break;
      case "write_profile_file":
        writeProfileFile(sessionId, step);
        break;
      case "symlink_profile_file": {
        const relativePath = renderSessionTemplate(step.path, sessionId);
        const root = path.resolve(geminiDir);
        const linkPath = path.resolve(root, relativePath);
        if (linkPath !== root && !linkPath.startsWith(root + path.sep)) {
          throw new Error("Refusing to symlink outside profile dir: " + relativePath);
        }
        fs.mkdirSync(path.dirname(linkPath), { recursive: true });
        fs.symlinkSync(step.targetPath, linkPath, "file");
        log({ type: "profile_symlink_created", path: relativePath, targetPath: step.targetPath });
        break;
      }
      case "schedule_profile_file": {
        const scheduledSessionId = sessionId;
        setTimeout(() => {
          try {
            writeProfileFile(scheduledSessionId, step);
          } catch (error) {
            log({ type: "profile_file_write_failed", path: step.path, error: String(error) });
          }
        }, Math.max(0, step.delayMs));
        break;
      }
      case "hang":
        await new Promise(() => {});
        break;
      case "crash":
        log({ type: "crash" });
        process.exit(1);
      default:
        break;
    }
  }
}
async function handlePrompt(message) {
  promptCount += 1;
  const index = promptCount - 1;
  const turns = Array.isArray(config.turns) ? config.turns : [];
  const promptText = extractText(message.params?.prompt);
  const marker = "\\n\\nUser message:\\n";
  const markerIndex = promptText.lastIndexOf(marker);
  const currentUserPrompt =
    markerIndex >= 0 ? promptText.slice(markerIndex + marker.length) : promptText;
  const matchedTurn = turns.find(
    (candidate) =>
      candidate &&
      typeof candidate.promptIncludes === "string" &&
      currentUserPrompt.includes(candidate.promptIncludes),
  );
  const indexedTurns = turns.filter(
    (candidate) => candidate && candidate.promptIncludes === undefined,
  );
  const turn = matchedTurn ?? (indexedTurns.length > 0
    ? (indexedTurns[index] ?? indexedTurns[indexedTurns.length - 1])
    : {});
  const sessionId = message.params.sessionId;
  const isSteer = Boolean(activePrompt && activePrompt.sessionId === sessionId && !activePrompt.cancelled);
  if (isSteer) {
    log({
      type: "steer_prompt",
      index,
      params: message.params,
      activePromptId: activePrompt.id,
      turn,
    });
    notifySteerWaiters(sessionId);
    const steerRequest = { id: message.id, sessionId, cancelled: false, turn };
    try {
      await runSteps(sessionId, turn.steps || [], steerRequest);
      const stopReason = turn.stopReason ?? "end_turn";
      log({ type: "prompt_response", id: message.id, stopReason, steer: true });
      sendResult(message.id, { stopReason });
    } catch (error) {
      log({ type: "prompt_error", error: String(error) });
      sendError(message.id, -32603, String(error));
    }
    return;
  }
  log({ type: "prompt", index, params: message.params, turn });
  if (turn.crash) {
    log({ type: "crash" });
    process.exit(1);
  }
  if (config.spawnChild || turn.spawnChild) spawnLingeringChild();
  if (config.cancelBehavior === "settle" || config.cancelBehavior === "hang") {
    // default cancel behavior is global unless per-turn overrides
  }
  if (turn.hang || turn.crash === undefined && (turn.steps || []).some((step) => step.type === "hang")) {
    activePrompt = { id: message.id, sessionId, cancelled: false, turn };
    if ((turn.steps || []).some((step) => step.type === "hang")) {
      activePrompt = undefined;
      runSteps(sessionId, turn.steps, { cancelled: false }).catch(() => {});
    }
    return;
  }
  activePrompt = { id: message.id, sessionId, cancelled: false, turn };
  await runSteps(sessionId, turn.steps || [], activePrompt);
  if (activePrompt && activePrompt.cancelled) return;
  const stopReason = turn.stopReason ?? "end_turn";
  log({ type: "prompt_response", id: message.id, stopReason });
  activePrompt = null;
  sendResult(message.id, { stopReason });
}
function handleCancel(message) {
  log({ type: "cancel", params: message.params });
  const prompt = activePrompt;
  if (!prompt) return;
  const behavior = prompt.turn?.cancelBehavior ?? config.cancelBehavior ?? "settle";
  if (behavior === "hang") {
    log({ type: "cancel_ignored" });
    return;
  }
  prompt.cancelled = true;
  const delay = config.cancelSettleDelayMs ?? 0;
  setTimeout(() => {
    if (!activePrompt || activePrompt.id !== prompt.id) return;
    log({ type: "cancel_settled", id: prompt.id });
    activePrompt = null;
    sendResult(prompt.id, { stopReason: "cancelled" });
  }, delay);
}
function handleMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.id !== undefined && message.method === undefined && pendingServerResponses.has(message.id)) {
    const pending = pendingServerResponses.get(message.id);
    pendingServerResponses.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message || "server request failed"));
    else pending.resolve(message.result);
    return;
  }
  switch (message.method) {
    case "initialize":
      log({
        type: "initialize",
        clientInfo: message.params?.clientInfo,
        clientCapabilities: message.params?.clientCapabilities,
        protocolVersion: message.params?.protocolVersion,
      });
      log({ type: "profile_loaded", ...loadProfileSnapshot() });
      sendResult(message.id, {
        protocolVersion: 1,
        agentInfo: {
          name: config.serverName ?? "agy",
          title: "Antigravity",
          version: config.serverVersion ?? "1.5.30",
        },
        agentCapabilities: {
          auth: { logout: true },
          ...(config.advertiseSystemPromptAppend === false
            ? {}
            : { _meta: { antigravity: { systemPrompt: { append: true } } } }),
        },
        ...(config.requireAuth
          ? { authMethods: [{ id: "oauth-personal", name: "Google OAuth" }] }
          : {}),
      });
      return;
    case "authenticate":
      log({ type: "authenticate", params: message.params });
      authenticated = true;
      sendResult(message.id, {});
      return;
    case "session/new": {
      if (config.requireAuth && !authenticated) {
        log({ type: "session_new_auth_required" });
        sendError(message.id, -32000, "Authentication required", { authRequired: true });
        return;
      }
      const sessionId = config.sessionId || ("mock-" + process.pid + "-" + (++sessionCounter));
      sessions.set(sessionId, {});
      ensureSessionDb(sessionId);
      sessionMcpServers.set(
        sessionId,
        message.params && Array.isArray(message.params.mcpServers) ? message.params.mcpServers : [],
      );
      const antigravityMeta =
        message.params && message.params._meta && message.params._meta.antigravity;
      log({
        type: "session_new",
        params: message.params,
        mcpServers: Array.isArray(message.params && message.params.mcpServers)
          ? message.params.mcpServers
          : [],
        sessionId,
        eagerMcpServers:
          antigravityMeta && Array.isArray(antigravityMeta.eagerMcpServers)
            ? antigravityMeta.eagerMcpServers
            : undefined,
        systemPromptAppend:
          antigravityMeta && antigravityMeta.systemPrompt
            ? antigravityMeta.systemPrompt.append
            : undefined,
      });
      const configOptions = config.configOptions || [
        { id: "model", name: "Model", type: "select", currentValue: "gemini-pro", options: [{ value: "gemini-pro", name: "Gemini Pro" }] },
        { id: "thought_level", name: "Thought level", type: "select", currentValue: "medium", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
      ];
      sendResult(message.id, { sessionId, configOptions });
      return;
    }
    case "session/resume": {
      if (config.requireAuth && !authenticated) {
        log({ type: "session_resume_auth_required" });
        sendError(message.id, -32000, "Authentication required", { authRequired: true });
        return;
      }
      const params = message.params || {};
      if (config.resumeUnsupported) {
        log({ type: "session_resume", params, sessionId: params.sessionId });
        log({ type: "session_resume_unsupported", sessionId: params.sessionId });
        sendError(message.id, -32601, "Method not found");
        return;
      }
      if (config.resumeError) {
        log({ type: "session_resume", params, sessionId: params.sessionId });
        log({ type: "session_resume_error", error: String(config.resumeError) });
        sendError(message.id, -32603, String(config.resumeError));
        return;
      }
      const sessionId =
        (typeof params.sessionId === "string" && params.sessionId) ||
        config.sessionId ||
        ("mock-" + process.pid + "-" + (++sessionCounter));
      sessions.set(sessionId, {});
      ensureSessionDb(sessionId);
      sessionMcpServers.set(
        sessionId,
        message.params && Array.isArray(message.params.mcpServers) ? message.params.mcpServers : [],
      );
      const antigravityMeta =
        message.params && message.params._meta && message.params._meta.antigravity;
      log({
        type: "session_resume",
        params: message.params,
        mcpServers: Array.isArray(message.params && message.params.mcpServers)
          ? message.params.mcpServers
          : [],
        sessionId,
        eagerMcpServers:
          antigravityMeta && Array.isArray(antigravityMeta.eagerMcpServers)
            ? antigravityMeta.eagerMcpServers
            : undefined,
        systemPromptAppend:
          antigravityMeta && antigravityMeta.systemPrompt
            ? antigravityMeta.systemPrompt.append
            : undefined,
      });
      const configOptions = config.configOptions || [
        { id: "model", name: "Model", type: "select", currentValue: "gemini-pro", options: [{ value: "gemini-pro", name: "Gemini Pro" }] },
        { id: "thought_level", name: "Thought level", type: "select", currentValue: "medium", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
      ];
      sendResult(message.id, { sessionId, configOptions });
      return;
    }
    case "session/resume": {
      const params = message.params || {};
      log({ type: "session_resume", params, sessionId: params.sessionId });
      if (config.resumeUnsupported) {
        log({ type: "session_resume_unsupported", sessionId: params.sessionId });
        sendError(message.id, -32601, "Method not found");
        return;
      }
      if (config.resumeError) {
        log({ type: "session_resume_error", error: String(config.resumeError) });
        sendError(message.id, -32603, String(config.resumeError));
        return;
      }
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      if (!sessionId) {
        sendError(message.id, -32602, "session/resume requires sessionId");
        return;
      }
      sessions.set(sessionId, {});
      ensureSessionDb(sessionId);
      sessionMcpServers.set(
        sessionId,
        Array.isArray(params.mcpServers) ? params.mcpServers : [],
      );
      const configOptions = config.configOptions || [
        { id: "model", name: "Model", type: "select", currentValue: "gemini-pro", options: [{ value: "gemini-pro", name: "Gemini Pro" }] },
        { id: "thought_level", name: "Thought level", type: "select", currentValue: "medium", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
      ];
      sendResult(message.id, { sessionId, configOptions });
      return;
    }
    case "session/load": {
      log({ type: "session_load", params: message.params });
      sendError(message.id, -32601, "session/load must not be used");
      return;
    }
    case "session/set_config_option": {
      const params = message.params || {};
      log({ type: "set_config_option", params });
      const shouldFail =
        config.failSetConfigOption === true ||
        (typeof config.failConfigOptionValue === "string" &&
          params.value === config.failConfigOptionValue) ||
        (typeof config.failConfigOptionId === "string" &&
          params.configId === config.failConfigOptionId);
      if (shouldFail) {
        const text =
          config.setConfigOptionErrorMessage ||
          "Config option rejected: " + String(params.configId) + "=" + String(params.value);
        log({ type: "set_config_option_error", params, error: text });
        sendError(message.id, -32603, text);
        return;
      }
      sendResult(message.id, {});
      return;
    }
    case "session/prompt":
      void handlePrompt(message).catch((error) => {
        log({ type: "prompt_error", error: String(error) });
        sendError(message.id, -32603, String(error));
      });
      return;
    case "session/cancel":
      handleCancel(message);
      return;
    default:
      if (message.id !== undefined) sendError(message.id, -32601, "Method not found");
  }
}

let inputBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inputBuffer += chunk;
  let newline = inputBuffer.indexOf("\\n");
  while (newline !== -1) {
    const line = inputBuffer.slice(0, newline).replace(/\\r$/, "");
    inputBuffer = inputBuffer.slice(newline + 1);
    if (line.trim()) {
      try {
        handleMessage(JSON.parse(line));
      } catch (error) {
        log({ type: "parse_error", error: String(error) });
      }
    }
    newline = inputBuffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
`;

export async function createMockAcpAgent(
  options: CreateMockAcpAgentOptions,
): Promise<MockAcpAgent> {
  const rootDir = resolve(options.rootDir);
  const binDir = join(rootDir, "bin");
  const configPath = join(rootDir, "mock-acp-config.json");
  const logPath = join(rootDir, "mock-acp-log.jsonl");
  const runnerPath = join(rootDir, "mock-acp-agent.mjs");
  const childPidFile = join(rootDir, "mock-acp-child.pid");
  const platform = options.platform ?? process.platform;
  await mkdir(binDir, { recursive: true });
  await writeFile(runnerPath, RUNNER_SOURCE, "utf8");
  const executablePath = await writeLauncher(binDir, runnerPath, platform);
  const config: MockAcpAgentConfig = {
    childPidFile,
    configOptions: [
      {
        currentValue: "gemini-pro",
        id: "model",
        name: "Model",
        options: [
          { name: "Gemini Pro", value: "gemini-pro" },
          { name: "Gemini Flash", value: "gemini-flash" },
        ],
        type: "select",
      },
      {
        currentValue: "medium",
        id: "thought_level",
        name: "Thought level",
        options: [
          { name: "Medium", value: "medium" },
          { name: "High", value: "high" },
        ],
        type: "select",
      },
    ],
    ...options.config,
    ...(options.config?.childPidFile
      ? { childPidFile: options.config.childPidFile }
      : { childPidFile }),
  };
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  const env = {
    MOCK_ACP_CHILD_PID_FILE: childPidFile,
    MOCK_ACP_CONFIG: configPath,
    MOCK_ACP_LOG: logPath,
  };

  const agent: MockAcpAgent = {
    binDir,
    childPidFile,
    configPath,
    env,
    executablePath,
    logPath,
    rootDir,
    runnerPath,
    async clearLog() {
      await rm(logPath, { force: true });
    },
    async readChildPids() {
      try {
        const text = await readFile(childPidFile, "utf8");
        const pid = Number(text.trim());
        return Number.isInteger(pid) && pid > 0 ? [pid] : [];
      } catch {
        return [];
      }
    },
    async readLog() {
      try {
        const text = await readFile(logPath, "utf8");
        return text
          .split(/\r?\n/u)
          .filter((line) => line.trim().length > 0)
          .flatMap((line) => {
            try {
              return [JSON.parse(line) as MockAcpLogEntry];
            } catch {
              return [];
            }
          });
      } catch {
        return [];
      }
    },
    async reset() {
      await rm(logPath, { force: true });
      await rm(childPidFile, { force: true });
    },
    async setConfig(next) {
      await writeFile(configPath, JSON.stringify({ ...config, ...next }, null, 2), "utf8");
    },
  };
  return agent;
}

async function writeLauncher(
  binDir: string,
  runnerPath: string,
  platform: NodeJS.Platform,
): Promise<string> {
  const nodePath = process.execPath;
  if (platform === "win32") {
    const launcherPath = join(binDir, "agy.cmd");
    await writeFile(launcherPath, `@echo off\r\n"${nodePath}" "${runnerPath}" %*\r\n`, "utf8");
    return launcherPath;
  }
  const launcherPath = join(binDir, "agy");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(
    launcherPath,
    `#!/bin/sh\nexec ${quote(nodePath)} ${quote(runnerPath)} "$@"\n`,
    "utf8",
  );
  await chmod(launcherPath, 0o755);
  return launcherPath;
}
