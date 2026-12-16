import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Logger } from "@zcode/contracts";

export const ANTIGRAVITY_TO_ZCODE_TOOL_NAMES: Readonly<Record<string, string>> = {
  run_command: "Bash",
  read_file: "Read",
  edit_file: "Edit",
  write_file: "Write",
  grep_search: "Grep",
  find_by_name: "Glob",
};

export const ZCODE_TO_ANTIGRAVITY_TOOL_NAMES: Readonly<Record<string, string>> = {
  Bash: "run_command",
  Read: "read_file",
  Edit: "edit_file",
  Write: "write_file",
  Grep: "grep_search",
  Glob: "find_by_name",
};

export type AntigravityBridgedToolHookEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure";

export interface AntigravityToolHookRequest {
  readonly hookEventName: AntigravityBridgedToolHookEvent;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly mode: "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";
  readonly traceId: string;
  readonly turnId?: string;
  readonly riskLevel?: "low" | "medium" | "high";
  readonly toolResponse?: unknown;
  readonly toolResultPreview?: string;
  readonly error?: { message: string; type: string };
  readonly isInterrupt?: boolean;
  readonly signal?: AbortSignal;
}

export interface AntigravityToolHookOutcome {
  readonly additionalContexts?: readonly string[];
  readonly updatedInput?: unknown;
  readonly permissionBehavior?: "allow" | "ask" | "deny";
  readonly blockRequested?: boolean;
  readonly preventContinuation?: boolean;
  readonly stopReason?: string;
  readonly hookPermissionDecisionReason?: string;
  readonly permissionRequestResult?: { readonly behavior: "allow" | "deny" };
}

export type AntigravityToolHookRunner = (
  input: AntigravityToolHookRequest,
) => Promise<AntigravityToolHookOutcome> | AntigravityToolHookOutcome;

export interface AntigravityHookBridgeContext {
  readonly sessionId: string;
  readonly traceId: string;
  readonly turnId?: string;
  readonly cwd: string;
  readonly mode: "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";
}

export interface AntigravityHookBridgeServerOptions {
  readonly logger?: Logger;
  readonly runner?: AntigravityToolHookRunner;
}

interface ToolFieldSpec {
  readonly zcode: string;
  readonly agyAliases: readonly string[];
  readonly defaultAgy: string;
}

const FILE_PATH_FIELD: ToolFieldSpec = {
  agyAliases: ["Path", "FilePath", "TargetFile", "File", "path", "filePath", "targetFile"],
  defaultAgy: "Path",
  zcode: "file_path",
};

const TOOL_FIELD_SPECS: Readonly<Record<string, readonly ToolFieldSpec[]>> = {
  Bash: [
    {
      agyAliases: ["CommandLine", "Command", "command", "cmd"],
      defaultAgy: "CommandLine",
      zcode: "command",
    },
    { agyAliases: ["Cwd", "WorkingDirectory", "cwd"], defaultAgy: "Cwd", zcode: "cwd" },
    { agyAliases: ["Timeout", "timeout"], defaultAgy: "Timeout", zcode: "timeout" },
    { agyAliases: ["Description", "description"], defaultAgy: "Description", zcode: "description" },
  ],
  Read: [
    FILE_PATH_FIELD,
    { agyAliases: ["StartLine", "Offset", "offset"], defaultAgy: "StartLine", zcode: "offset" },
    { agyAliases: ["EndLine", "Limit", "limit"], defaultAgy: "EndLine", zcode: "limit" },
  ],
  Edit: [
    FILE_PATH_FIELD,
    {
      agyAliases: ["OldText", "OldString", "old_string", "oldText"],
      defaultAgy: "OldText",
      zcode: "old_string",
    },
    {
      agyAliases: ["NewText", "NewString", "new_string", "newText", "ReplacementContent"],
      defaultAgy: "NewText",
      zcode: "new_string",
    },
    { agyAliases: ["ReplaceAll", "replace_all"], defaultAgy: "ReplaceAll", zcode: "replace_all" },
  ],
  Write: [
    FILE_PATH_FIELD,
    {
      agyAliases: ["Content", "content", "Text", "TextContent"],
      defaultAgy: "Content",
      zcode: "content",
    },
  ],
  Grep: [
    {
      agyAliases: ["Query", "Pattern", "pattern", "query"],
      defaultAgy: "Query",
      zcode: "pattern",
    },
    {
      agyAliases: ["Path", "Directory", "path", "SearchPath"],
      defaultAgy: "Path",
      zcode: "path",
    },
    { agyAliases: ["Include", "Glob", "glob"], defaultAgy: "Include", zcode: "glob" },
  ],
  Glob: [
    {
      agyAliases: ["Pattern", "pattern", "Query"],
      defaultAgy: "Pattern",
      zcode: "pattern",
    },
    {
      agyAliases: ["Path", "Directory", "path"],
      defaultAgy: "Path",
      zcode: "path",
    },
  ],
};

