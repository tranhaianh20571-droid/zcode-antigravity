import { CONTEXT_SOURCE_INSTRUCTIONS_READ_FAILED } from "@zcode/contracts";
import {
  traceContextToLogContext,
  createContextBuilder,
  createSubagentContextBuilder,
} from "../deps.js";
import type {
  Model,
  ModelToolCall,
  SkillLoadOutcome,
  TraceContext,
  ContextSourceSnapshot,
  ContextBuilder,
  ContextBuilderConfig,
  ContextBuildResult,
} from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ResolvedUserInstructions } from "../../context/types.js";
import { initializeClaudeMemContext, refreshClaudeMemAfterCompaction } from "./claude-mem.js";
import { shouldUseMidConversationSystem } from "../helpers/runtime-provider-request-messages.js";
import { buildContextHistoryEntries } from "./context-history-entries.js";
import { resolveRuntimeEmbeddedSearchEnabled } from "./embedded-search-branch.js";
import { getContextSourceShellDisplayName } from "./session-shell-environment.js";
import {
  ensureGenUiOutputDirectory,
  resolveGenUiOutputDirectory,
} from "../helpers/gen-ui-output.js";

export { buildContextHistoryEntries };

export async function ensureContextInitialized(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
  model?: Model,
): Promise<void> {
  if (this.contextInitialized) return;

  const shellDisplayName = getContextSourceShellDisplayName(this);
  // child 的快照只由父级传下的配置组成（envInfo、日期、指令快照），端口只留给 cd 之后的环境探测。
  // 修复原因：child 持有父级端口后在这里走完整解析，会重新查找 project root、探测 Project Context，
  // 而 child 的 context builder 不使用这些结果，每次启动都白读一次磁盘。
  const contextSourcePort = this.config.subagentContext ? undefined : this.contextSourcePort;
  const snapshot = contextSourcePort
    ? await contextSourcePort.resolveContextSources(
        {
          workingDirectory: this.workingDirectory,
          currentDate: this.config.currentDate,
          effectiveShellDisplayName: shellDisplayName,
          envInfo: this.config.envInfo,
          userInstructions: this.config.userInstructions
            ? {
                ...this.config.userInstructions,
                workingDirectory:
                  this.config.userInstructions.workingDirectory ?? this.workingDirectory,
              }
            : undefined,
          projectContext: this.config.projectContext,
          trace: traceContext,
        },
        { signal: undefined },
      )
    : this.createConfigOnlyContextSnapshot(this.workingDirectory);

  this.workingDirectory = snapshot.workingDirectory;
  // Bash cd 之后 workingDirectory 会变化，但 workspaceRoot 仍表示会话初始工作区边界。
  this.workspaceRoot = snapshot.workingDirectory;
  this.contextSourceSnapshot = snapshot;
  this.sessionStartGitPrefetch = true;
  this.startMcpStartup(traceContext);
  this.skillLoadOutcome = await this.discoverSkillsForContext(traceContext);
  await initializeClaudeMemContext(this, snapshot);
  // 读不出来的文件不算删除：这一轮的比较不把它们列进 removed，模型保留已宣告的副本。
  this.unreadableInstructionPaths = new Set(
    unreadableInstructionPaths(this, snapshot, traceContext),
  );
  await ensureGenUiOutputDirectory(this);
  this.contextBuilder = this.createContextBuilderFromSnapshot(snapshot, {
    model,
  });
  // Bug 根因：模型创建失败轮会在 Context 首次可初始化前接纳并持久化用户输入。
  // init 会替换全部内存历史，因此先保留这些权威运行条目，再接到新建的 Context 前缀之后。
  const preContextEntries = [...this.messageHistory.borrowReadOnlyRuntimeEntries()];
  this.initializeMessageHistoryFromContext(this.contextBuilder, traceContext);
  this.messageHistory.addEntries(preContextEntries);
  this.contextInitialized = true;
}

/**
 * 本会话可用 skill 的唯一事实：端口有实时目录时读它的当前快照（只读内存，不做 IO），
 * 否则用 context 初始化时的发现结果（workflow child、测试注入的端口）。
 * context 初始化时的结果另外只决定 system prompt 里的 skill 引导语，会话开始后不变。
 */
export function currentSkillCatalog(runtime: AgentRuntimeInternal): SkillLoadOutcome | undefined {
  return runtime.skillPort?.currentCatalog?.() ?? runtime.skillLoadOutcome;
}

