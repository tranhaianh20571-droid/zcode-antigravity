import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
  CollaborationMode,
  ExternalCommandShell,
  ExternalTurnHost,
  RiskLevel,
} from "@zcode/contracts";
import {
  classifyAntigravityZcodeHostPermission,
  isZcodeHostImmediateAcpAllow,
  type ZcodeHostPermissionClassification,
} from "./zcode-host-permission-policy.js";

const SECURITY_WARNING_META_KEYS = ["agy.security.warning", "antigravity.security.warning"];
const WARNING_TEXT_LIMIT = 512;

export interface AntigravityAcpInteractionBridgeOptions {
  readonly host: ExternalTurnHost;
  readonly resolveChildAttribution?: (input: {
    readonly nativeChildId?: string;
    readonly roleHint?: string;
    readonly params?: unknown;
  }) => { readonly childSessionId?: string; readonly subagentRole?: string } | undefined;
  /** Enabled zcode-host MCP tool names; scopes safe auto-allow to actually registered tools. */
  readonly zcodeHostTools?: readonly string[];
  /** 平台覆盖（默认 process.platform），决定 agy run_command 实际使用的 shell：win32=PowerShell，其它=POSIX。 */
  readonly platform?: NodeJS.Platform | string;
  /** 按 toolCallId 读取同一调用此前 tool_call / tool_call_update 的 rawInput（补 rawInput 未带 toolSummary 的窗口）。 */
  readonly resolveToolCallRawInput?: (toolCallId: string) => Record<string, unknown> | undefined;
}

/**
 * 核实 agy 二进制与实机载荷：Windows 默认解析 PowerShell（powershell.exe/pwsh.exe），macOS/Linux 使用 /bin/zsh、/bin/bash。
 * 该声明随 ExternalTurnPermissionRequest.commandShell 传给 Core，绝不能取 Zeno 自身会话的 shell。
 */
export function resolveAntigravityCommandShell(
  platform: string = process.platform,
): ExternalCommandShell {
  return platform === "win32" ? "powershell" : "posix";
}

