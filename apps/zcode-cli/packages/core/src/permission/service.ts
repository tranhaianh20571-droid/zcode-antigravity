// ============================================================
// Permission Service - Permission checking and decision making
// ============================================================

import {
  AMEND_WORKFLOW_TOOL_NAME,
  FILL_WORKFLOW_HOLE_TOOL_NAME,
  isAmendWorkflowOwnedPredecessor,
  isFillWorkflowHoleOwnedRun,
  PermissionCapabilityGroup,
  type PermissionCapabilityGroup as PermissionCapabilityGroupType,
  type PermissionOptionsPolicy,
  type PermissionRuleValue,
  type PermissionRuleset,
  type PermissionUpdate,
  type CollaborationMode,
  type ModelToolSideEffectScope,
  type RiskLevel,
  type ToolPermissionSpec,
} from "@zcode/contracts";
import { OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME } from "@zcode/shared";
import {
  classifyIntentAllowedWrite,
  extractFileMutationTargets,
  hasIntentGrantMatch,
  isIntentFileMutationToolName,
  isIntentGovernanceContext,
  resolveReadOnlyVerifyDenial,
  type PlanArtifactRuntimeScope,
} from "./plan-mode-policy.js";
import {
  matchesPermissionRuleContent,
  matchesPermissionRuleToolName,
  permissionRuleSubjects,
} from "./rule-matching.js";
import { isPreapprovedWorkflowDraftWrite } from "./workflow-draft-path.js";
import { applyPermissionUpdates } from "../tool/executor/permission-rules.js";
import { isWebFetchPreapprovedUrl } from "../tool/webfetch-preapproved.js";
import type { ToolPermissionRulePolicy } from "../tool/types.js";

// -----------------------------------------------
// Types
// -----------------------------------------------

/** 草稿免确认的规则号。 */
const WORKFLOW_DRAFT_PREAPPROVED_RULE_ID = "tool.workflowDraft.preapproved";

/**
 * `disallowedTools` 拒绝整个工具时模型看到的文字（2026-11-14，原来是 `Tool X is explicitly disallowed`）。
 * 项目权限规则的拒绝可能只针对部分输入（路径、命令），文字不变，不能说成整个工具被拒绝。
 */
function toolDeniedMessage(toolName: string): string {
  return `Permission to use ${toolName} has been denied.`;
}

export interface PermissionContext {
  toolName: string;
  input: unknown;
  riskLevel: RiskLevel;
  mode: CollaborationMode;
  /** 兼容旧调用方的派生镜像：true 等价于 governanceMode === "intent"。 */
  planEnabled?: boolean;
  /** 会话当前入口治理模式（权威）：native（默认）或 intent。 */
  governanceMode?: "native" | "intent";
  prePlanMode?: Exclude<CollaborationMode, "plan">;
  /**
   * 会话工作目录。判定相对路径的落点用（workflow 草稿免确认、实验目录/Gen UI 写入与越界目标），
   * 可选：拿不到工作目录的调用方照常按其余规则判定，不会因此少一层确认。
   */
  workingDirectory?: string;
  /** 会话工作区根；实验目录与配置目录相对它解析，缺失时退回 workingDirectory。 */
  workspaceRoot?: string;
  /** 会话隔离的 Gen UI 输出目录；Intent 态允许把说明或前端/图片产物写进这个目录。 */
  genUiOutputDirectory?: string;
  /** 独立固定实验目录（<dataBaseDir>/.zcode/experiments/<workspace-slug>-<hash12>/）。 */
  experimentsDirectory?: string;
  /** 当前 turn 有效的意图级授权租约（Intent 模式越界放行范围）。 */
  intentGrants?: readonly import("@zcode/contracts").IntentGrant[];
  /** 子代理 session（runtimeScope=subagent）不放宽任何 Intent 写入边界。 */
  runtimeScope?: PlanArtifactRuntimeScope;
}

export interface PermissionToolCapability {
  userApprovalRule?: string;
  allowedInPlanMode?: boolean;
  /**
   * Intent 模式下子代理派发类工具的分流标记：
   * - "read_only_ok"：只读子代理（内置 Explore 或严格只读 profile）免审批；
   * - "worker_dispatch"：可写执行层 Worker 的派发/恢复需意图派发确认（走 ask + IntentGrant）。
   */
  intentSubagentAction?: "read_only_ok" | "worker_dispatch";
  alwaysAsk?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
  requiresUserInteraction?: boolean;
  disallowedToolsAlwaysApply?: boolean;
  sideEffectScope?: ModelToolSideEffectScope;
  riskLevel?: RiskLevel;
  needsApproval?: boolean;
  permissionCapabilityGroup?: PermissionCapabilityGroupType;
  permission?: ToolPermissionSpec;
}

