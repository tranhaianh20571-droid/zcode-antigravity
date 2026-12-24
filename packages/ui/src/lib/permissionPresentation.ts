import type { IntlInstance } from "@/i18n/IntlProvider.js";

/**
 * 权限弹窗 / 收起胶囊 / T4 队列摘要的本地化映射：
 * 1. 优先按稳定的 ruleId / reasonCode 命中 10 语言包文案；
 * 2. 旧事件（v3 / 冷快照）没有 ruleId 时，识别内置英文协议诊断句，避免直出给用户；
 * 3. 仅保留工具/输入提供的非诊断说明；无法判定时回退本地化通用原因，绝不泄露后端枚举。
 */

export interface PermissionReasonSource {
  ruleId?: string;
  reasonCode?: string;
  reason?: string;
  description?: string;
}

const INTERNAL_PERMISSION_DIAGNOSTIC_PATTERNS: readonly RegExp[] = [
  /^Tool\s+\S+\s+requires\s+user\s+interaction\.?$/iu,
  /^Tool\s+\S+\s+requires\s+approval\b.*$/iu,
  /^Tool\s+requires\s+approval\b.*$/iu,
  /^Tool\s+\S+\s+is denied(?: by project permission rules)?\.?$/iu,
  /^Tool\s+\S+\s+always requires explicit approval\.?$/iu,
  /^Tool\s+\S+\s+is not read-only and cannot run in read-only verification mode\.?$/iu,
  /^Tool\s+\S+\s+is not allowed in read-only verification mode\.?$/iu,
  /^Tool has side effects and requires approval\.?$/iu,
  /^High risk tools require explicit approval\.?$/iu,
  /^Critical risk tools require explicit approval\.?$/iu,
  /^Dangerous command requires your approval for this execution\.?$/iu,
  /^Intent mode requires\b/iu,
  /^External tool requires approval\.?$/iu,
  /^Auto mode is reserved but not implemented yet\.?$/iu,
  /^Permission to use \S+ has been denied\.?$/iu,
  /^Permission denied for\b/iu,
  /^Yolo mode bypasses permission prompts\.?$/iu,
  /^Guarded mode allows ordinary operations without approval\.?$/iu,
  /^Build mode allows low-risk tool execution\.?$/iu,
  /^Build mode allows read-only tools\.?$/iu,
  /^Edit mode allows file edits?\.?$/iu,
];