export function createAntigravityAcpInteractionBridge(
  options: AntigravityAcpInteractionBridgeOptions,
): {
  handleServerRequest(method: string, params: unknown, mode: CollaborationMode): Promise<unknown>;
} {
  const host = options.host;

  const handleServerRequest = async (
    method: string,
    params: unknown,
    mode: CollaborationMode,
  ): Promise<unknown> => {
    const effectiveMode: CollaborationMode = mode === "plan" ? "build" : mode;
    if (method === "session/request_permission") {
      return await handlePermissionRequest(params, effectiveMode);
    }
    if (method === "elicitation/create" || method === "elicitation/request") {
      return await handleElicitationRequest(params, effectiveMode);
    }
    if (method === "fs/read_text_file") {
      const record = asRecord(params);
      const path = stringValue(record?.path);
      if (!path) throw new Error("fs/read_text_file requires path");
      const content = await readFile(path, "utf8");
      if (typeof record?.line === "number" || typeof record?.limit === "number") {
        const lines = content.split(/\r?\n/u);
        const start = Math.max(0, (typeof record.line === "number" ? record.line : 1) - 1);
        const count = typeof record.limit === "number" ? record.limit : lines.length;
        return { content: lines.slice(start, start + count).join("\n") };
      }
      return { content };
    }
    throw new Error(`Unsupported ACP client method: ${method}`);
  };

  const handlePermissionRequest = async (
    params: unknown,
    mode: CollaborationMode,
  ): Promise<unknown> => {
    const record = asRecord(params);
    const toolCall = asRecord(record?.toolCall);
    const toolCallId =
      stringValue(toolCall?.toolCallId) ??
      stringValue(record?.toolCallId) ??
      `perm_${randomUUID()}`;
    const permissionOptions = normalizePermissionOptions(record?.options);
    if (isUserInputInteraction(toolCall, toolCallId)) {
      return await bridgeInteractionChoice({
        host,
        mode,
        options: permissionOptions,
        toolCall,
        toolCallId,
      });
    }
    const rawInput = recordValue(toolCall?.rawInput);
    const warning = extractSecurityWarning(permissionOptions);
    const kind = stringValue(toolCall?.kind) ?? "";
    const title = stringValue(toolCall?.title) ?? "";
    // Bugfix：实机 agy `run_command` 的 `toolCall.title` 是命令原文（如 "Get-Location"），
    // 真正的工具名在 `toolCall.name`（"run_command"）。优先取显式 `name`，避免把整条命令塞进
    // `toolName` 字段影响 Core 工具映射、事件与确认卡展示；无 `name` 的旧载荷仍回退 `title`。
    const toolName =
      stringValue(toolCall?.name) ||
      title ||
      stringValue(rawInput.toolName) ||
      kind ||
      "antigravity_tool";
    const permissionInput: Record<string, unknown> = warning
      ? { ...rawInput, securityWarning: warning }
      : { ...rawInput };
    // 用途说明兜底：request_permission 的 rawInput 已实测多带 toolSummary；若个别时序未带，
    // 按 toolCallId 从同一调用此前的 tool_call 更新缓存里取回，避免确认卡用途为空。
    if (!stringValue(permissionInput.description) && !stringValue(permissionInput.toolSummary)) {
      const cachedRawInput = options.resolveToolCallRawInput?.(toolCallId);
      const cachedToolSummary = cachedRawInput
        ? stringValue(cachedRawInput.toolSummary)
        : undefined;
      if (cachedToolSummary) permissionInput.toolSummary = cachedToolSummary;
    }
    const reason =
      [title, warning].filter((value) => Boolean(value)).join(" — ") ||
      `Antigravity tool ${toolName} requires approval`;
    const riskLevel = riskLevelForKind(kind);
    const attribution = resolveChildAttribution(record, toolCall, options.resolveChildAttribution);
    const zcodeHostPermission = classifyAntigravityZcodeHostPermission(
      record,
      options.zcodeHostTools,
    );
    // 去重弹窗（票 02）：只读 list_models/status 直接 ACP 内存 allow_once（全模式无 UI 弹窗）；
    // dispatch/message 直通给 zcode-host，由 Zeno Core 唯一 workerDispatch 确认卡审批，绝不双弹窗。
    // 仅对验证过的固定 4 工具生效；伪造来源不在此分支，照常走下方 host.requestPermission 仲裁。
    if (
      isZcodeHostImmediateAcpAllow(zcodeHostPermission, options.zcodeHostTools)
    ) {
      const allowOnce = findAllowOnceOption(permissionOptions);
      if (allowOnce) {
        return { outcome: { optionId: allowOnce.optionId, outcome: "selected" } };
      }
    }
    const choice = await resolvePermissionChoice({
      host,
      commandShell: resolveAntigravityCommandShell(options.platform ?? process.platform),
      input: permissionInput,
      kind,
      mode,
      options: permissionOptions,
      reason,
      riskLevel,
      toolCallId,
      toolName,
      ...(attribution.childSessionId ? { childSessionId: attribution.childSessionId } : {}),
      ...(attribution.subagentRole ? { subagentRole: attribution.subagentRole } : {}),
      zcodeHostPermission,
    });
    return permissionChoiceToAcpResult(choice);
  };

  const handleElicitationRequest = async (
    params: unknown,
    mode: CollaborationMode,
  ): Promise<unknown> => {
    const record = asRecord(params);
    const message = stringValue(record?.message) ?? "Additional input is required";
    const requestedSchema = recordValue(record?.requestedSchema ?? record?.requested_schema);
    const fields = readSchemaFields(requestedSchema);
    const questions =
      fields.length > 0
        ? fields.map((field) => elicitationFieldToQuestion(field, message))
        : [
            {
              header: "Answer",
              options: [
                {
                  description: "Enter a response",
                  label: "Type your answer",
                  value: "__free_text__",
                },
              ],
              question: message,
            },
          ];
    const answer = await host.requestUserInput({
      interactionId: `acp-elicit-${randomUUID()}`,
      mode,
      prompt: message,
      questions,
    });
    if (answer.action !== "accept") return { action: answer.action };
    const content: Record<string, unknown> = {};
    if (fields.length === 0) {
      const raw = answer.answers?.[questions[0]!.question];
      if (typeof raw === "string" && raw.trim()) content.answer = raw;
      return { action: "accept", content };
    }
    fields.forEach((field, index) => {
      const question = questions[index]!;
      const raw = answer.answers?.[question.question];
      if (typeof raw !== "string") return;
      const value = coerceFieldAnswer(field, raw);
      if (value !== undefined) content[field.name] = value;
    });
    return { action: "accept", content };
  };

  return { handleServerRequest };
}