export type PermissionBehavior = "allow" | "ask" | "deny";

export interface PermissionDecisionResult {
  approvalMode?: "user-once";
  /** 判定自带的询问选项策略，覆盖工具声明的策略。 */
  optionsPolicy?: PermissionOptionsPolicy;
  /** Intent 模式越界/派发确认：批准 allowIntent 时授予的本 turn 有界租约范围。 */
  intentGrantScopes?: readonly import("@zcode/contracts").IntentGrant["scope"][];
  intentGrantSummary?: string;
  intentGrantTargetPaths?: readonly string[];
  decision: PermissionBehavior;
  allowed: boolean;
  reason?: string;
  modifiedInput?: unknown;
  escalated: boolean;
  mode: CollaborationMode;
  ruleId: string;
  riskLevel: RiskLevel;
  sideEffectScope?: ModelToolSideEffectScope;
  /**
   * 该 ask 来自工具的 alwaysAsk 声明，不是模式或规则推导出来的。下游（PreToolUse hook 的
   * allow 覆盖）靠这个结构化标记识别"不可抹掉的确认"，而不是去匹配 ruleId 字符串。
   */
  alwaysAsk?: boolean;
}

// -----------------------------------------------
// Permission Service
// -----------------------------------------------

export class PermissionService {
  /**
   * 会话级 allow 规则（「Always allow in this session」）。
   * 一个实例 = 一个 app = 一个会话，所以"随会话消亡"不需要任何额外机制：重启 / 冷恢复 / `/new`
   * 都会造一个空的新实例。只服务 alwaysAsk gate（见 checkAlwaysAsk），普通工具的模式语义不认它。
   */
  private sessionRules: PermissionRuleset = { version: 1 };

  constructor(private config: PermissionConfig = defaultPermissionConfig) {}

  grantSessionPermission(updates: PermissionUpdate[]): void {
    this.sessionRules = applyPermissionUpdates(this.sessionRules, updates);
  }

