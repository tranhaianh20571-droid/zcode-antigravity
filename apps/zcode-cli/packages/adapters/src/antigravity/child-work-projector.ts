import {
  SessionEventType,
  createMessageId,
  createPartId,
  createSessionId,
  createTurnId,
  type ExternalTurnHost,
  type MessageId,
  type SessionId,
  type TurnId,
} from "@zcode/contracts";
import type {
  AntigravityChildWorkChild,
  AntigravityChildWorkScan,
  AntigravityChildWorkWatcher,
} from "./child-work-watcher.js";
import {
  extractAntigravitySubagentLaunch,
  normalizeStatus,
  sanitizeId,
  type AntigravityChildAttribution,
  type AntigravitySubagentToolProjection,
  type AntigravitySubagentToolStatus,
} from "./child-work-launch.js";
import {
  projectAntigravityChildTranscriptSteps,
  type PendingChildTool,
} from "./child-work-transcript.js";

export {
  extractAntigravitySubagentLaunch,
  type AntigravityChildAttribution,
  type AntigravitySubagentLaunch,
  type AntigravitySubagentToolProjection,
  type AntigravitySubagentToolProjectionResolver,
  type ExtractedAntigravitySubagentLaunch,
} from "./child-work-launch.js";

const DEFAULT_DISCOVERY_GRACE_MS = 1_000;
const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

export interface AntigravityChildWorkProjectorOptions {
  readonly host: ExternalTurnHost;
  readonly watcher: AntigravityChildWorkWatcher;
  readonly modelId: string;
  readonly providerId?: string;
  readonly discoveryGraceMs?: number;
  readonly now?: () => number;
}

interface LaunchProjection {
  readonly toolCallId: string;
  readonly agentId: string;
  readonly role: string;
  readonly prompt: string;
  readonly description: string;
  readonly childSessionId: SessionId;
  readonly childTurnId: TurnId;
  readonly userMessageId: MessageId;
  readonly assistantMessageId: MessageId;
  readonly assistantCreatedAt: number;
  readonly launchedAt: number;
  readonly metadata: Record<string, unknown>;
  readonly textSegments: string[];
  readonly pendingToolCalls: PendingChildTool[];
  toolStatus: AntigravitySubagentToolStatus;
  childStatus: "running" | "completed" | "failed" | "stopped";
  nativeChildId?: string;
  bound: boolean;
  started: boolean;
  finalized: boolean;
  nextBlockIndex: number;
  toolCallCount: number;
  transcriptTruncated: boolean;
}

export class AntigravityChildWorkProjector {
  readonly #host: ExternalTurnHost;
  readonly #watcher: AntigravityChildWorkWatcher;
  readonly #modelId: string;
  readonly #providerId: string | undefined;
  readonly #discoveryGraceMs: number;
  readonly #now: () => number;
  readonly #launches = new Map<string, LaunchProjection>();
  readonly #nativeChildToLaunch = new Map<string, LaunchProjection>();
  #latestScan: AntigravityChildWorkScan | undefined;
  #pollChain: Promise<void> = Promise.resolve();

  constructor(options: AntigravityChildWorkProjectorOptions) {
    this.#host = options.host;
    this.#watcher = options.watcher;
    this.#modelId = options.modelId;
    this.#providerId = options.providerId;
    this.#discoveryGraceMs = options.discoveryGraceMs ?? DEFAULT_DISCOVERY_GRACE_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  get latestScan(): AntigravityChildWorkScan | undefined {
    return this.#latestScan;
  }

  get rejectedSymlinkPaths(): readonly string[] {
    return this.#watcher.rejectedSymlinkPaths;
  }

