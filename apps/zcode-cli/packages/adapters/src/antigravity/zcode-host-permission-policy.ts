import type { CollaborationMode } from "@zcode/contracts";
import {
  ZCODE_HOST_DOC_EDIT_PASSTHROUGH_TOOL_NAMES,
  ZCODE_HOST_MCP_SERVER_NAME,
  ZCODE_HOST_SAFE_TOOL_NAMES,
  ZCODE_HOST_WORKER_PASSTHROUGH_TOOL_NAMES,
  ZCODE_HOST_WORKER_READ_TOOL_NAMES,
  ZCODE_INSPECT_GEN_UI_TOOL,
} from "./zcode-host-mcp-server.js";

export const ZCODE_HOST_PERMISSION_SERVER_NAME = ZCODE_HOST_MCP_SERVER_NAME;

const ZCODE_HOST_SAFE_TOOL_SET = new Set<string>(ZCODE_HOST_SAFE_TOOL_NAMES);
const ZCODE_HOST_WORKER_READ_TOOL_SET = new Set<string>(ZCODE_HOST_WORKER_READ_TOOL_NAMES);
const ZCODE_HOST_WORKER_PASSTHROUGH_TOOL_SET = new Set<string>(
  ZCODE_HOST_WORKER_PASSTHROUGH_TOOL_NAMES,
);
const ZCODE_HOST_DOC_EDIT_PASSTHROUGH_TOOL_SET = new Set<string>(
  ZCODE_HOST_DOC_EDIT_PASSTHROUGH_TOOL_NAMES,
);

// agy direct eager invocation title: `Run mcp_<server>_<tool>?`.
const DIRECT_ZCODE_HOST_TITLE = /^Run mcp_zcode-host_(?<tool>[A-Za-z0-9_]+)\??$/u;
// agy lazy/proxied invocation title: `MCP Tool <tool>?` with ServerName/ToolName in rawInput.
const PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/u;
const ANY_MCP_TITLE = /^(?:Run mcp_|MCP Tool )/u;

export interface ZcodeHostPermissionClassification {
  readonly isZcodeHostRequest: boolean;
  readonly verified: boolean;
  readonly safe: boolean;
  readonly serverName?: string;
  readonly toolName?: string;
  readonly source: "direct" | "proxied" | "explicit" | "none";
}

/**
 * Classifies an ACP `session/request_permission` payload for the ZCode host MCP
 * server. Provenance must be exact (server name + tool identity); substring or
 * title-only matches are rejected so another MCP server cannot borrow trust.
 */