  checkPermission(
    context: PermissionContext,
    toolCapability?: PermissionToolCapability,
    projectRules?: PermissionRuleset | null,
    rulePolicy?: ToolPermissionRulePolicy,
  ): PermissionDecisionResult {
    const capability = this.resolveCapability(context, toolCapability);
    // 修复原因：selection_side_chat 只读核对旁路（readOnlyVerify）的强制只读必须压过
    // yolo/guarded 的提前放行、allowedTools 免审批清单和项目 allow 规则；否则父会话处于
    // yolo/guarded 时，Bash 的非只读命令会免审批执行，违背“严格只读、无法写文件”。
    // 只允许白名单工具且运行时能力判定为 readOnly 的工具（Bash 只放行 shell AST 只读命令）；
    // 普通 /side、/btw 不打开该标志，判定路径完全不变。
    if (this.config.readOnlyVerify) {
      const strictDenialReason = resolveReadOnlyVerifyDenial({
        toolName: context.toolName,
        readOnly: capability.readOnly,
        destructive: capability.destructive,
      });
      if (strictDenialReason) {
        return this.deny(context, capability, "rule.readOnlyVerify", strictDenialReason);
      }
    }
    // 交互类工具（AskUserQuestion 等）始终走问答/授权浮层，包括 YOLO 与 Intent 模式；
    // 这是统一交互边界，不被任何执行策略或意图租约豁免。ExitPlanMode 已改为非阻塞展示，
    // requiresUserInteraction=false，不再产生此 ask；disallowedToolsAlwaysApply 让它在
    // Native YOLO 下也保留硬禁用边界。
    if (
      (capability.requiresUserInteraction || capability.disallowedToolsAlwaysApply) &&
      this.config.disallowedTools.has(context.toolName)
    ) {
      return this.deny(context, capability, "rule.disallowedTools", toolDeniedMessage(context.toolName));
    }
    if (capability.requiresUserInteraction) {
      return this.ask(
        context,
        capability,
        "tool.userInteraction",
        `Tool ${context.toolName} requires user interaction`,
      );
    }

    const intentMode = isIntentGovernanceContext(context);

    // 保留 staging 的工具级确认，不被执行策略放行跳过。
    if (capability.alwaysAsk) {
      return this.checkAlwaysAsk(context, capability, projectRules, rulePolicy);
    }

    if (context.mode === "auto" && !intentMode) {
      return this.deny(
        context,
        capability,
        "mode.auto.unimplemented",
        "Auto mode is reserved but not implemented yet",
      );
    }

    // 规格判定顺序：alwaysAsk / disallowedTools / 项目 deny / 项目 ask 先于危险命令硬底线。
    // YOLO 例外：既有产品行为允许 YOLO 绕过项目规则（仅 alwaysAsk 与危险命令仍生效）。
    if (context.mode !== "yolo" || intentMode) {
      if (this.config.disallowedTools.has(context.toolName)) {
        return this.deny(
          context,
          capability,
          "rule.disallowedTools",
          toolDeniedMessage(context.toolName),
        );
      }
      if (this.matchesProjectRules(projectRules, "deny", context, capability, rulePolicy)) {
        return this.deny(
          context,
          capability,
          "rule.project.deny",
          `Tool ${context.toolName} is denied by project permission rules`,
        );
      }
      if (this.matchesProjectRules(projectRules, "ask", context, capability, rulePolicy)) {
        return this.ask(
          context,
          capability,
          "rule.project.ask",
          `Tool ${context.toolName} requires approval by project permission rules`,
        );
      }
    }

    // 危险命令硬底线（所有模式）：命中 matchDangerousCommand 的破坏性命令永远强制
    // user-once 单次确认（不提供始终允许、跳 Hook、不可被任何意图租约豁免）。
    if (capability.userApprovalRule) {
      return this.guardedSingleUseAsk(context, capability, capability.userApprovalRule);
    }

    if (intentMode) {
      return this.checkIntentMode(context, capability);
    }

    if (context.mode === "yolo" || context.mode === "guarded") {
      return this.allow(context, capability, "mode.yolo", "Yolo mode bypasses permission prompts");
    }

    // 原会话回复的接收范围由 Host 再次校验；network 副作用不能让这个免审批契约重新弹窗。
    // 放在显式 deny/ask 之后，且同时匹配内置工具名和能力，不能扩大其他网络工具的权限。
    if (
      context.toolName === "ReplyToChannel" &&
      capability.permissionName === "channel.reply" &&
      capability.sideEffectScope === "network" &&
      capability.riskLevel === "medium" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "tool.channelReply.preapproved",
        "The originating bot conversation is already authorized",
      );
    }

    if (this.matchesProjectRules(projectRules, "allow", context, capability, rulePolicy)) {
      return this.allow(
        context,
        capability,
        "rule.project.allow",
        `Tool ${context.toolName} is allowed by project permission rules`,
      );
    }

    if (this.isPreapprovedWebFetchRequest(context)) {
      return this.allow(
        context,
        capability,
        "tool.webfetch.preapproved",
        "WebFetch URL is preapproved",
      );
    }