export interface AntigravityInputTranslation {
  readonly input: Record<string, unknown>;
  readonly fieldOrigins: ReadonlyMap<string, string>;
}

export function mapAntigravityToolNameToZcode(toolName: string): string {
  const trimmed = toolName.trim();
  if (!trimmed) return trimmed;
  const direct = ANTIGRAVITY_TO_ZCODE_TOOL_NAMES[trimmed];
  if (direct) return direct;
  const lower = trimmed.toLowerCase();
  for (const [antigravityName, zcodeName] of Object.entries(ANTIGRAVITY_TO_ZCODE_TOOL_NAMES)) {
    if (antigravityName.toLowerCase() === lower) return zcodeName;
  }
  if (ZCODE_TO_ANTIGRAVITY_TOOL_NAMES[trimmed]) return trimmed;
  return trimmed;
}

export function mapZcodeToolNameToAntigravity(toolName: string): string {
  const trimmed = toolName.trim();
  if (!trimmed) return trimmed;
  const direct = ZCODE_TO_ANTIGRAVITY_TOOL_NAMES[trimmed];
  if (direct) return direct;
  const lower = trimmed.toLowerCase();
  for (const [zcodeName, antigravityName] of Object.entries(ZCODE_TO_ANTIGRAVITY_TOOL_NAMES)) {
    if (zcodeName.toLowerCase() === lower) return antigravityName;
  }
  if (ANTIGRAVITY_TO_ZCODE_TOOL_NAMES[trimmed]) return trimmed;
  return trimmed;
}

export function translateAntigravityToolInputToZcode(
  toolName: string,
  rawInput: unknown,
): AntigravityInputTranslation {
  const record = asRecord(rawInput);
  if (!record) {
    return { fieldOrigins: new Map(), input: rawInput as Record<string, unknown> };
  }
  const zcodeToolName = mapAntigravityToolNameToZcode(toolName);
  const specs = TOOL_FIELD_SPECS[zcodeToolName] ?? [];
  const input: Record<string, unknown> = {};
  const fieldOrigins = new Map<string, string>();
  for (const [key, value] of Object.entries(record)) {
    const spec = findSpecForAgyKey(specs, key);
    if (!spec) {
      input[key] = value;
      continue;
    }
    if (!fieldOrigins.has(spec.zcode)) fieldOrigins.set(spec.zcode, key);
    if (!(spec.zcode in input)) input[spec.zcode] = value;
  }
  return { fieldOrigins, input };
}

export function translateZcodeToolInputToAntigravity(
  toolName: string,
  updatedInput: unknown,
  originalRawInput: unknown,
  fieldOrigins: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const original = asRecord(originalRawInput) ?? {};
  const result: Record<string, unknown> = { ...original };
  const updated = asRecord(updatedInput);
  if (!updated) return result;
  const zcodeToolName = mapAntigravityToolNameToZcode(toolName);
  const specs = TOOL_FIELD_SPECS[zcodeToolName] ?? [];
  for (const [key, value] of Object.entries(updated)) {
    const spec = findSpecForZcodeKey(specs, key);
    if (!spec) {
      result[key] = value;
      continue;
    }
    const originKey = fieldOrigins.get(spec.zcode);
    const targetKey =
      originKey ??
      (findSpecForAgyKey(specs, key) ? key : spec.defaultAgy);
    result[targetKey] = value;
  }
  return result;
}