export function classifyAntigravityZcodeHostPermission(
  params: unknown,
  enabledHostTools?: readonly string[],
): ZcodeHostPermissionClassification {
  const record = asRecord(params);
  const toolCall = asRecord(record?.toolCall);
  const rawInput = asRecord(toolCall?.rawInput) ?? asRecord(record?.rawInput);
  const title = readTrimmedString(toolCall?.title) ?? readTrimmedString(record?.title) ?? "";
  if (typeof rawInput?.CommandLine === "string" || typeof rawInput?.commandLine === "string") {
    return rejected();
  }
  const explicitServerFields = collectServerFields(record, toolCall, rawInput);
  const mismatchedExplicitServer = explicitServerFields.some(
    (value) => value !== ZCODE_HOST_PERMISSION_SERVER_NAME,
  );

  const directMatch = DIRECT_ZCODE_HOST_TITLE.exec(title);
  if (directMatch?.groups?.tool) {
    const toolName = directMatch.groups.tool;
    if (mismatchedExplicitServer) return rejected();
    // 根因：agy.exe v1.6.3 实机 toolCall.name 是 `mcp_zcode-host_<tool>`（非裸名），旧判据只认裸名导致
    // 所有 zcode-host eager MCP 工具被 rejected() 并在 Intent 下被通用权限仲裁静默拒绝。
    // 修复：显式工具身份字段（若有）全部须等于裸名或精确的 mcp_zcode-host_<tool>，其余伪造值拒绝。
    const explicitTools = collectExplicitToolNames(record, toolCall);
    if (explicitTools.some((value) => !matchesZcodeHostToolIdentity(value, toolName))) {
      return rejected();
    }
    return finalizeClassification({
      enabledHostTools,
      source: "direct",
      toolName,
      verified: true,
    });
  }

  const proxiedMatch = PROXIED_MCP_TITLE.exec(title);
  if (proxiedMatch?.groups?.tool) {
    const toolName = proxiedMatch.groups.tool;
    const serverName =
      readTrimmedString(rawInput?.ServerName) ??
      readTrimmedString(rawInput?.serverName) ??
      readTrimmedString(rawInput?.mcpServer) ??
      readTrimmedString(toolCall?.mcpServer) ??
      readTrimmedString(record?.mcpServer);
    const declaredTool =
      readTrimmedString(rawInput?.ToolName) ??
      readTrimmedString(rawInput?.toolName) ??
      readTrimmedString(toolCall?.toolName) ??
      readTrimmedString(record?.toolName);
    if (serverName !== ZCODE_HOST_PERMISSION_SERVER_NAME || declaredTool !== toolName) {
      return rejected(serverName, toolName);
    }
    return finalizeClassification({
      enabledHostTools,
      serverName,
      source: "proxied",
      toolName,
      verified: true,
    });
  }

  if (ANY_MCP_TITLE.test(title)) {
    return rejected();
  }

  // Some hosts surface explicit provenance fields on the permission request
  // itself. Only exact server + exact allowlisted tool identity is trusted.
  const explicitServer = explicitServerFields[0];
  const explicitTools = collectExplicitToolNames(record, toolCall);
  const explicitTool = explicitTools[0];
  if (explicitServer && explicitTool) {
    if (explicitServer !== ZCODE_HOST_PERMISSION_SERVER_NAME || mismatchedExplicitServer) {
      return rejected(explicitServer, explicitTool);
    }
    const bareTool = normalizeExplicitZcodeHostToolName(explicitTool);
    if (
      !bareTool ||
      explicitTools.some((value) => normalizeExplicitZcodeHostToolName(value) !== bareTool)
    ) {
      return rejected(explicitServer, explicitTool);
    }
    return finalizeClassification({
      enabledHostTools,
      serverName: explicitServer,
      source: "explicit",
      toolName: bareTool,
      verified: true,
    });
  }
  if (explicitServer === ZCODE_HOST_PERMISSION_SERVER_NAME) {
    return rejected(explicitServer, explicitTool);
  }
  return rejected();
}

/** True only for a verified zcode-host call to an allowlisted read-only tool. */
export function isVerifiedSafeZcodeHostPermission(
  params: unknown,
  enabledHostTools?: readonly string[],
): boolean {
  const classification = classifyAntigravityZcodeHostPermission(params, enabledHostTools);
  return classification.verified && classification.safe;
}

export function isSafeZcodeHostToolName(
  toolName: string,
  enabledHostTools?: readonly string[],
): boolean {
  const trimmed = toolName.trim();
  if (!ZCODE_HOST_SAFE_TOOL_SET.has(trimmed)) return false;
  if (enabledHostTools === undefined) return true;
  return enabledHostTools.includes(trimmed);
}

/**
 * 票 02 + 06 ACP 侧去重弹窗直通判定（仅对严格验证过 provenance 的 zcode-host Worker 工具）：
 * - 两个只读工具（list_models/status）：ACP 内存直接 allow_once，连 host.requestPermission 都不调（全模式免弹窗）；
 * - dispatch/message/worktree：ACP 侧直通 allow_once 给 zcode-host，由 Core 的唯一 workerDispatch 确认卡或 Host 归属校验裁决。
 * 非这 5 个固定工具或 provenance 不可信（伪造 server、rawInput 带 CommandLine 等）一律返回 false 走原仲裁。
 */