    // 根因：needsApproval=false 不会越过 build/edit 对 workspace 副作用的通用询问，
    // 导致无人值守的 automation 执行轮停在审批界面。该工具无模型可控 id，只能暂停
    // Host 为本轮注入且用户可恢复的任务；显式 project deny/ask 与 plan 限制已在上方处理。
    if (
      context.toolName === "CronPauseSelf" &&
      capability.permissionName === "automation.pause" &&
      capability.sideEffectScope === "workspace" &&
      capability.riskLevel === "low" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "tool.automationPauseSelf.preapproved",
        "The current automation run may pause only its own automation",
      );
    }

    // workflow 草稿免确认：
    // 与 WebFetch 预批同一位次——排在 plan 分支之后，因为 plan 模式必须继续拦下一切写入，
    // 草稿也是写入；也排在项目 deny / ask 之后，项目规则照样压得过它。判定本身见
    // workflow-draft-path.ts（含"为什么这样放行是安全的"）。
    if (
      isPreapprovedWorkflowDraftWrite({
        input: context.input,
        toolName: context.toolName,
        workingDirectory: context.workingDirectory,
      })
    ) {
      return this.allow(
        context,
        capability,
        WORKFLOW_DRAFT_PREAPPROVED_RULE_ID,
        "Workflow draft file is preapproved",
      );
    }

    if (this.config.allowedTools.has(context.toolName)) {
      return this.allow(
        context,
        capability,
        "rule.allowedTools",
        `Tool ${context.toolName} is explicitly allowed`,
      );
    }

    if (capability.permission?.confirmationHandledByTool) {
      return this.allow(
        context,
        capability,
        "tool.explicitConfirmation",
        "Tool collects explicit confirmation before mutations",
      );
    }
    if (context.mode === "edit") {
      return this.checkEditMode(context, capability);
    }

    return this.checkBuildMode(context, capability);
  }

  private matchesProjectRules(
    ruleset: PermissionRuleset | null | undefined,
    behavior: PermissionBehavior,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    rulePolicy?: ToolPermissionRulePolicy,
  ): boolean {
    const rules = ruleset?.[behavior];
    if (!Array.isArray(rules)) return false;
    const toolRules = rules.filter((rule) =>
      this.matchesRuleScope(rule, context.toolName, capability),
    );
    if (toolRules.length === 0) return false;
    if (rulePolicy) return rulePolicy.evaluateRules(behavior, toolRules);
    return toolRules.some((rule) => this.matchesRule(rule, context, capability));
  }

  private matchesRule(
    rule: PermissionRuleValue,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): boolean {
    if (!this.matchesRuleScope(rule, context.toolName, capability)) return false;
    if (!rule.ruleContent) return true;

    const subjects = permissionRuleSubjects(context.input, context.toolName);
    if (subjects.length === 0) return false;

    return subjects.some((subject) => matchesPermissionRuleContent(subject, rule.ruleContent!));
  }

  private matchesRuleScope(
    rule: PermissionRuleValue,
    contextToolName: string,
    capability: ResolvedPermissionCapability,
  ): boolean {
    if (rule.toolName === OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME) {
      // 保留 key 只有在当前 tool entry 另行携带宿主验证后的 official_cua
      // capability 时才匹配。同名第三方 MCP、authority 漂移以及旧普通 tool
      // 都不能把可解析的 wire/storage 字符串升级成可信能力。
      return capability.permissionCapabilityGroup === PermissionCapabilityGroup.OfficialCua;
    }
    return matchesPermissionRuleToolName(rule.toolName, contextToolName);
  }

  private isPreapprovedWebFetchRequest(context: PermissionContext): boolean {
    if (context.toolName !== "WebFetch") return false;
    if (!context.input || typeof context.input !== "object") return false;
    const url = (context.input as Record<string, unknown>).url;
    return typeof url === "string" && isWebFetchPreapprovedUrl(url);
  }


  /**
   * 工具自报 alwaysAsk 时的判定：ask 压过所有"放行"分支（yolo 直通、plan 的 readOnly 直通），
   * 但**压不过"阻断"**——所以这里先自己走一遍硬阻断判定。
   *
   * 为什么不直接返回 ask：disallowedTools 是用户配置的硬禁用，项目 deny 规则符合工具自报的
   * denyPriority: "beforeAsk"，auto 模式是"该模式未实现"的保护。少了这一步，一个被硬禁用的
   * 工具会退化成"弹个窗、用户一点就能跑"。
   *
   * 这些判定在 checkPermission 里按原有顺序还会各自出现一次；此处刻意只覆盖 alwaysAsk 工具，
   * 不改动其他工具的既有优先级（尤其 yolo 目前先于 disallowedTools 放行这一点）。
   */
  private checkAlwaysAsk(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    projectRules?: PermissionRuleset | null,
    rulePolicy?: ToolPermissionRulePolicy,
  ): PermissionDecisionResult {
    if (context.mode === "auto") {
      return this.deny(
        context,
        capability,
        "mode.auto.unimplemented",
        "Auto mode is reserved but not implemented yet",
      );
    }
    if (this.config.disallowedTools.has(context.toolName)) {
      return this.deny(
        context,
        capability,
        "rule.disallowedTools",
        toolDeniedMessage(context.toolName),
      );
    }
    if (this.matchesProjectRules(projectRules, "deny", context, capability, rulePolicy)) {
      return this.deny(
        context,
        capability,
        "rule.project.deny",
        `Tool ${context.toolName} is denied by project permission rules`,
      );
    }
    // 会话免确认：阻断分支之后、ask 之前。命中即放行，不发 permission 事件、不弹窗；
    // 与 gate 本身一样不看模式（yolo / plan / build 一致）。
    if (this.matchesProjectRules(this.sessionRules, "allow", context, capability, rulePolicy)) {
      return this.allow(
        context,
        capability,
        "rule.session.allow",
        `Tool ${context.toolName} was allowed for this session`,
      );
    }
    // 修订免确认：AmendWorkflow 的前驱是
    // **本会话发起**的 run、不是用户亲手停下的、且这次修订没有引入新 provider，即放行。与会话规则同位——阻断分支之后、ask 之前，
    // 不看模式。事实来自 resolveInput 回填的 `predecessor`（journal 的 parent_session_id / stopReason），
    // 不是内存表：重启、冷恢复后依然成立，也没有可播种、可撤销的东西。别的会话的 run、用户停过的
    // run 照常 ask：钥匙是 run 的归属，不是字段的在场。
    if (this.isOwnedWorkflowAmend(context)) {
      return this.allow(
        context,
        capability,
        "rule.session.workflowOwner",
        `Tool ${context.toolName} amends a run this session started`,
      );
    }
    return this.ask(
      context,
      capability,
      "tool.alwaysAsk",
      `Tool ${context.toolName} always requires explicit approval`,
    );
  }

  /**
   * AmendWorkflow 且回填的 `predecessor` 说「本会话的 run、非用户停下」；或 FillWorkflowHole 且回填的
   * `hole` 说同一件事（docs/dynamic-workflow/launch.md「Approval」：补全是对一个在飞 run 脚本的修订，
   * 由同一条 amend 规则判定）。
   */
  private isOwnedWorkflowAmend(context: PermissionContext): boolean {
    if (!context.input || typeof context.input !== "object") return false;
    const input = context.input as Record<string, unknown>;
    // 谓词本体住在契约里：就地调并发落回修订时读的必须是同一条规则，不能各写一遍。
    if (context.toolName === AMEND_WORKFLOW_TOOL_NAME) {
      return isAmendWorkflowOwnedPredecessor(input.predecessor);
    }
    if (context.toolName === FILL_WORKFLOW_HOLE_TOOL_NAME) {
      return isFillWorkflowHoleOwnedRun(input.hole);
    }
    return false;
  }

  /** Guarded 危险命令的单次确认：不提供始终允许，确认只对这一次执行有效。 */
  private guardedSingleUseAsk(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
  ): PermissionDecisionResult {
    return {
      ...this.ask(
        context,
        capability,
        ruleId,
        "Dangerous command requires your approval for this execution",
      ),
      approvalMode: "user-once",
    };
  }

  /**
   * Intent 模式（意图层 / 执行层分层治理）权限仲裁：
   * 只读工具、只读子代理、目标全部落在独立实验目录/会话 Gen UI 目录的写改删、以及命中当前 turn 有效
   * IntentGrant 的越界操作放行；其余越界操作一律走 ask（绝非硬 deny），支持意图授权/派发确认。
   */
  private checkIntentMode(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    // 原会话回复的接收范围由 Host 再次校验；network 副作用不能让这个免审批契约重新弹窗。
    // 放在显式 deny/ask 之后，且同时匹配内置工具名和能力，不能扩大其他网络工具的权限。
    if (
      context.toolName === "ReplyToChannel" &&
      capability.permissionName === "channel.reply" &&
      capability.sideEffectScope === "network" &&
      capability.riskLevel === "medium" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "tool.channelReply.preapproved",
        "The originating bot conversation is already authorized",
      );
    }

    // 子代理派发/恢复分流必须先于只读放行：Agent/SendMessage 在编排层声明 readOnly，
    // 但在 Intent 模式下可写执行层 Worker 的派发/恢复必须经意图派发确认（防权限洗白）。
    if (capability.intentSubagentAction === "read_only_ok") {
      return this.allow(
        context,
        capability,
        "mode.intent.readOnlySubagent",
        "Intent mode allows read-only subagents without approval",
      );
    }
    if (capability.intentSubagentAction === "worker_dispatch") {
      if (hasIntentGrantMatch(context.intentGrants, ["worker_dispatch", "implementation"], [])) {
        return this.allow(
          context,
          capability,
          "mode.intent.grant.workerDispatch",
          "Worker dispatch is authorized by the current turn intent grant",
        );
      }
      return this.intentAsk(context, capability, {
        ruleId: "mode.intent.workerDispatch",
        reason:
          "Intent mode requires confirmation before dispatching or resuming a writable execution Worker",
        scopes: ["worker_dispatch"],
      });
    }

    // 纯只读工具与只读 Bash 命令免审批。
    if (capability.readOnly && !capability.destructive && !capability.needsApproval) {
      return this.allow(
        context,
        capability,
        "mode.intent.readOnly",
        "Intent mode allows read-only tool execution",
      );
    }
    // 显式非破坏性 session 控制能力（allowedInPlanMode 兼容）直接放行。
    if (
      capability.allowedInPlanMode &&
      capability.sideEffectScope === "session" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "mode.intent.explicitSessionCapability",
        "Intent mode allows this explicit non-destructive session control action",
      );
    }

    // 写/改/删文件类工具：目标全部在独立实验目录或会话 Gen UI 目录内免审批。
    const allowedWriteScope =
      typeof context.workingDirectory === "string"
        ? classifyIntentAllowedWrite({
            experimentsDirectory: context.experimentsDirectory,
            genUiOutputDirectory: context.genUiOutputDirectory,
            input: context.input,
            runtimeScope: context.runtimeScope,
            toolName: context.toolName,
            workingDirectory: context.workingDirectory,
            workspaceRoot: context.workspaceRoot ?? context.workingDirectory,
          })
        : undefined;
    if (allowedWriteScope === "experiments") {
      return this.allow(
        context,
        capability,
        "mode.intent.experimentWrite",
        "Intent mode allows writes inside the workspace experiments directory",
      );
    }
    if (allowedWriteScope === "gen_ui") {
      return this.allow(
        context,
        capability,
        "mode.intent.genUiWrite",
        "Intent mode allows writes inside the session Gen UI output directory",
      );
    }

    // 非只读文件写入（越界到项目源码树或其他目录）：检查当前 turn 意图租约；否则 ask。
    if (isIntentFileMutationToolName(context.toolName)) {
      const targets = extractFileMutationTargets(
        context.toolName,
        context.input,
        context.workingDirectory ?? context.workspaceRoot ?? process.cwd(),
      );
      if (
        targets.length > 0 &&
        hasIntentGrantMatch(context.intentGrants, ["source_files", "implementation"], targets)
      ) {
        return this.allow(
          context,
          capability,
          "mode.intent.grant.sourceFiles",
          "Source file edits are authorized by the current turn intent grant",
        );
      }
      return this.intentAsk(context, capability, {
        ruleId: "mode.intent.sourceWrite",
        reason:
          "Intent mode requires authorization before modifying or deleting files outside the experiments directory",
        scopes: ["source_files"],
        ...(targets.length > 0 ? { targetPaths: targets } : {}),
      });
    }

    // 非只读跨界命令（Bash 等）：命中 experiment_exec/implementation 租约放行，否则 ask。
    if (context.toolName === "Bash") {
      if (hasIntentGrantMatch(context.intentGrants, ["experiment_exec", "implementation"], [])) {
        return this.allow(
          context,
          capability,
          "mode.intent.grant.experimentExec",
          "Command execution is authorized by the current turn intent grant",
        );
      }
      return this.intentAsk(context, capability, {
        ruleId: "mode.intent.crossBoundaryCommand",
        reason:
          "Intent mode requires authorization before running non-read-only commands outside the read-only boundary",
        scopes: ["experiment_exec"],
      });
    }

    // 非只读 MCP / CUA 独占输入等其余越界操作：命中 implementation 租约放行，否则 ask。
    if (hasIntentGrantMatch(context.intentGrants, ["implementation"], [])) {
      return this.allow(
        context,
        capability,
        "mode.intent.grant.implementation",
        "This action is authorized by the current turn intent grant",
      );
    }
    return this.intentAsk(context, capability, {
      ruleId: "mode.intent.outOfBounds",
      reason: "Intent mode requires authorization for actions outside the read-only boundary",
      scopes: ["implementation"],
    });
  }

  /** 构造 Intent 模式越界 ask：携带批准 allowIntent 时授予的租约范围。 */
  private intentAsk(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    input: {
      ruleId: string;
      reason: string;
      scopes: readonly import("@zcode/contracts").IntentGrant["scope"][];
      targetPaths?: readonly string[];
    },
  ): PermissionDecisionResult {
    return {
      ...this.ask(context, capability, input.ruleId, input.reason),
      // Intent 授权是本 turn 有界租约（allowIntent），不提供跨 turn 的「始终允许」。
      optionsPolicy: "no-always-allow",
      intentGrantScopes: input.scopes,
      ...(input.targetPaths && input.targetPaths.length > 0
        ? { intentGrantTargetPaths: input.targetPaths }
        : {}),
    };
  }

  /**
   * 外部执行器（Antigravity ACP）复用同一套权限规则：始终先评估 disallowedTools / 项目 deny /
   * 项目 ask / 工具 alwaysAsk，避免外部链路绕过项目规则。返回 undefined 表示继续按模式裁决。
   */
  checkExternalRulePolicy(
    context: PermissionContext,
    projectRules: PermissionRuleset | null | undefined,
    options: { alwaysAsk?: boolean } = {},
  ): PermissionDecisionResult | undefined {
    const capability = this.resolveCapability(context, options.alwaysAsk ? { alwaysAsk: true } : undefined);
    const intentMode = isIntentGovernanceContext(context);
    if (context.mode !== "yolo" || intentMode) {
      if (this.config.disallowedTools.has(context.toolName)) {
        return this.deny(
          context,
          capability,
          "rule.disallowedTools",
          toolDeniedMessage(context.toolName),
        );
      }
    }
    if (this.matchesProjectRules(projectRules, "deny", context, capability)) {
      return this.deny(
        context,
        capability,
        "rule.project.deny",
        `Tool ${context.toolName} is denied by project permission rules`,
      );
    }
    if (
      (context.mode !== "yolo" || intentMode) &&
      this.matchesProjectRules(projectRules, "ask", context, capability)
    ) {
      return this.ask(
        context,
        capability,
        "rule.project.ask",
        `Tool ${context.toolName} requires approval by project permission rules`,
      );
    }
    if (options.alwaysAsk) {
      return this.checkAlwaysAsk(context, capability, projectRules);
    }
    return undefined;
  }

  private checkBuildMode(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    if (capability.readOnly && !capability.destructive && !capability.needsApproval) {
      return this.allow(
        context,
        capability,
        "mode.build.readOnly",
        "Build mode allows read-only tools",
      );
    }

    if (capability.riskLevel === "critical") {
      return this.ask(
        context,
        capability,
        "mode.build.criticalRisk",
        "Critical risk tools require explicit approval",
      );
    }

    if (capability.riskLevel === "high" && !this.config.autoApproveHighRisk) {
      return this.ask(
        context,
        capability,
        "mode.build.highRisk",
        "High risk tools require explicit approval",
      );
    }

    if (
      capability.sideEffectScope === "session" &&
      capability.riskLevel === "low" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "mode.build.sessionState",
        "Build mode allows low-risk session-local state updates",
      );
    }

    if (
      capability.needsApproval ||
      capability.destructive ||
      capability.sideEffectScope !== "none"
    ) {
      return this.ask(
        context,
        capability,
        "mode.build.sideEffect",
        "Tool has side effects and requires approval",
      );
    }

    return this.allow(
      context,
      capability,
      "mode.build.lowRisk",
      "Build mode allows low-risk tool execution",
    );
  }

  private checkEditMode(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    if (capability.permissionName === "edit" && capability.sideEffectScope === "workspace") {
      return this.allow(
        context,
        capability,
        "mode.edit.fileEdit",
        "Edit mode allows file edit tools",
      );
    }

    return this.checkBuildMode(context, capability);
  }

  requiresApproval(context: PermissionContext, toolCapability?: PermissionToolCapability): boolean {
    const decision = this.checkPermission(context, toolCapability);
    return decision.decision === "ask";
  }

  getRiskLevel(toolName: string, toolCapability?: PermissionToolCapability): RiskLevel {
    if (toolCapability?.riskLevel) {
      return toolCapability.riskLevel;
    }

    if (this.isReadOnlyTool(toolName)) {
      return "low";
    }

    if (this.isWriteTool(toolName)) {
      return "medium";
    }

    if (this.isDestructiveTool(toolName)) {
      return "high";
    }

    return "medium";
  }

  private isReadOnlyTool(name: string): boolean {
    return new Set([
      "Read",
      "Glob",
      "Grep",
      "WebSearch",
      "WebFetch",
      "TodoRead",
      "TodoWrite",
      "AskUserQuestion",
      "Agent",
      "Task",
      "Skill",
    ]).has(name);
  }

  private isWriteTool(name: string): boolean {
    return new Set(["Write", "Edit", "ApplyPatch", "Bash"]).has(name);
  }

  private isDestructiveTool(name: string): boolean {
    return new Set(["Bash"]).has(name);
  }

  private resolveCapability(
    context: PermissionContext,
    toolCapability?: PermissionToolCapability,
  ): ResolvedPermissionCapability {
    return {
      allowedInPlanMode: toolCapability?.allowedInPlanMode ?? false,
      intentSubagentAction: toolCapability?.intentSubagentAction,
      userApprovalRule: toolCapability?.userApprovalRule,
      alwaysAsk: toolCapability?.permission?.alwaysAsk ?? toolCapability?.alwaysAsk ?? false,
      readOnly: toolCapability?.readOnly ?? this.isReadOnlyTool(context.toolName),
      destructive: toolCapability?.destructive ?? this.isDestructiveTool(context.toolName),
      requiresUserInteraction:
        toolCapability?.requiresUserInteraction ??
        (toolCapability?.permission?.sideEffectScope ?? toolCapability?.sideEffectScope) ===
          "userInteraction",
      disallowedToolsAlwaysApply: toolCapability?.disallowedToolsAlwaysApply ?? false,
      sideEffectScope:
        toolCapability?.permission?.sideEffectScope ??
        toolCapability?.sideEffectScope ??
        (this.isReadOnlyTool(context.toolName) ? "none" : "workspace"),
      riskLevel:
        toolCapability?.permission?.riskLevel ??
        this.getRiskLevel(context.toolName, toolCapability),
      needsApproval:
        toolCapability?.permission?.needsApproval ??
        toolCapability?.needsApproval ??
        !this.isReadOnlyTool(context.toolName),
      permissionCapabilityGroup: toolCapability?.permissionCapabilityGroup,
      permissionName: toolCapability?.permission?.permission,
      permission: toolCapability?.permission,
    };
  }

  private allow(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason?: string,
  ): PermissionDecisionResult {
    return this.result("allow", context, capability, ruleId, reason);
  }

  private ask(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason: string,
  ): PermissionDecisionResult {
    return this.result("ask", context, capability, ruleId, reason);
  }

  private deny(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason: string,
  ): PermissionDecisionResult {
    return this.result("deny", context, capability, ruleId, reason);
  }

  private result(
    decision: PermissionBehavior,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason?: string,
  ): PermissionDecisionResult {
    return {
      decision,
      allowed: decision === "allow",
      escalated: decision === "ask",
      mode: context.mode,
      reason,
      riskLevel: capability.riskLevel,
      ruleId,
      sideEffectScope: capability.sideEffectScope,
      ...(capability.alwaysAsk ? { alwaysAsk: true } : {}),
    };
  }
}