export function extractSecurityWarning(
  options: ReadonlyArray<{ meta?: Record<string, unknown>; _meta?: Record<string, unknown> }>,
): string | undefined {
  for (const option of options) {
    const meta = option._meta ?? option.meta;
    if (!meta) continue;
    for (const key of SECURITY_WARNING_META_KEYS) {
      const raw = meta[key];
      const text = warningText(raw);
      if (text) return text;
    }
  }
  return undefined;
}

interface NormalizedPermissionOption {
  optionId: string;
  name: string;
  kind: string;
  meta?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

function normalizePermissionOptions(value: unknown): NormalizedPermissionOption[] {
  if (!Array.isArray(value)) return [];
  const result: NormalizedPermissionOption[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    const optionId = stringValue(record?.optionId) ?? stringValue(record?.option_id);
    if (!optionId) continue;
    const kind = stringValue(record?.kind) ?? "";
    const name = stringValue(record?.name) ?? optionId;
    const meta = recordValue(record?._meta ?? record?.meta);
    result.push({
      _meta: meta,
      kind,
      meta,
      name,
      optionId,
    });
  }
  return result;
}

async function resolvePermissionChoice(input: {
  host: ExternalTurnHost;
  commandShell: ExternalCommandShell;
  input: Record<string, unknown>;
  kind: string;
  mode: CollaborationMode;
  options: NormalizedPermissionOption[];
  reason: string;
  riskLevel: RiskLevel;
  toolCallId: string;
  toolName: string;
  childSessionId?: string;
  subagentRole?: string;
  zcodeHostPermission: ZcodeHostPermissionClassification;
}): Promise<
  | { kind: "selected"; optionId: string }
  | { kind: "cancelled" }
  | { kind: "host"; decision: "deny" | "allow" | "modify" }
> {
  // 边界：`agy acp` 经本地 stdio 向 ZCode 发起 session/request_permission，由 ZCode Core 复用
  // 原生统一规则裁决（Native+Guarded 普通放行 / 危险命令 user-once / Intent 实验目录放行与越界确认）；
  // 桥接层只做协议映射：绝不向 ACP 回传 allow_always（防止 Antigravity 私自记住永久放行绕过 ZCode）。
  const { options, mode, kind } = input;
  const allowOnce = findAllowOnceOption(options);
  const rejectOption =
    findOption(options, ["reject_once", "reject_always", "deny_once", "deny"], "reject") ??
    options.find((option) => option.kind === "cancel");
  const cancels = options.find((option) => option.kind === "cancel");
  const normalizedMode = mode === "plan" ? "build" : mode;
  const decision = await input.host.requestPermission({
    ...(input.childSessionId ? { childSessionId: input.childSessionId } : {}),
    ...(input.subagentRole ? { subagentRole: input.subagentRole } : {}),
    commandShell: input.commandShell,
    input: input.input,
    kind,
    mode: normalizedMode,
    reason: input.reason,
    requestId: `acp-perm-${input.toolCallId}`,
    riskLevel: input.riskLevel,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    zcodeHostSafe: input.zcodeHostPermission.verified && input.zcodeHostPermission.safe,
  });
  if (decision.decision === "allow" || decision.decision === "modify") {
    // 一律回传 allow_once（绝不回传 allow_always，并拒绝持久规则更新）。
    if (allowOnce) return { kind: "selected", optionId: allowOnce.optionId };
    return { kind: "cancelled" };
  }
  if (rejectOption) return { kind: "selected", optionId: rejectOption.optionId };
  if (cancels) return { kind: "selected", optionId: cancels.optionId };
  return { kind: "cancelled" };
}

/** 只取 allow_once 语义选项；若宿主只提供 allow_always 则拒绝选用（绝不回传 allow_always）。 */
function findAllowOnceOption(
  options: readonly NormalizedPermissionOption[],
): NormalizedPermissionOption | undefined {
  const exact = options.find((option) => option.kind === "allow_once");
  if (exact) return exact;
  return options.find((option) => option.optionId.toLowerCase() === "allow_once");
}

function permissionChoiceToAcpResult(
  choice:
    | { kind: "selected"; optionId: string }
    | { kind: "cancelled" }
    | { kind: "host"; decision: string },
): unknown {
  if (choice.kind === "selected") {
    return { outcome: { optionId: choice.optionId, outcome: "selected" } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function findOption(
  options: readonly NormalizedPermissionOption[],
  kinds: readonly string[],
  keyword: "allow" | "reject",
): NormalizedPermissionOption | undefined {
  for (const kind of kinds) {
    const exact = options.find((option) => option.kind === kind);
    if (exact) return exact;
  }
  return options.find(
    (option) =>
      option.kind.toLowerCase().includes(keyword) || option.optionId.toLowerCase().includes(keyword),
  );
}

function isUserInputInteraction(
  toolCall: Record<string, unknown> | undefined,
  toolCallId: string,
): boolean {
  if (toolCallId.startsWith("interaction_")) return true;
  const title = stringValue(toolCall?.title)?.toLowerCase() ?? "";
  return title === "ask_question" || title.startsWith("interaction_") || title === "question";
}

async function bridgeInteractionChoice(input: {
  host: ExternalTurnHost;
  mode: CollaborationMode;
  options: NormalizedPermissionOption[];
  toolCall: Record<string, unknown> | undefined;
  toolCallId: string;
}): Promise<unknown> {
  const question =
    stringValue(input.toolCall?.title)?.trim() ||
    stringValue(asRecord(input.toolCall?.rawInput)?.question)?.trim() ||
    "Choose an option.";
  const options = input.options.map((option) => ({
    description: option.name,
    label: option.name,
    value: option.optionId,
  }));
  const result = await input.host.requestUserInput({
    interactionId: `acp-${input.toolCallId}`,
    mode: input.mode,
    prompt: question,
    questions: [
      {
        header: "Question",
        options:
          options.length >= 2
            ? options
            : [
                ...options,
                { description: "Cancel this request", label: "Cancel", value: "__cancel__" },
              ],
        question,
      },
    ],
    toolCallId: input.toolCallId,
  });
  if (result.action === "cancel") return { outcome: { outcome: "cancelled" } };
  if (result.action === "decline") {
    const reject =
      input.options.find((option) => option.kind.startsWith("reject")) ??
      input.options.find((option) => option.kind === "cancel");
    if (reject) return { outcome: { optionId: reject.optionId, outcome: "selected" } };
    return { outcome: { outcome: "cancelled" } };
  }
  const answer = result.answers?.[question];
  const selected =
    input.options.find((option) => option.optionId === answer || option.name === answer) ??
    input.options.find((option) => option.optionId === result.answers?.value);
  if (selected) return { outcome: { optionId: selected.optionId, outcome: "selected" } };
  if (input.options.length > 0) {
    return { outcome: { optionId: input.options[0]!.optionId, outcome: "selected" } };
  }
  return { outcome: { outcome: "cancelled" } };
}

interface SchemaField {
  name: string;
  type: "string" | "number" | "integer" | "boolean" | "enum";
  title?: string;
  description?: string;
  enumValues?: string[];
  enumNames?: string[];
  required: boolean;
}

function readSchemaFields(schema: unknown): SchemaField[] {
  const record = asRecord(schema);
  const properties = asRecord(record?.properties);
  if (!properties) return [];
  const required = new Set(
    Array.isArray(record?.required)
      ? record.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const fields: SchemaField[] = [];
  for (const [name, raw] of Object.entries(properties)) {
    const field = asRecord(raw);
    if (!field) continue;
    const enumValues = Array.isArray(field.enum)
      ? field.enum.filter((item): item is string => typeof item === "string")
      : undefined;
    const type = enumValues
      ? "enum"
      : field.type === "number" || field.type === "integer" || field.type === "boolean"
        ? field.type
        : field.type === "string"
          ? "string"
          : null;
    if (!type) continue;
    fields.push({
      ...(typeof field.description === "string" ? { description: field.description } : {}),
      ...(enumValues ? { enumNames: asStringArray(field.enumNames) } : {}),
      ...(enumValues ? { enumValues } : {}),
      name,
      required: required.has(name),
      ...(typeof field.title === "string" ? { title: field.title } : {}),
      type,
    });
  }
  return fields;
}

function elicitationFieldToQuestion(
  field: SchemaField,
  message: string,
): {
  header: string;
  question: string;
  options: Array<{ value: string; label: string; description?: string }>;
} {
  const header = field.title ?? field.name;
  const question = field.description ?? `${message}\n\n${header}`;
  if (field.type === "boolean") {
    return {
      header,
      options: [
        { description: "Yes", label: "Yes", value: "true" },
        { description: "No", label: "No", value: "false" },
      ],
      question,
    };
  }
  if (field.type === "enum" && field.enumValues) {
    return {
      header,
      options: field.enumValues.map((value, index) => ({
        description: field.enumNames?.[index] ?? value,
        label: field.enumNames?.[index] ?? value,
        value,
      })),
      question,
    };
  }
  return {
    header,
    options: [
      {
        description: field.description ?? "Enter a value",
        label: "Type your answer",
        value: "__free_text__",
      },
    ],
    question,
  };
}

function coerceFieldAnswer(field: SchemaField, raw: string): unknown {
  if (raw === "__free_text__") return undefined;
  switch (field.type) {
    case "boolean":
      return raw === "true" || raw.toLowerCase() === "yes";
    case "number":
    case "integer": {
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) return undefined;
      return field.type === "integer" ? Math.trunc(parsed) : parsed;
    }
    default:
      return raw;
  }
}

function resolveChildAttribution(
  record: Record<string, unknown> | undefined,
  toolCall: Record<string, unknown> | undefined,
  resolver: AntigravityAcpInteractionBridgeOptions["resolveChildAttribution"],
): { childSessionId?: string; subagentRole?: string } {
  const recordMeta = asRecord(record?._meta);
  const recordAntigravity = asRecord(recordMeta?.antigravity);
  const toolMeta = asRecord(toolCall?._meta);
  const toolAntigravity = asRecord(toolMeta?.antigravity);
  const rawInput = asRecord(toolCall?.rawInput);
  const nativeChildId =
    stringValue(record?.childSessionId) ??
    stringValue(record?.child_session_id) ??
    stringValue(record?.childConversationId) ??
    stringValue(record?.conversationId) ??
    stringValue(recordAntigravity?.childSessionId) ??
    stringValue(recordAntigravity?.conversationId) ??
    stringValue(recordAntigravity?.childConversationId) ??
    stringValue(recordAntigravity?.agentId) ??
    stringValue(toolCall?.childSessionId) ??
    stringValue(toolMeta?.conversationId) ??
    stringValue(toolAntigravity?.childSessionId) ??
    stringValue(toolAntigravity?.conversationId) ??
    stringValue(toolAntigravity?.agentId) ??
    stringValue(rawInput?.childSessionId) ??
    stringValue(rawInput?.conversationId);
  const roleHint =
    stringValue(record?.subagentRole) ??
    stringValue(record?.subagent_role) ??
    stringValue(record?.role) ??
    stringValue(recordAntigravity?.subagentRole) ??
    stringValue(recordAntigravity?.role) ??
    stringValue(recordAntigravity?.agentType) ??
    stringValue(toolCall?.subagentRole) ??
    stringValue(toolAntigravity?.subagentRole) ??
    stringValue(toolAntigravity?.role) ??
    stringValue(toolAntigravity?.agentType) ??
    stringValue(rawInput?.subagentRole) ??
    stringValue(rawInput?.role);
  if (!nativeChildId && !roleHint) return {};
  const resolved = resolver?.({ nativeChildId, params: record, roleHint });
  if (resolved) {
    return {
      ...(nativeChildId || resolved.childSessionId
        ? { childSessionId: resolved.childSessionId ?? nativeChildId }
        : {}),
      ...(resolved.subagentRole ?? roleHint
        ? { subagentRole: resolved.subagentRole ?? roleHint }
        : {}),
    };
  }
  return {
    ...(nativeChildId ? { childSessionId: nativeChildId } : {}),
    ...(roleHint ? { subagentRole: roleHint } : {}),
  };
}

function warningText(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, WARNING_TEXT_LIMIT) : undefined;
  }
  const record = asRecord(raw);
  if (!record) return undefined;
  const text =
    (typeof record.message === "string" ? record.message.trim() : "") ||
    (typeof record.title === "string" ? record.title.trim() : "");
  if (!text) return undefined;
  return text.length > WARNING_TEXT_LIMIT
    ? `${text.slice(0, WARNING_TEXT_LIMIT - 3)}...`
    : text;
}

function riskLevelForKind(kind: string): RiskLevel {
  if (kind === "execute" || kind === "delete" || kind === "edit") return "high";
  if (kind === "fetch" || kind === "write") return "medium";
  if (kind === "read" || kind === "search") return "low";
  return "medium";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function recordValue(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  if (record) return { ...record };
  if (typeof value === "string") {
    try {
      const parsed = asRecord(JSON.parse(value));
      if (parsed) return parsed;
    } catch {
      // ignore
    }
    return { value };
  }
  return value === undefined ? {} : { value };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
}