  async resolveToolCall(input: {
    readonly toolCallId: string;
    readonly title?: string;
    readonly kind?: string;
    readonly rawInput?: Record<string, unknown>;
    readonly status?: string;
  }): Promise<AntigravitySubagentToolProjection | undefined> {
    const extracted = extractAntigravitySubagentLaunch(input);
    if (!extracted) return undefined;
    const existing = this.#launches.get(input.toolCallId);
    if (existing) {
      return this.#projectionFor(existing);
    }
    const launches = extracted.launches;
    const now = this.#now();
    const toolStatus = normalizeStatus(input.status ?? "running");
    for (let index = 0; index < launches.length; index += 1) {
      const launch = launches[index]!;
      const agentId = index === 0 ? input.toolCallId : `${input.toolCallId}#${index + 1}`;
      const childSessionId = createSessionId(
        `subagent_antigravity_${sanitizeId(agentId)}`,
      );
      const childTurnId = createTurnId(`antigravity_${childSessionId}`);
      const userMessageId = createMessageId(`antigravity_${sanitizeId(agentId)}_user`);
      const assistantMessageId = createMessageId(
        `antigravity_${sanitizeId(agentId)}_assistant`,
      );
      const description = launch.prompt || launch.role;
      const metadata: Record<string, unknown> = {
        agentId,
        agentType: launch.role,
        background: true,
        childSessionId,
        description,
        modelId: this.#modelId,
        nonReplayable: true,
        prompt: launch.prompt,
        providerApiType: "antigravity-acp",
        readOnly: true,
        role: launch.role,
        source: "antigravity-acp",
        status: toolStatus,
        subagentType: launch.role,
        toolKind: extracted.toolKind,
        ...(this.#providerId ? { providerId: this.#providerId } : {}),
      };
      const projection: LaunchProjection = {
        agentId,
        assistantCreatedAt: now,
        assistantMessageId,
        bound: false,
        childSessionId,
        childStatus: "running",
        childTurnId,
        description,
        finalized: false,
        launchedAt: now,
        metadata,
        nextBlockIndex: 0,
        pendingToolCalls: [],
        prompt: launch.prompt,
        role: launch.role,
        started: false,
        textSegments: [],
        toolCallCount: 0,
        toolCallId: input.toolCallId,
        toolStatus,
        transcriptTruncated: false,
        userMessageId,
      };
      this.#launches.set(agentId, projection);
      await this.#startLaunchProjection(projection);
    }
    const primary = this.#launches.get(input.toolCallId)!;
    return this.#projectionFor(primary);
  }

  async updateToolCall(input: {
    readonly toolCallId: string;
    readonly status?: string;
  }): Promise<AntigravitySubagentToolProjection | undefined> {
    const projection = this.#launches.get(input.toolCallId);
    if (!projection) return undefined;
    const status = normalizeStatus(input.status ?? "completed");
    projection.toolStatus = status;
    const metadata = {
      ...projection.metadata,
      status,
    };
    Object.assign(projection.metadata, metadata);
    return { input: this.#toolInputFor(projection), metadata, toolName: "Agent" };
  }

  async poll(): Promise<void> {
    const next = this.#pollChain.then(() => this.#pollOnce());
    this.#pollChain = next.catch(() => undefined);
    await next;
  }

  hasPendingBackgroundWork(): boolean {
    const scan = this.#latestScan;
    if (scan && (scan.activeChildIds.length > 0 || scan.unreadHighPriorityMessages.length > 0)) {
      return true;
    }
    const now = this.#now();
    for (const launch of this.#launches.values()) {
      if (launch.finalized || launch.childStatus !== "running") continue;
      if (launch.bound) return true;
      if (
        launch.toolStatus === "pending" ||
        launch.toolStatus === "running" ||
        now - launch.launchedAt < this.#discoveryGraceMs
      ) {
        return true;
      }
    }
    return false;
  }

  resolveChildAttribution(
    nativeChildId?: string,
    roleHint?: string,
  ): AntigravityChildAttribution {
    let launch = nativeChildId ? this.#nativeChildToLaunch.get(nativeChildId) : undefined;
    if (!launch && nativeChildId) {
      launch = [...this.#launches.values()].find(
        (candidate) => candidate.toolCallId === nativeChildId || candidate.agentId === nativeChildId,
      );
    }
    if (!launch && roleHint) {
      launch = [...this.#launches.values()].find(
        (candidate) => candidate.role.toLowerCase() === roleHint.toLowerCase(),
      );
    }
    const resolvedRole = roleHint ?? launch?.role;
    if (launch) {
      return {
        childSessionId: launch.childSessionId,
        ...(resolvedRole ? { subagentRole: resolvedRole } : {}),
      };
    }
    if (nativeChildId) {
      const scanChild = this.#latestScan?.children.find((child) => child.childId === nativeChildId);
      const scanRole = resolvedRole ?? scanChild?.role;
      return {
        childSessionId: createSessionId(`subagent_antigravity_${sanitizeId(nativeChildId)}`),
        ...(scanRole ? { subagentRole: scanRole } : {}),
      };
    }
    return resolvedRole ? { subagentRole: resolvedRole } : {};
  }

  async #startLaunchProjection(projection: LaunchProjection): Promise<void> {
    const childSessions = this.#host.childSessions;
    const now = this.#now();
    if (childSessions) {
      await childSessions.ensureSubagentSession({
        agentId: projection.agentId,
        agentType: projection.role,
        background: true,
        childSessionId: projection.childSessionId,
        description: projection.description,
        parentToolCallId: projection.toolCallId,
        prompt: projection.prompt,
        readOnly: true,
        role: projection.role,
        status: "running",
      });
      await childSessions.saveMessage({
        createdAt: now,
        messageId: projection.userMessageId,
        metadata: {
          antigravitySubagent: {
            agentId: projection.agentId,
            nativeChildId: projection.nativeChildId,
            readOnly: true,
            role: projection.role,
          },
        },
        role: "user",
        sessionId: projection.childSessionId,
      });
      await childSessions.upsertPart({
        messageId: projection.userMessageId,
        part: {
          id: createPartId(`antigravity_${sanitizeId(projection.agentId)}_user_text`),
          text: projection.prompt,
          time: { end: now, start: now },
          type: "text",
        },
        sessionId: projection.childSessionId,
      });
      await childSessions.saveMessage({
        createdAt: projection.assistantCreatedAt,
        messageId: projection.assistantMessageId,
        metadata: {
          antigravitySubagent: {
            agentId: projection.agentId,
            readOnly: true,
            role: projection.role,
          },
        },
        parentId: projection.userMessageId,
        role: "assistant",
        sessionId: projection.childSessionId,
      });
      await childSessions.emitEvent(
        projection.childSessionId,
        SessionEventType.TurnStarted,
        {
          executionKind: "agent",
          input: projection.prompt,
          inputVisibility: "visible",
          isFirstMessage: true,
          messageId: projection.userMessageId,
          turnNumber: 1,
        },
        { turnId: projection.childTurnId },
      );
      projection.started = true;
    }
    await this.#host.emitEvent(SessionEventType.SubagentSpawned, {
      agentId: projection.agentId,
      agentType: projection.role,
      background: true,
      childSessionId: projection.childSessionId,
      description: projection.description,
      executionId: `${projection.agentId}:1`,
      parentToolCallId: projection.toolCallId,
      prompt: projection.prompt,
      readOnly: true,
      role: projection.role,
      source: "antigravity-acp",
      status: "running",
      taskId: projection.agentId,
    });
    await this.#host.emitEvent(SessionEventType.BackgroundTaskStarted, {
      cancellable: false,
      childSessionId: projection.childSessionId,
      description: projection.description,
      startedAt: new Date(now),
      status: "running",
      taskId: projection.agentId,
      taskKind: "subagent",
      toolCallId: projection.toolCallId,
      toolName: "Agent",
    });
  }

  async #pollOnce(): Promise<void> {
    const scan = await this.#watcher.poll();
    this.#latestScan = scan;
    this.#bindChildren(scan);
    const boundChildren = new Map<string, AntigravityChildWorkChild>();
    for (const child of scan.children) {
      const projection = this.#launchForChild(child);
      if (!projection) continue;
      boundChildren.set(projection.agentId, child);
      if (!projection.bound) {
        projection.bound = true;
        projection.nativeChildId = child.childId;
        projection.metadata.nativeChildId = child.childId;
        this.#nativeChildToLaunch.set(child.childId, projection);
      }
      if (child.newSteps.length > 0) {
        await projectAntigravityChildTranscriptSteps({
          childId: child.childId,
          host: this.#host,
          modelId: this.#modelId,
          now: this.#now,
          projection,
          steps: child.newSteps,
        });
        if (child.status === "running") {
          await this.#host.emitEvent(SessionEventType.BackgroundTaskUpdated, {
            childSessionId: projection.childSessionId,
            description: projection.description,
            status: "running",
            taskId: projection.agentId,
            taskKind: "subagent",
            toolName: "Agent",
          });
        }
      }
      projection.transcriptTruncated ||= child.transcriptTruncated;
      if (child.status !== "running") {
        projection.childStatus = child.status;
        await this.#finalizeLaunch(projection, child);
      }
    }
    for (const projection of this.#launches.values()) {
      if (projection.finalized || projection.childStatus !== "running") continue;
      if (projection.bound) continue;
      if (this.#now() - projection.launchedAt >= this.#discoveryGraceMs) {
        projection.childStatus = projection.toolStatus === "failed" ? "failed" : "completed";
        await this.#finalizeLaunch(projection, undefined);
      }
    }
  }

  #bindChildren(scan: AntigravityChildWorkScan): void {
    const unboundChildren = scan.children.filter((child) => !this.#launchForChild(child));
    for (const projection of this.#launches.values()) {
      if (projection.bound || projection.finalized) continue;
      const match =
        scan.children.find(
          (child) =>
            !this.#launchForChild(child) &&
            child.parentToolCallId !== undefined &&
            child.parentToolCallId === projection.toolCallId,
        ) ??
        scan.children.find(
          (child) =>
            !this.#launchForChild(child) &&
            child.role.toLowerCase() === projection.role.toLowerCase() &&
            child.parentToolCallId === undefined,
        );
      if (match) {
        projection.bound = true;
        projection.nativeChildId = match.childId;
        projection.metadata.nativeChildId = match.childId;
        projection.childStatus = match.status;
        this.#nativeChildToLaunch.set(match.childId, projection);
      }
    }
    const remainingLaunches = [...this.#launches.values()].filter(
      (projection) => !projection.bound && !projection.finalized,
    );
    if (remainingLaunches.length === 1 && unboundChildren.length === 1) {
      const projection = remainingLaunches[0]!;
      const child = unboundChildren[0]!;
      projection.bound = true;
      projection.nativeChildId = child.childId;
      projection.metadata.nativeChildId = child.childId;
      projection.childStatus = child.status;
      this.#nativeChildToLaunch.set(child.childId, projection);
    }
  }

  #launchForChild(child: AntigravityChildWorkChild): LaunchProjection | undefined {
    const byNative = this.#nativeChildToLaunch.get(child.childId);
    if (byNative) return byNative;
    if (child.parentToolCallId) {
      const byTool = this.#launches.get(child.parentToolCallId);
      if (byTool) return byTool;
    }
    return undefined;
  }

  #projectionFor(projection: LaunchProjection): AntigravitySubagentToolProjection {
    return this.updateToolCallStatusSync(projection, projection.toolStatus);
  }

  #toolInputFor(projection: LaunchProjection): Record<string, unknown> {
    return {
      description: projection.description,
      prompt: projection.prompt,
      run_in_background: true,
      subagent_type: projection.role,
    };
  }

  private updateToolCallStatusSync(
    projection: LaunchProjection,
    status: AntigravitySubagentToolStatus,
  ): AntigravitySubagentToolProjection {
    projection.toolStatus = status;
    const metadata = {
      ...projection.metadata,
      status,
    };
    Object.assign(projection.metadata, metadata);
    return {
      input: this.#toolInputFor(projection),
      metadata,
      toolName: "Agent",
    };
  }

  async #finalizeLaunch(
    projection: LaunchProjection,
    child: AntigravityChildWorkChild | undefined,
  ): Promise<void> {
    if (projection.finalized) return;
    projection.finalized = true;
    const now = this.#now();
    const childSessions = this.#host.childSessions;
    const lastText = projection.textSegments.at(-1) ?? "";
    if (childSessions) {
      const emitChild = (type: SessionEventType, payload: unknown) =>
        childSessions.emitEvent(projection.childSessionId, type, payload, {
          turnId: projection.childTurnId,
        });
      for (const pending of projection.pendingToolCalls.splice(0)) {
        await emitChild(SessionEventType.ToolCallResult, {
          duration: Math.max(0, now - pending.startedAt),
          result: {
            content: "Tool call did not complete before the subagent finished.",
            error: {
              message: "Tool call did not complete before the subagent finished.",
              type: "fault.runtime.toolFailed",
            },
            success: false,
          },
          toolCallId: pending.callId,
        });
        await childSessions.upsertPart({
          messageId: projection.assistantMessageId,
          part: {
            blockIndex: pending.blockIndex,
            callId: pending.callId,
            id: pending.partId,
            metadata: {
              antigravityToolName: pending.originalName,
              modelId: this.#modelId,
              nonReplayable: true,
              providerApiType: "antigravity-acp",
            },
            state: {
              error: "Tool call did not complete before the subagent finished.",
              input: pending.input,
              metadata: {},
              status: "error",
              time: { end: now, start: pending.startedAt },
            },
            tool: pending.toolName,
            type: "tool",
          },
          sessionId: projection.childSessionId,
        });
      }
      const succeeded = projection.childStatus === "completed";
      const cancelled = projection.childStatus === "stopped";
      const finish = succeeded ? "stop" : cancelled ? "cancelled" : "error";
      await childSessions.saveMessage({
        completedAt: now,
        createdAt: projection.assistantCreatedAt,
        ...(succeeded
          ? { finish }
          : {
              error: {
                data: {
                  ...(projection.transcriptTruncated ? { transcriptTruncated: true } : {}),
                  status: projection.childStatus,
                },
                name: cancelled ? "SubagentStopped" : "SubagentFailed",
              },
              finish,
            }),
        messageId: projection.assistantMessageId,
        metadata: {
          antigravitySubagent: {
            agentId: projection.agentId,
            readOnly: true,
            role: projection.role,
            transcriptTruncated: projection.transcriptTruncated,
          },
        },
        parentId: projection.userMessageId,
        role: "assistant",
        sessionId: projection.childSessionId,
      });
      await emitChild(SessionEventType.ModelComplete, {
        content: lastText,
        querySource: "subagent_turn",
        stopReason: succeeded ? "end_turn" : cancelled ? "cancelled" : "error",
        toolCallCount: projection.toolCallCount,
        usage: ZERO_USAGE,
      });
      await emitChild(SessionEventType.TurnComplete, {
        duration: Math.max(0, now - projection.launchedAt),
        historyRoundCount: 1,
        response: lastText,
        resultType: succeeded ? "success" : cancelled ? "cancelled" : "error_during_execution",
        tokenCount: 0,
        toolCallCount: projection.toolCallCount,
      });
    }
    const stoppedStatus =
      projection.childStatus === "completed"
        ? "completed"
        : projection.childStatus === "failed"
          ? "failed"
          : "stopped";
    if (child?.report) {
      await this.#host.emitEvent(SessionEventType.SubagentMessage, {
        agentId: projection.agentId,
        childSessionId: projection.childSessionId,
        message: child.report,
        parentToolCallId: projection.toolCallId,
        summaryText: child.report,
      });
    }
    await this.#host.emitEvent(SessionEventType.SubagentStopped, {
      agentId: projection.agentId,
      agentType: projection.role,
      background: true,
      childSessionId: projection.childSessionId,
      executionId: `${projection.agentId}:1`,
      parentToolCallId: projection.toolCallId,
      readOnly: true,
      role: projection.role,
      source: "antigravity-acp",
      status: stoppedStatus,
      ...(lastText || child?.report
        ? { summaryText: child?.report?.trim() || lastText }
        : {}),
      transcriptTruncated: projection.transcriptTruncated,
    });
    await this.#host.emitEvent(SessionEventType.BackgroundTaskCompleted, {
      childSessionId: projection.childSessionId,
      completedAt: new Date(now),
      description: projection.description,
      startedAt: new Date(projection.launchedAt),
      status:
        projection.childStatus === "completed"
          ? "completed"
          : projection.childStatus === "failed"
            ? "failed"
            : "cancelled",
      taskId: projection.agentId,
      taskKind: "subagent",
      toolName: "Agent",
    });
  }
}