export function detectAntigravityToolError(payload: Record<string, unknown>): {
  message: string;
  type: string;
} | undefined {
  const explicitError =
    payload.error ?? payload.tool_error ?? payload.toolError ?? payload.error_details;
  const explicitCheck = normalizeToolError(explicitError);
  if (explicitCheck) return explicitCheck;
  if (payload.is_error === true || payload.isError === true || payload.success === false) {
    return {
      message:
        stringValue(payload.errorMessage) ?? stringValue(payload.message) ?? "Tool execution failed",
      type: "ToolExecutionFailed",
    };
  }
  const response = asRecord(
    payload.tool_response ??
      payload.toolResponse ??
      payload.result ??
      payload.tool_result ??
      payload.toolResult ??
      payload.tool_output,
  );
  if (response) {
    const nestedError = normalizeToolError(response.error ?? response.error_details);
    if (nestedError) return nestedError;
    if (response.is_error === true || response.isError === true || response.success === false) {
      return {
        message:
          stringValue(response.errorMessage) ??
          stringValue(response.message) ??
          "Tool execution failed",
        type: "ToolExecutionFailed",
      };
    }
    const exitCode = numberValue(response.exitCode ?? response.exit_code);
    if (exitCode !== undefined && exitCode !== 0) {
      return {
        message: `Tool exited with status ${exitCode}`,
        type: "ToolExecutionFailed",
      };
    }
  }
  const status = stringValue(payload.status)?.toLowerCase();
  if (status === "error" || status === "failed") {
    return { message: "Tool execution failed", type: "ToolExecutionFailed" };
  }
  return undefined;
}

/**
 * Ephemeral loopback HTTP Hook Bridge for one Antigravity session.
 *
 * Antigravity invokes the generated Node shim for matched tools only; the shim
 * POSTs the raw payload here with a per-session random Bearer token. This
 * server translates the payload to ZCode/Claude format, delegates hook
 * execution to the injected ZCode HookRunner port (which enforces Workspace
 * Hook Trust and emits UI HookRun* events), and translates the result back to
 * valid Antigravity protojson responses (always HTTP 200 / exit 0).
 */
export class AntigravityHookBridgeServer {
  readonly #logger: Logger | undefined;
  #runner: AntigravityToolHookRunner | undefined;
  #context: AntigravityHookBridgeContext | undefined;
  #server: Server | undefined;
  #port: number | undefined;
  #token: string | undefined;
  #starting: Promise<{ url: string; token: string; port: number }> | undefined;
  #queuedAdditionalContexts: string[] = [];
  #closed = false;

  constructor(options: AntigravityHookBridgeServerOptions = {}) {
    this.#logger = options.logger;
    this.#runner = options.runner;
  }

  get url(): string | undefined {
    return this.#port === undefined ? undefined : `http://127.0.0.1:${this.#port}/hook`;
  }

  get token(): string | undefined {
    return this.#token;
  }

  get port(): number | undefined {
    return this.#port;
  }

  setRunner(runner: AntigravityToolHookRunner | undefined): void {
    this.#runner = runner;
  }

  setContext(context: AntigravityHookBridgeContext | undefined): void {
    this.#context = context;
  }