export async function getSkillCatalog(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<SkillLoadOutcome> {
  // Composer 曾独立扫描磁盘，与 Session 实际可用的 Skill 不一致。先经过 runtime 唯一的
  // context 初始化门，再返回与列表公告、Skill tool 同一份目录的防御性副本。
  await this.ensureContextInitialized(traceContext);
  const outcome = currentSkillCatalog(this) ?? {
    skills: [],
    diagnostics: [],
    totalDiscovered: 0,
  };
  return {
    skills: outcome.skills.map((skill) => ({ ...skill })),
    diagnostics: outcome.diagnostics.map((diagnostic) => ({ ...diagnostic })),
    totalDiscovered: outcome.totalDiscovered,
  };
}

export function createContextBuilderFromSnapshot(
  this: AgentRuntimeInternal,
  snapshot: ContextSourceSnapshot,
  options: {
    model?: Model;
    persistEnvInfo?: boolean;
    claudeMemTimeline?: string;
  } = {},
): ContextBuilder {
  const envInfo = snapshot.envInfo;
  // 同步 preview / config-only fallback 会构造 unknown envInfo。
  // 这类临时值不能写回 config，否则首轮真实 context source 会把它当作显式 envInfo，
  // 从而跳过 Node env/git 探测。
  if (options.persistEnvInfo !== false) {
    // 执行模型属于 model step，不写回可复用的 Context Source。
    this.config.envInfo = envInfo;
  }
  const totalTokensReminder = this.config.totalTokensReminder?.enabled === true;
  if (this.config.subagentContext) {
    return createSubagentContextBuilder({
      agentPrompt: this.config.subagentContext.agentPrompt,
      ...(this.config.subagentContext.roleIdentity !== undefined
        ? { roleIdentity: this.config.subagentContext.roleIdentity }
        : {}),
      currentDate: snapshot.currentDate,
      envInfo,
      model: options.model,
      userInstructions: this.config.subagentContext.userInstructions,
      totalTokensReminder,
    });
  }

  const contextConfig: ContextBuilderConfig = {
    workingDirectory: snapshot.workingDirectory,
    additionalDirectories: this.config.additionalDirectories,
    envInfo,
    model: options.model,
    ...(options.model
      ? { midConversationSystem: shouldUseMidConversationSystem(this.config, options.model) }
      : {}),
    presentationSurface: this.config.presentationSurface,
    ...(() => {
      const genUiOutputDirectory = resolveGenUiOutputDirectory(this);
      return {
        genUiOutputDirectory,
        genUiReferenceDirectory: genUiOutputDirectory
          ? this.config.genUiReferenceDirectory
          : undefined,
      };
    })(),
    currentDate: snapshot.currentDate,
    userInstructions: snapshot.userInstructions,
    projectContext: snapshot.projectContext,
    ...(this.claudeMemEnabled ? { memoryPromptMode: "claude-mem" as const } : {}),
    claudeMemTimeline:
      options.claudeMemTimeline === undefined ? this.claudeMemTimeline : options.claudeMemTimeline,
    skills: this.skillLoadOutcome,
    agentProfiles: this.config.subagents?.profiles,
    embeddedSearchEnabled: resolveRuntimeEmbeddedSearchEnabled(this),
    customSystemPrompt: this.config.systemPrompt,
    workflowActor: this.config.workflowActor,
    outputStyle: this.config.outputStyle,
    compact: this.config.compact,
    guidanceToolNames: this.getTools(options.model).map((tool) => tool.name),
    totalTokensReminder,
  };

  return createContextBuilder(contextConfig).setToolRegistry(this.registry);
}

/** 本次读取中读不出来的指令文件路径，每个路径记一条 warn。 */
function unreadableInstructionPaths(
  runtime: AgentRuntimeInternal,
  sources: Pick<ContextSourceSnapshot, "diagnostics">,
  traceContext: TraceContext,
): string[] {
  const paths = sources.diagnostics.flatMap((diagnostic) =>
    diagnostic.code === CONTEXT_SOURCE_INSTRUCTIONS_READ_FAILED && diagnostic.path
      ? [diagnostic.path]
      : [],
  );
  for (const path of paths) {
    runtime.logger?.warn("Instruction file read failed", {
      ...traceContextToLogContext(traceContext),
      event: "context.instructions.read_failed",
      path,
    });
  }
  return paths;
}

export interface InstructionSourcesReread {
  userInstructions: ResolvedUserInstructions | undefined;
  /** 读不出来、但 runtime 没有持有的路径；采用重读后这些路径仍不算删除。 */
  unreadablePaths: string[];
  /** claude-mem 在 compaction 时刷新后的时间线；undefined 表示本次没有新快照。 */
  claudeMemTimeline?: string | null;
}

/**
 * compaction 收尾时重读指令文件，只读不改 runtime。
 * 修复原因：原来 compaction 沿用 runtime 启动时读到的内容；会话中途改过的 AGENTS.md
 * 在 compact 之后仍以旧内容宣告，模型一直看不到新内容。
 * 没有 context port（子 agent）时不重读；读取失败、或 runtime 持有的文件读不出来时返回 undefined，
 * 沿用原内容；取消时抛出。
 */
export async function rereadInstructionSources(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  signal?: AbortSignal,
): Promise<InstructionSourcesReread | undefined> {
  const port = runtime.config.subagentContext ? undefined : runtime.contextSourcePort;
  const snapshot = runtime.contextSourceSnapshot;
  const readContextSources = Boolean(port && snapshot);
  if (!readContextSources && !runtime.claudeMemEnabled) return undefined;
  const userInstructions = runtime.config.userInstructions;
  try {
    // 传入快照里的 envInfo 与 projectContext，端口不再探测环境与 Git。
    const [sources, claudeMemTimeline] = await Promise.all([
      readContextSources && port && snapshot
        ? port.resolveContextSources(
            {
              workingDirectory: snapshot.workingDirectory,
              currentDate: snapshot.currentDate,
              envInfo: snapshot.envInfo,
              projectContext: snapshot.projectContext,
              userInstructions: userInstructions
                ? {
                    ...userInstructions,
                    workingDirectory:
                      userInstructions.workingDirectory ?? snapshot.workingDirectory,
                  }
                : undefined,
              trace: traceContext,
            },
            { signal },
          )
        : Promise.resolve(undefined),
      refreshClaudeMemAfterCompaction(runtime, signal),
    ]);
    const unreadablePaths =
      readContextSources && sources
        ? unreadableInstructionPaths(runtime, sources, traceContext)
        : [];
    // runtime 持有的文件读不出来：整次重读作废，沿用原内容，下一次读取再试。
    const held = runtime.latestContextBuildResult?.metaUserAttachments.find(
      (item) => item.source === "context_prefix",
    )?.files;
    if (readContextSources && held?.some((file) => unreadablePaths.includes(file.path))) {
      return undefined;
    }
    return {
      userInstructions: readContextSources ? sources?.userInstructions : snapshot?.userInstructions,
      unreadablePaths,
      ...(claudeMemTimeline !== undefined ? { claudeMemTimeline } : {}),
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    runtime.logger?.warn("Instruction re-read after compaction failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "context.instructions.reread_failed",
    });
    return undefined;
  }
}

/**
 * 按重读的内容构建一次公告来源，只给 summary 之前的指令公告用；不改 runtime。
 */
export function buildRereadInstructionContext(
  runtime: AgentRuntimeInternal,
  reread: InstructionSourcesReread,
  model: Model | undefined,
): ContextBuildResult | undefined {
  const snapshot = runtime.contextSourceSnapshot;
  if (!snapshot) return undefined;
  return runtime
    .createContextBuilderFromSnapshot(
      { ...snapshot, userInstructions: reread.userInstructions },
      {
        model,
        persistEnvInfo: false,
        claudeMemTimeline: reread.claudeMemTimeline ?? undefined,
      },
    )
    .build();
}

/**

 * compaction 提交后采用重读的内容：更新 context 快照，按它重建公告来源，
 * 指令增量的 reason 改为 compaction。不改历史里的 system 前缀，也不改工作目录、环境与 Git 预取标记。
 * 修复原因：原来重读结果在 compact 落库之前就交给 runtime；compact 失败或取消时 runtime 已持有新内容，
 * 历史里却还是旧公告，下一次请求以 session_start 为原因宣告这次变化。
 */
export function applyRereadInstructionSources(
  runtime: AgentRuntimeInternal,
  reread: InstructionSourcesReread,
  model: Model | undefined,
): void {
  const snapshot = runtime.contextSourceSnapshot;
  if (!snapshot) return;
  runtime.contextSourceSnapshot = { ...snapshot, userInstructions: reread.userInstructions };
  if (reread.claudeMemTimeline !== undefined) {
    runtime.claudeMemTimeline = reread.claudeMemTimeline ?? undefined;
  }
  runtime.unreadableInstructionPaths = new Set(reread.unreadablePaths);
  runtime.contextBuilder = runtime.createContextBuilderFromSnapshot(runtime.contextSourceSnapshot, {
    model,
  });
  runtime.latestContextBuildResult = runtime.contextBuilder.build();
  runtime.instructionRefreshReason = "compaction";
}

export async function discoverSkillsForContext(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<SkillLoadOutcome | undefined> {
  if (!this.skillPort) {
    return undefined;
  }

  try {
    const outcome = await this.skillPort.discoverSkills({
      workingDirectory: this.workingDirectory,
      trace: traceContext,
    });
    this.logger?.debug("Skills discovered", {
      ...traceContextToLogContext(traceContext),
      diagnosticCount: outcome.diagnostics.length,
      module: "core.runtime",
      skillCount: outcome.skills.length,
      totalDiscovered: outcome.totalDiscovered,
    });
    return outcome;
  } catch (error) {
    this.logger?.warn("Skill discovery failed", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      module: "core.runtime",
    });
    return {
      skills: [],
      diagnostics: [
        {
          code: "skill_scan_failed",
          severity: "warning",
          message: error instanceof Error ? error.message : String(error),
        },
      ],
      totalDiscovered: 0,
    };
  }
}

export function createConfigOnlyContextSnapshot(
  this: AgentRuntimeInternal,
  workingDirectory: string,
): ContextSourceSnapshot {
  return {
    workingDirectory,
    envInfo: this.config.envInfo ?? {
      cwd: workingDirectory,
      platform: "unknown",
      shell: "unknown",
      osVersion: "unknown",
      nodeVersion: "unknown",
    },
    currentDate: this.config.currentDate,
    projectContext: this.config.projectContext,
    diagnostics: [],
  };
}

export function initializeMessageHistoryFromContext(
  this: AgentRuntimeInternal,
  contextBuilder: ContextBuilder,
  traceContext: TraceContext,
): void {
  const contextResult = contextBuilder.build();
  this.latestContextBuildResult = contextResult;
  this.messageHistory.init(buildContextHistoryEntries(contextResult));

  this.logger?.debug("Context built", {
    ...traceContextToLogContext(traceContext),
    event: "context.built",
    module: "core.runtime",
    sectionCount: contextResult.sections.length,
    status: "completed",
    tokenMethod: "estimated",
    tokenizer: "zcode.estimateTokens.v1",
    totalChars: contextResult.totalChars,
    totalTokens: contextResult.totalTokens,
    sections: contextResult.sections.map((s) => ({
      name: s.name,
      source: s.source,
      chars: s.chars,
      tokens: s.tokens,
      tokenMethod: "estimated",
      confidence: "medium",
      tokenizer: "zcode.estimateTokens.v1",
      preview: s.preview,
      content: s.content,
    })),
  });
}

export function extractToolCallsFromResult(
  this: AgentRuntimeInternal,
  result: any,
): ModelToolCall[] {
  const toolCalls: ModelToolCall[] = [];

  // Try different result formats
  const responses = result.responses ?? result.finishReasons ?? [];

  for (const response of responses) {
    if (response.toolCalls && Array.isArray(response.toolCalls)) {
      for (const tc of response.toolCalls) {
        toolCalls.push({
          id: tc.id,
          name: tc.name ?? tc.toolName,
          input: tc.input,
          providerExecuted: tc.providerExecuted,
          blockIndex: tc.blockIndex,
          ...(tc.providerReplay ? { providerReplay: tc.providerReplay } : {}),
        });
      }
    }
  }

  // Also check for flat tool_calls array
  if (result.toolCalls && Array.isArray(result.toolCalls)) {
    for (const tc of result.toolCalls) {
      if (!toolCalls.find((c) => c.id === tc.id)) {
        toolCalls.push({
          id: tc.id,
          name: tc.name ?? tc.toolName,
          input: tc.input,
          providerExecuted: tc.providerExecuted,
          blockIndex: tc.blockIndex,
          ...(tc.providerReplay ? { providerReplay: tc.providerReplay } : {}),
        });
      }
    }
  }

  return toolCalls;
}

export function shouldStreamModelText(this: AgentRuntimeInternal): boolean {
  return this.config.modelStreaming === "on";
}