export function isZcodeHostImmediateAcpAllow(
  classification: ZcodeHostPermissionClassification,
  enabledHostTools?: readonly string[],
): boolean {
  if (!classification.verified || !classification.toolName) return false;
  const toolName = classification.toolName;
  if (enabledHostTools !== undefined && !enabledHostTools.includes(toolName)) return false;
  return (
    toolName === ZCODE_INSPECT_GEN_UI_TOOL ||
    ZCODE_HOST_WORKER_READ_TOOL_SET.has(toolName) ||
    ZCODE_HOST_WORKER_PASSTHROUGH_TOOL_SET.has(toolName) ||
    ZCODE_HOST_DOC_EDIT_PASSTHROUGH_TOOL_SET.has(toolName)
  );
}

/** Auto-allow policy for ZCode Auto and accept-edits (edit) modes. */
export function shouldAutoAllowZcodeHostPermission(
  params: unknown,
  mode: CollaborationMode | string,
  enabledHostTools?: readonly string[],
): boolean {
  if (mode !== "auto" && mode !== "edit") return false;
  return isVerifiedSafeZcodeHostPermission(params, enabledHostTools);
}

function finalizeClassification(input: {
  readonly enabledHostTools?: readonly string[];
  readonly serverName?: string;
  readonly source: ZcodeHostPermissionClassification["source"];
  readonly toolName: string;
  readonly verified: boolean;
}): ZcodeHostPermissionClassification {
  const safe =
    input.verified &&
    input.toolName !== undefined &&
    isSafeZcodeHostToolName(input.toolName, input.enabledHostTools);
  return {
    isZcodeHostRequest: input.serverName === ZCODE_HOST_PERMISSION_SERVER_NAME || input.verified,
    safe,
    ...(input.serverName ? { serverName: input.serverName } : {}),
    source: input.source,
    ...(input.toolName ? { toolName: input.toolName } : {}),
    verified: input.verified,
  };
}

function rejected(serverName?: string, toolName?: string): ZcodeHostPermissionClassification {
  return {
    isZcodeHostRequest: serverName === ZCODE_HOST_PERMISSION_SERVER_NAME,
    safe: false,
    ...(serverName ? { serverName } : {}),
    source: "none",
    ...(toolName ? { toolName } : {}),
    verified: false,
  };
}

function collectServerFields(
  record: Record<string, unknown> | undefined,
  toolCall: Record<string, unknown> | undefined,
  rawInput: Record<string, unknown> | undefined,
): string[] {
  const values: string[] = [];
  for (const source of [record, toolCall, rawInput]) {
    if (!source) continue;
    for (const key of ["mcpServer", "serverName", "ServerName", "server_name"]) {
      const value = readTrimmedString(source[key]);
      if (value) values.push(value);
    }
  }
  return values;
}

function matchesZcodeHostToolIdentity(explicitTool: string, bareToolName: string): boolean {
  return (
    explicitTool === bareToolName ||
    explicitTool === `mcp_${ZCODE_HOST_PERMISSION_SERVER_NAME}_${bareToolName}`
  );
}

function normalizeExplicitZcodeHostToolName(explicitTool: string): string | undefined {
  const prefix = `mcp_${ZCODE_HOST_PERMISSION_SERVER_NAME}_`;
  if (explicitTool.startsWith(prefix)) {
    const bare = explicitTool.slice(prefix.length);
    return bare.length > 0 ? bare : undefined;
  }
  // mcp_<other-server>_... 之类的其它前缀名不能挂到 zcode-host 名下。
  if (explicitTool.startsWith("mcp_")) return undefined;
  return explicitTool;
}

/**
 * 只采集协议层 record/toolCall 上的显式工具身份字段，绝不读取 rawInput：
 * rawInput 是工具业务参数（如 { name: "任务名" }），把参数当工具身份既会误拒真调用、也会给伪造留下通道。
 */
function collectExplicitToolNames(
  record: Record<string, unknown> | undefined,
  toolCall: Record<string, unknown> | undefined,
): string[] {
  const values: string[] = [];
  for (const source of [record, toolCall]) {
    if (!source) continue;
    for (const key of ["toolName", "ToolName", "tool_name", "name"]) {
      const value = readTrimmedString(source[key]);
      if (value) values.push(value);
    }
  }
  return values;
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