  drainAdditionalContexts(): string[] {
    if (this.#queuedAdditionalContexts.length === 0) return [];
    const drained = this.#queuedAdditionalContexts;
    this.#queuedAdditionalContexts = [];
    return drained;
  }

  async start(): Promise<{ readonly url: string; readonly token: string; readonly port: number }> {
    if (this.#closed) {
      throw new Error("Antigravity hook bridge server has been closed");
    }
    if (this.#starting) return await this.#starting;
    this.#starting = new Promise((resolve, reject) => {
      const token = randomBytes(32).toString("hex");
      const server = createServer((request, response) => {
        void this.#handleHttpRequest(request, response, token);
      });
      server.on("clientError", (_error, socket) => {
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      });
      server.once("error", (error) => {
        this.#starting = undefined;
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          this.#starting = undefined;
          reject(new Error("Antigravity hook bridge failed to bind a loopback port"));
          return;
        }
        this.#server = server;
        this.#port = address.port;
        this.#token = token;
        resolve({
          port: address.port,
          token,
          url: `http://127.0.0.1:${address.port}/hook`,
        });
      });
    });
    return await this.#starting;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const server = this.#server;
    this.#server = undefined;
    this.#port = undefined;
    this.#token = undefined;
    this.#starting = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  async #handleHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
    expectedToken: string,
  ): Promise<void> {
    try {
      if (request.method !== "POST") {
        writeJson(response, 405, { error: "method_not_allowed" });
        return;
      }
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      if (requestUrl.pathname !== "/hook") {
        writeJson(response, 404, { error: "not_found" });
        return;
      }
      if (!isAuthorized(request.headers.authorization, expectedToken)) {
        writeJson(response, 401, { error: "unauthorized" });
        return;
      }
      const body = await readRequestBody(request);
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        writeJson(response, 400, { error: "invalid_json" });
        return;
      }
      const payloadRecord = asRecord(payload);
      if (!payloadRecord) {
        writeJson(response, 400, { error: "invalid_payload" });
        return;
      }
      const headerEvent = readHeaderString(request.headers["x-zcode-hook-event"]);
      const eventName =
        headerEvent ||
        readText(
          payloadRecord.hook_event_name ??
            payloadRecord.hookEventName ??
            payloadRecord.event,
        ) ||
        "";
      const result = await this.handleHookPayload(eventName, payloadRecord);
      writeJson(response, 200, result);
    } catch (error) {
      this.#logger?.warn("Antigravity hook bridge request failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "antigravity.hook_bridge.request_failed",
        module: "adapters.antigravity",
      });
      writeJson(response, 500, { error: "bridge_failed" });
    }
  }

  async handleHookPayload(
    eventName: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const normalizedEvent = eventName.trim();
    const antigravityToolName =
      readText(
        payload.tool_name ?? payload.toolName ?? payload.name ?? payload.tool,
      ) ?? "";
    const zcodeToolName = mapAntigravityToolNameToZcode(antigravityToolName);
    const rawInput = payload.tool_input ?? payload.toolInput ?? payload.input ?? {};
    const translation = translateAntigravityToolInputToZcode(antigravityToolName, rawInput);
    const toolCallId =
      readText(payload.tool_use_id ?? payload.toolUseId ?? payload.toolCallId) ??
      `antigravity-tool-${randomUUID()}`;
    const context = this.#context;
    const sessionId = context?.sessionId ?? readText(payload.session_id ?? payload.sessionId) ?? "";
    const cwd = readText(payload.cwd) ?? context?.cwd ?? "";
    const mode = context?.mode ?? "build";
    const traceId = context?.traceId ?? "";
    const turnId = context?.turnId;
    const runner = this.#runner;

    if (normalizedEvent === "PreToolUse") {
      if (!runner) return { decision: "allow" };
      try {
        const outcome = await runner({
          cwd,
          hookEventName: "PreToolUse",
          mode,
          riskLevel: riskLevelForTool(zcodeToolName),
          sessionId,
          toolCallId,
          toolInput: translation.input,
          toolName: zcodeToolName,
          traceId,
          ...(turnId ? { turnId } : {}),
        });
        this.#enqueueAdditionalContexts(outcome.additionalContexts);
        const denyReason = resolvePreToolDenyReason(outcome);
        if (denyReason !== undefined) {
          return { decision: "deny", reason: denyReason };
        }
        if (outcome.updatedInput !== undefined) {
          return {
            overwrite: translateZcodeToolInputToAntigravity(
              antigravityToolName,
              outcome.updatedInput,
              rawInput,
              translation.fieldOrigins,
            ),
          };
        }
        if (outcome.permissionBehavior === "ask") {
          return {
            decision: "ask",
            reason:
              outcome.hookPermissionDecisionReason ??
              outcome.stopReason ??
              "Requires approval by ZCode PreToolUse hook",
          };
        }
        return { decision: "allow" };
      } catch (error) {
        this.#logger?.warn("Antigravity PreToolUse hook bridge failed closed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.hook_bridge.pre_tool_use_failed",
          module: "adapters.antigravity",
          toolName: antigravityToolName,
        });
        return {
          decision: "deny",
          reason: `ZCode PreToolUse hook failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    if (normalizedEvent === "PostToolUse" || normalizedEvent === "PostToolUseFailure") {
      if (!runner) return {};
      const detectedError = detectAntigravityToolError(payload);
      const treatAsFailure = normalizedEvent === "PostToolUseFailure" || detectedError !== undefined;
      const toolResponse =
        payload.tool_response ??
        payload.toolResponse ??
        payload.result ??
        payload.tool_result ??
        payload.toolResult ??
        payload.tool_output;
      try {
        const outcome = await runner(
          treatAsFailure
            ? {
                cwd,
                error: detectedError ?? {
                  message: readText(payload.error) ?? "Tool execution failed",
                  type: "ToolExecutionFailed",
                },
                hookEventName: "PostToolUseFailure",
                isInterrupt: payload.is_interrupt === true || payload.isInterrupt === true,
                mode,
                sessionId,
                toolCallId,
                toolInput: translation.input,
                toolName: zcodeToolName,
                traceId,
                ...(turnId ? { turnId } : {}),
              }
            : {
                cwd,
                hookEventName: "PostToolUse",
                mode,
                sessionId,
                toolCallId,
                toolInput: translation.input,
                toolName: zcodeToolName,
                toolResponse,
                toolResultPreview: previewValue(toolResponse),
                traceId,
                ...(turnId ? { turnId } : {}),
              },
        );
        this.#enqueueAdditionalContexts(outcome.additionalContexts);
      } catch (error) {
        this.#logger?.warn("Antigravity PostToolUse hook bridge failed open", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "antigravity.hook_bridge.post_tool_use_failed",
          module: "adapters.antigravity",
          toolName: antigravityToolName,
        });
      }
      return {};
    }

    return {};
  }

  #enqueueAdditionalContexts(contexts: readonly string[] | undefined): void {
    if (!contexts || contexts.length === 0) return;
    for (const context of contexts) {
      const trimmed = context.trim();
      if (trimmed) this.#queuedAdditionalContexts.push(trimmed);
    }
  }
}

export function createAntigravityHookBridgeServer(
  options: AntigravityHookBridgeServerOptions = {},
): AntigravityHookBridgeServer {
  return new AntigravityHookBridgeServer(options);
}

function resolvePreToolDenyReason(outcome: AntigravityToolHookOutcome): string | undefined {
  if (outcome.permissionRequestResult?.behavior === "deny") {
    return (
      outcome.hookPermissionDecisionReason ??
      outcome.stopReason ??
      "Denied by ZCode PreToolUse hook"
    );
  }
  const denied =
    outcome.permissionBehavior === "deny" ||
    outcome.preventContinuation === true ||
    outcome.blockRequested === true;
  if (!denied) return undefined;
  return (
    outcome.hookPermissionDecisionReason ??
    outcome.stopReason ??
    "Blocked by ZCode PreToolUse hook"
  );
}

function findSpecForAgyKey(
  specs: readonly ToolFieldSpec[],
  key: string,
): ToolFieldSpec | undefined {
  const lowerKey = key.toLowerCase();
  return specs.find(
    (spec) =>
      spec.zcode.toLowerCase() === lowerKey ||
      spec.agyAliases.some((alias) => alias.toLowerCase() === lowerKey),
  );
}

function findSpecForZcodeKey(
  specs: readonly ToolFieldSpec[],
  key: string,
): ToolFieldSpec | undefined {
  const lowerKey = key.toLowerCase();
  return specs.find(
    (spec) =>
      spec.zcode.toLowerCase() === lowerKey ||
      spec.agyAliases.some((alias) => alias.toLowerCase() === lowerKey),
  );
}

function riskLevelForTool(zcodeToolName: string): "low" | "medium" | "high" {
  if (zcodeToolName === "Read" || zcodeToolName === "Grep" || zcodeToolName === "Glob") {
    return "low";
  }
  if (zcodeToolName === "Bash" || zcodeToolName === "Edit" || zcodeToolName === "Write") {
    return "high";
  }
  return "medium";
}

function normalizeToolError(value: unknown): { message: string; type: string } | undefined {
  if (value === undefined || value === null || value === false || value === "") return undefined;
  if (typeof value === "string") {
    const message = value.trim();
    return message ? { message, type: "ToolExecutionFailed" } : undefined;
  }
  const record = asRecord(value);
  if (!record) return { message: String(value), type: "ToolExecutionFailed" };
  const message =
    readText(record.message) ??
    readText(record.error) ??
    readText(record.details) ??
    "Tool execution failed";
  const type = readText(record.type) ?? readText(record.name) ?? "ToolExecutionFailed";
  return { message, type };
}

function previewValue(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 4000);
  if (value === undefined) return "";
  try {
    return (JSON.stringify(value) ?? "").slice(0, 4000);
  } catch {
    return String(value).slice(0, 4000);
  }
}

function isAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(provided, expected);
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const maxBytes = 2 * 1024 * 1024;
  return await new Promise<Buffer>((resolve, reject) => {
    request.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) {
        reject(new Error("Hook bridge payload too large"));
        request.destroy();
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.setHeader("content-length", Buffer.byteLength(text));
  response.setHeader("connection", "close");
  response.end(text);
}

function readText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readHeaderString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return readText(value[0]);
  return readText(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
