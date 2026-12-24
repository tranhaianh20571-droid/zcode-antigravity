// Ticket 05 Pass 5A-2：入口门控纯函数。本地事实优先，决定 0 次调用（main / 直接 worker）或最多 1 次 Decider。
import type { EntryDeciderEntryKind, EntryDeciderWorkerSnapshot } from "@zcode/contracts";

export interface EntryDeciderGateFacts {
  entry: EntryDeciderEntryKind;
  readOnlyVerify: boolean;
  pendingInteractions: number;
  runningWorkers: readonly EntryDeciderWorkerSnapshot[];
  selectedWorkerId?: string;
  inkAnchorPurpose?: "reference" | "target";
  userText: string;
  hasAttachmentsOrContext?: boolean;
  deciderEnabled: boolean;
  deciderConfigured: boolean;
}

export type EntryDeciderGateReason =
  | "not_user_submit"
  | "read_only_verify"
  | "pending_interaction"
  | "stop_or_emergency"
  | "attachments_require_main"
  | "no_running_workers"
  | "explicit_target_unavailable"
  | "ordinary_text"
  | "decider_disabled"
  | "decider_unconfigured";

export type EntryDeciderGateDecision =
  | { readonly kind: "main"; readonly reason: EntryDeciderGateReason }
  | {
      readonly kind: "worker";
      readonly agentId: string;
      readonly executionId: string;
      readonly reason: "explicit_target";
    }
  | {
      readonly kind: "decider";
      readonly reason: "ambiguous_targets" | "ambiguous_intent" | "ambiguous_correction";
    };

// 明确的停止/暂停/急停词：0 次 Decider，保留现有 stop 路径与主模型对文本的处理。
const STOP_OR_EMERGENCY_PATTERN =
  /\b(?:stop|pause|halt|abort|cancel|emergency)\b|急停|紧急停止|暂停|停止|停下|停住|别做了|不要做了|先停/i;

// 指令/纠偏线索：用于判定「运行中 Worker 的口头纠偏归属」是否歧义；普通问答不匹配。
const DIRECTIVE_OR_CORRECTION_PATTERN =
  /\b(?:change|update|fix|adjust|switch|use|replace|correct|instead|continue|resume|redirect|revert|undo|set|turn|move|keep|modify|alter|rewrite|refactor|do\s+not|don't|not\s+that|wrong)\b|改成|改为|换成|换回|不要|别用|别再|纠正|纠偏|调整|修改|继续|重来|重做|改用|应该用|不是这个|错了|直接|重新运行/i;

const QUESTION_OR_REFERENCE_PATTERN =
  /[?？]|\b(?:what|why|how|which|where|when|who|explain|describe|show|check|read|look|reference|compare|summarize|summary)\b|什么|为什么|为何|如何|怎么|怎样|是否|吗|呢|解释|说明|看看|看一下|核对|对比|总结|检查|怎么回事/i;

const MENTION_TOKEN_PATTERN = /(?:^|[\s,，。.!！?？、])@([a-zA-Z0-9._:-]+)/g;

/**
 * 本地门控（纯函数）：不访问 I/O、不调用端口，只按输入事实做确定性分流。
 * 规则顺序与 05 ticket「Pass 5A-2 设计 · 门控规则」表一致。
 */
export function decideEntryGate(facts: EntryDeciderGateFacts): EntryDeciderGateDecision {
  if (facts.entry !== "user_submit") {
    return { kind: "main", reason: "not_user_submit" };
  }
  if (facts.readOnlyVerify) {
    return { kind: "main", reason: "read_only_verify" };
  }
  if (facts.pendingInteractions > 0) {
    return { kind: "main", reason: "pending_interaction" };
  }
  if (STOP_OR_EMERGENCY_PATTERN.test(facts.userText)) {
    return { kind: "main", reason: "stop_or_emergency" };
  }
  if (facts.hasAttachmentsOrContext === true) {
    return { kind: "main", reason: "attachments_require_main" };
  }
  const workers = facts.runningWorkers.filter(
    (worker) => worker.agentId.trim().length > 0 && worker.executionId.trim().length > 0,
  );
  if (workers.length === 0) {
    return { kind: "main", reason: "no_running_workers" };
  }

  const selectedWorker = explicitTargetDecision(facts, workers);
  if (selectedWorker) return selectedWorker;

  const ambiguity = classifyAmbiguity(facts, workers);
  if (!ambiguity) {
    return { kind: "main", reason: "ordinary_text" };
  }
  if (!facts.deciderEnabled) {
    return { kind: "main", reason: "decider_disabled" };
  }
  if (!facts.deciderConfigured) {
    return { kind: "main", reason: "decider_unconfigured" };
  }
  return ambiguity;
}

function explicitTargetDecision(
  facts: EntryDeciderGateFacts,
  workers: readonly EntryDeciderWorkerSnapshot[],
): EntryDeciderGateDecision | undefined {
  // 多个显式目标或选中项与正文冲突时，不能只投给恰好排在第一位的 Worker。
  const targets = new Set(extractMentionTargets(facts.userText));
  const selectedId = facts.selectedWorkerId?.trim();
  if (selectedId) targets.add(selectedId);
  if (!targets.size) return undefined;
  const worker = workers.find((candidate) => targets.has(candidate.agentId));
  if (!worker || targets.size !== 1) {
    return { kind: "main", reason: "explicit_target_unavailable" };
  }
  return {
    kind: "worker",
    agentId: worker.agentId,
    executionId: worker.executionId,
    reason: "explicit_target",
  };
}

function extractMentionTargets(text: string): string[] {
  const targets: string[] = [];
  MENTION_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_TOKEN_PATTERN.exec(text)) !== null) {
    if (match[1]) targets.push(match[1]);
  }
  return targets;
}

function classifyAmbiguity(
  facts: EntryDeciderGateFacts,
  workers: readonly EntryDeciderWorkerSnapshot[],
): Extract<EntryDeciderGateDecision, { kind: "decider" }> | undefined {
  const directive = DIRECTIVE_OR_CORRECTION_PATTERN.test(facts.userText);
  // 同时运行多个 Worker 不能单独构成歧义。提问也可能带有 fix、修改等动词，先排除普通问答。
  if (
    facts.inkAnchorPurpose !== "target" &&
    (!directive || QUESTION_OR_REFERENCE_PATTERN.test(facts.userText))
  ) {
    return undefined;
  }
  if (workers.length > 1) {
    return { kind: "decider", reason: "ambiguous_targets" };
  }
  if (facts.inkAnchorPurpose === "reference") {
    return { kind: "decider", reason: "ambiguous_intent" };
  }
  if (facts.inkAnchorPurpose === "target") {
    return { kind: "decider", reason: directive ? "ambiguous_correction" : "ambiguous_intent" };
  }
  if (directive) {
    return { kind: "decider", reason: "ambiguous_correction" };
  }
  return undefined;
}