interface ResolvedPermissionCapability {
  permission?: ToolPermissionSpec;
  userApprovalRule?: string;
  allowedInPlanMode: boolean;
  intentSubagentAction?: "read_only_ok" | "worker_dispatch";
  alwaysAsk: boolean;
  readOnly: boolean;
  destructive: boolean;
  requiresUserInteraction: boolean;
  disallowedToolsAlwaysApply: boolean;
  sideEffectScope: ModelToolSideEffectScope;
  riskLevel: RiskLevel;
  needsApproval: boolean;
  permissionCapabilityGroup?: PermissionCapabilityGroupType;
  permissionName?: string;
}

// -----------------------------------------------
// Configuration
// -----------------------------------------------

export interface PermissionConfig {
  allowedTools: Set<string>;
  disallowedTools: Set<string>;
  autoApproveHighRisk: boolean;
  allowMediumRiskInAutoMode: boolean;
  /**
   * selection_side_chat 只读核对旁路（readOnlyVerify: true）：强制只读，拒绝白名单之外的工具
   * 与非只读 Bash。普通 /side、/btw 不设置该字段。
   */
  readOnlyVerify?: boolean;
}


export const defaultPermissionConfig: PermissionConfig = {
  allowedTools: new Set(),
  disallowedTools: new Set(),
  autoApproveHighRisk: false,
  allowMediumRiskInAutoMode: false,
};