export function isInternalPermissionDiagnostic(reason: string): boolean {
  const trimmed = reason.trim();
  return INTERNAL_PERMISSION_DIAGNOSTIC_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function reasonCodeToMessageId(source: PermissionReasonSource): string | undefined {
  switch (source.reasonCode) {
    case "dangerousCommand":
      return "chat.permission.reason.dangerousCommand";
    case "intentCommandRun":
      return "chat.permission.commandRun.title";
    case "intentWorkerDispatch":
      return "chat.permission.workerDispatch.titleDispatch";
    case "projectAsk":
      return "chat.permission.reason.projectAsk";
    case "alwaysAsk":
      return "chat.permission.reason.alwaysAsk";
    case "buildSideEffect":
      return "chat.permission.reason.sideEffect";
    case "externalToolAsk":
      return "chat.permission.reason.sideEffect";
    default:
      break;
  }
  const ruleId = source.ruleId ?? "";
  if (ruleId === "mode.intent.commandRun") return "chat.permission.commandRun.title";
  if (ruleId === "mode.intent.workerDispatch") {
    return "chat.permission.workerDispatch.titleDispatch";
  }
  if (ruleId === "rule.project.ask") return "chat.permission.reason.projectAsk";
  if (ruleId === "tool.alwaysAsk") return "chat.permission.reason.alwaysAsk";
  if (ruleId === "tool.userInteraction") return "chat.permission.reason.toolInteraction";
  if (ruleId.startsWith("safety.")) return "chat.permission.reason.dangerousCommand";
  if (ruleId === "mode.build.sideEffect") return "chat.permission.reason.sideEffect";
  if (ruleId === "mode.build.highRisk") return "chat.permission.reason.highRisk";
  if (ruleId === "mode.build.criticalRisk") return "chat.permission.reason.criticalRisk";
  return undefined;
}

function reasonTextToMessageId(reason: string): string | undefined {
  const trimmed = reason.trim();
  if (/^Dangerous command requires your approval/iu.test(trimmed)) {
    return "chat.permission.reason.dangerousCommand";
  }
  if (/^Intent mode requires\b/iu.test(trimmed)) {
    if (/writable execution Worker/iu.test(trimmed)) {
      return "chat.permission.workerDispatch.titleDispatch";
    }
    if (/running non-read-only commands|non-read-only commands/iu.test(trimmed)) {
      return "chat.permission.commandRun.title";
    }
    return "chat.permission.reason.generic";
  }
  if (/^Tool\s+\S+\s+requires\s+user\s+interaction/iu.test(trimmed)) {
    return "chat.permission.reason.toolInteraction";
  }
  if (/^Tool\s+\S+\s+always requires/iu.test(trimmed)) {
    return "chat.permission.reason.alwaysAsk";
  }
  if (/^Tool\s+\S+\s+requires\s+approval by project permission rules/iu.test(trimmed)) {
    return "chat.permission.reason.projectAsk";
  }
  if (
    /^(Tool\s+\S+\s+requires\s+approval|Tool\s+requires\s+approval|Tool has side effects|External tool requires approval)/iu.test(
      trimmed,
    )
  ) {
    return "chat.permission.reason.sideEffect";
  }
  if (/^High risk tools require explicit approval/iu.test(trimmed)) {
    return "chat.permission.reason.highRisk";
  }
  if (/^Critical risk tools require explicit approval/iu.test(trimmed)) {
    return "chat.permission.reason.criticalRisk";
  }
  return undefined;
}

export function resolvePermissionReasonText(
  intl: IntlInstance,
  source: PermissionReasonSource,
): string | undefined {
  const mappedId = reasonCodeToMessageId(source);
  if (mappedId) return intl.formatMessage({ id: mappedId });
  const raw = source.reason?.trim() || source.description?.trim() || "";
  if (!raw) return undefined;
  const textId = reasonTextToMessageId(raw);
  if (textId) return intl.formatMessage({ id: textId });
  if (isInternalPermissionDiagnostic(raw)) {
    return intl.formatMessage({ id: "chat.permission.reason.generic" });
  }
  // 后端有时以稳定的 reason key（如 createWorkflow.runConfirmation）传诊断；这类块各自渲染本地化标题。
  if (/^[a-z][a-zA-Z0-9_.-]*$/u.test(raw) && raw.includes(".")) {
    return intl.formatMessage({ id: "chat.permission.reason.generic" });
  }
  return raw;
}

export interface PermissionInteractionTitleSource {
  ruleId?: string;
  reasonCode?: string;
  summary?: string;
  toolName?: string;
  detail?: unknown;
  workerDispatch?: { action?: string; items?: readonly unknown[] };
  intentCommandRun?: unknown;
}

export function resolvePermissionInteractionTitle(
  intl: IntlInstance,
  source: PermissionInteractionTitleSource,
): string {
  if (
    source.workerDispatch ||
    source.ruleId === "mode.intent.workerDispatch" ||
    source.reasonCode === "intentWorkerDispatch"
  ) {
    const batchCount = source.workerDispatch?.items?.length ?? 0;
    if (batchCount > 1) {
      return intl.formatMessage(
        { id: "chat.permission.workerDispatch.titleBatch" },
        { count: batchCount },
      );
    }
    const resume =
      source.workerDispatch?.action === "resume" ||
      (source.toolName ?? "").toLowerCase() === "sendmessage" ||
      (!source.workerDispatch && /resum/iu.test(source.summary ?? ""));
    return intl.formatMessage({
      id: resume
        ? "chat.permission.workerDispatch.titleResume"
        : "chat.permission.workerDispatch.titleDispatch",
    });
  }
  if (
    source.intentCommandRun ||
    source.ruleId === "mode.intent.commandRun" ||
    source.reasonCode === "intentCommandRun"
  ) {
    return intl.formatMessage({ id: "chat.permission.commandRun.title" });
  }
  const localized = resolvePermissionReasonText(intl, {
    ruleId: source.ruleId,
    reasonCode: source.reasonCode,
    reason: source.summary,
  });
  return localized ?? intl.formatMessage({ id: "chat.permission.reason.generic" });
}
