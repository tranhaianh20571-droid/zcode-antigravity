import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

export const ANTIGRAVITY_CHILD_TRANSCRIPT_BYTE_BUDGET = 256 * 1024;
const MAX_CHILD_RECORD_FILES = 512;
const MAX_INBOX_MESSAGE_FILES = 2_048;
const MAX_JSON_BYTES = 1024 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

import {
  asRecord,
  isLaunchToolName,
  isPathInside,
  isSafeSegment,
  normalizeComparablePath,
  parseInboxMessage,
  parseTimestamp,
  parseTranscriptStep,
  safeParseJson,
  stringValue,
  type AntigravityChildTranscriptStep,
  type AntigravityInboxMessage,
} from "./child-work-watcher-parse.js";

export type {
  AntigravityChildTranscriptStep,
  AntigravityChildTranscriptToolCall,
  AntigravityInboxMessage,
} from "./child-work-watcher-parse.js";

export interface AntigravitySwarmMemberState {
  readonly name: string;
  readonly working: boolean;
  readonly parked: boolean;
  readonly killed: boolean;
  readonly stopped: boolean;
}

export interface AntigravityChildWorkChild {
  readonly childId: string;
  readonly role: string;
  readonly status: "running" | "completed" | "failed" | "stopped";
  readonly active: boolean;
  readonly parentToolCallId?: string;
  readonly prompt?: string;
  readonly description?: string;
  readonly report?: string;
  readonly swarm?: AntigravitySwarmMemberState;
  readonly transcriptRejected: boolean;
  readonly transcriptTruncated: boolean;
  readonly transcriptBytesRead: number;
  readonly transcriptTotalBytes: number;
  readonly newSteps: readonly AntigravityChildTranscriptStep[];
}

export interface AntigravityChildWorkScan {
  readonly children: readonly AntigravityChildWorkChild[];
  readonly activeChildIds: readonly string[];
  readonly unreadHighPriorityMessages: readonly AntigravityInboxMessage[];
  readonly parentMessages: readonly AntigravityInboxMessage[];
  readonly rejectedSymlinks: readonly string[];
  readonly transcriptTruncatedChildIds: readonly string[];
  readonly hasPendingWork: boolean;
}

export interface AntigravityChildWorkWatcherOptions {
  readonly profileDir: string;
  readonly rootConversationId: string;
  /** 单子代理 transcript 最大保留字节数；默认 256 KB。 */
  readonly transcriptByteBudget?: number;
}

interface ChildRecord {
  childId: string;
  role: string;
  recordState?: string;
  parentToolCallId?: string;
  prompt?: string;
  description?: string;
  swarm?: AntigravitySwarmMemberState;
  report?: string;
  reportAt?: number;
  instructedAfterReport?: boolean;
}

interface TranscriptTailState {
  offset: number;
  bytesRead: number;
  truncated: boolean;
  partialLine: string;
}

interface WalkResult {
  readonly status: "ok" | "missing" | "rejected";
  readonly path?: string;
  readonly info?: Stats;
}

/**
 * 防符号链接、只读、有界内存的 Antigravity 子代理磁盘追踪器。
 *
 * 每次扫描都逐段 lstat 校验根目录下的所有路径分量，拒绝任何 symlink，并在打开前用
 * realpath 验证解析结果仍位于 profile 根目录内；文件始终以 O_RDONLY | O_NOFOLLOW 打开。
 * 子代理 transcript 采用增量 tail，每个子代理有硬字节预算（默认 256 KB）。
 */
export class AntigravityChildWorkWatcher {
  readonly profileDir: string;
  readonly rootConversationId: string;
  readonly transcriptByteBudget: number;
  readonly #rejectedSymlinks = new Set<string>();
  readonly #transcripts = new Map<string, TranscriptTailState>();
  #rootReal: string | undefined;

  constructor(options: AntigravityChildWorkWatcherOptions) {
    this.profileDir = resolve(options.profileDir);
    this.rootConversationId = options.rootConversationId;
    this.transcriptByteBudget =
      options.transcriptByteBudget && options.transcriptByteBudget > 0
        ? options.transcriptByteBudget
        : ANTIGRAVITY_CHILD_TRANSCRIPT_BYTE_BUDGET;
  }

  get rejectedSymlinkPaths(): readonly string[] {
    return [...this.#rejectedSymlinks];
  }

  async poll(): Promise<AntigravityChildWorkScan> {
    const rootReal = await this.#ensureRoot();
    if (!rootReal) return emptyScan();
    const systemGenerated = [
      "antigravity-acp",
      "brain",
      this.rootConversationId,
      ".system_generated",
    ];
    const base = await this.#walkDirectory(systemGenerated);
    if (!base) return this.#scanWithoutBase();

    const children = new Map<string, ChildRecord>();
    await this.#readSubagentRecords(systemGenerated, children);
    await this.#readSwarmRoster(systemGenerated, children);

    const parentInbox = await this.#readInbox(systemGenerated, children, rootReal);
    this.#applyReports(children, parentInbox.messages);

    for (const child of children.values()) {
      await this.#applyLaunchMessage(child, rootReal);
    }

    const childResults: AntigravityChildWorkChild[] = [];
    for (const child of children.values()) {
      const transcript = await this.#readTranscriptSteps(child.childId, rootReal);
      const status = this.#resolveChildStatus(child);
      childResults.push({
        active: status === "running",
        childId: child.childId,
        description: child.description,
        newSteps: transcript.steps,
        parentToolCallId: child.parentToolCallId,
        prompt: child.prompt,
        report: child.report,
        role: child.role,
        status,
        swarm: child.swarm,
        transcriptBytesRead: transcript.bytesRead,
        transcriptRejected: transcript.rejected,
        transcriptTotalBytes: transcript.totalBytes,
        transcriptTruncated: transcript.truncated,
      });
    }

    const activeChildIds = childResults
      .filter((child) => child.active)
      .map((child) => child.childId);
    const unreadHighPriorityMessages = parentInbox.messages.filter(
      (message) => !message.read && message.priority?.toUpperCase().includes("HIGH") === true,
    );
    return {
      activeChildIds,
      children: childResults,
      hasPendingWork: activeChildIds.length > 0 || unreadHighPriorityMessages.length > 0,
      parentMessages: parentInbox.messages,
      rejectedSymlinks: [...this.#rejectedSymlinks],
      transcriptTruncatedChildIds: childResults
        .filter((child) => child.transcriptTruncated)
        .map((child) => child.childId),
      unreadHighPriorityMessages,
    };
  }

  #scanWithoutBase(): AntigravityChildWorkScan {
    return {
      activeChildIds: [],
      children: [],
      hasPendingWork: false,
      parentMessages: [],
      rejectedSymlinks: [...this.#rejectedSymlinks],
      transcriptTruncatedChildIds: [],
      unreadHighPriorityMessages: [],
    };
  }

  async #ensureRoot(): Promise<string | undefined> {
    if (this.#rootReal) return this.#rootReal;
    const real = await realpath(this.profileDir).catch(() => undefined);
    if (!real) return undefined;
    this.#rootReal = real;
    return real;
  }

  #recordRejection(root: string, segments: readonly string[]): void {
    const relativePath = relative(root, join(root, ...segments)).replaceAll("\\", "/");
    this.#rejectedSymlinks.add(relativePath);
  }

  async #walkDirectory(
    segments: readonly string[],
    root?: string,
  ): Promise<{ path: string; info: Stats } | undefined> {
    const result = await this.#walkPath(segments, "directory", root);
    return result.status === "ok" && result.path && result.info
      ? { info: result.info, path: result.path }
      : undefined;
  }

  async #walkPath(
    segments: readonly string[],
    kind: "file" | "directory",
    root?: string,
  ): Promise<WalkResult> {
    const rootReal = root ?? (await this.#ensureRoot());
    if (!rootReal) return { status: "missing" };
    if (!this.rootConversationId || !isSafeSegment(this.rootConversationId)) {
      return { status: "rejected" };
    }
    let current = rootReal;
    let info: Stats | undefined;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!;
      if (!isSafeSegment(segment)) {
        this.#recordRejection(rootReal, segments.slice(0, index + 1));
        return { status: "rejected" };
      }
      current = join(current, segment);
      info = await lstat(current).catch(() => undefined);
      if (!info) return { status: "missing" };
      if (info.isSymbolicLink()) {
        this.#recordRejection(rootReal, segments.slice(0, index + 1));
        return { status: "rejected" };
      }
      const isLast = index === segments.length - 1;
      const expectFile = kind === "file" && isLast;
      if (expectFile ? !info.isFile() : !info.isDirectory()) {
        return { status: "missing" };
      }
    }
    if (!info) return { status: "missing" };
    const canonical = await realpath(current).catch(() => undefined);
    if (
      !canonical ||
      !isPathInside(rootReal, canonical) ||
      normalizeComparablePath(canonical) !== normalizeComparablePath(current)
    ) {
      this.#recordRejection(rootReal, segments);
      return { status: "rejected" };
    }
    return { info, path: current, status: "ok" };
  }

  async #openSafeFile(
    segments: readonly string[],
    root?: string,
  ): Promise<
    | {
        readonly status: "ok";
        readonly handle: FileHandle;
        readonly path: string;
        readonly size: number;
      }
    | { readonly status: "missing" }
    | { readonly status: "rejected" }
  > {
    const walked = await this.#walkPath(segments, "file", root);
    if (walked.status === "rejected") return { status: "rejected" };
    if (walked.status !== "ok" || !walked.path) return { status: "missing" };
    const handle = await open(walked.path, fsConstants.O_RDONLY | O_NOFOLLOW).catch(
      () => undefined,
    );
    if (!handle) return { status: "missing" };
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        await handle.close();
        return { status: "rejected" };
      }
      return { handle, path: walked.path, size: stat.size, status: "ok" };
    } catch {
      await handle.close().catch(() => undefined);
      return { status: "missing" };
    }
  }

  async #readJsonFile(
    segments: readonly string[],
    root?: string,
    maxBytes = MAX_JSON_BYTES,
  ): Promise<{ raw: unknown; missing?: boolean; rejected?: boolean } | undefined> {
    const opened = await this.#openSafeFile(segments, root);
    if (opened.status === "missing") return undefined;
    if (opened.status === "rejected") return { raw: undefined, rejected: true };
    try {
      if (opened.size > maxBytes) return undefined;
      const buffer = Buffer.alloc(opened.size);
      if (opened.size > 0) await opened.handle.read(buffer, 0, opened.size, 0);
      return { raw: JSON.parse(buffer.toString("utf8")) as unknown };
    } catch {
      return undefined;
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  }

  async #listDirectorySafe(
    segments: readonly string[],
    root?: string,
  ): Promise<
    | {
        entries: readonly { name: string; path: string; isFile: boolean; isDirectory: boolean }[];
        rejected?: boolean;
      }
    | undefined
  > {
    const walked = await this.#walkDirectory(segments, root);
    if (!walked) return undefined;
    const names = await readdir(walked.path).catch(() => undefined);
    if (!names) return undefined;
    const entries: Array<{ name: string; path: string; isFile: boolean; isDirectory: boolean }> =
      [];
    for (const name of names) {
      if (!isSafeSegment(name)) continue;
      const entryPath = join(walked.path, name);
      const info = await lstat(entryPath).catch(() => undefined);
      if (!info) continue;
      if (info.isSymbolicLink()) {
        this.#recordRejection(root ?? this.#rootReal ?? this.profileDir, [...segments, name]);
        continue;
      }
      entries.push({
        isDirectory: info.isDirectory(),
        isFile: info.isFile(),
        name,
        path: entryPath,
      });
    }
    return { entries };
  }

  async #readSubagentRecords(
    systemGenerated: readonly string[],
    children: Map<string, ChildRecord>,
  ): Promise<void> {
    const listed = await this.#listDirectorySafe([...systemGenerated, "subagents"]);
    if (!listed) return;
    const files = listed.entries
      .filter((entry) => entry.isFile && entry.name.endsWith(".json"))
      .slice(0, MAX_CHILD_RECORD_FILES);
    for (const file of files) {
      const parsed = await this.#readJsonFile([...systemGenerated, "subagents", file.name]);
      const record = asRecord(parsed?.raw);
      if (!record) continue;
      const childId =
        stringValue(record.conversationId) ??
        stringValue(record.conversation_id) ??
        file.name.slice(0, -5);
      if (!isSafeSegment(childId)) continue;
      const existing = children.get(childId) ?? { childId, role: "subagent" };
      const descriptor = asRecord(record.subagentDescriptor);
      existing.role =
        stringValue(descriptor?.role) ??
        stringValue(record.role) ??
        stringValue(record.agentType) ??
        existing.role;
      existing.recordState =
        stringValue(record.state) ?? stringValue(record.status) ?? existing.recordState;
      existing.parentToolCallId =
        stringValue(record.parentToolCallId) ??
        stringValue(record.parentToolUseId) ??
        stringValue(record.toolCallId) ??
        stringValue(record.launchToolCallId) ??
        existing.parentToolCallId;
      existing.prompt = stringValue(record.prompt) ?? existing.prompt;
      existing.description = stringValue(record.description) ?? existing.description;
      children.set(childId, existing);
    }
  }

  async #readSwarmRoster(
    systemGenerated: readonly string[],
    children: Map<string, ChildRecord>,
  ): Promise<void> {
    const parsed = await this.#readJsonFile([...systemGenerated, "swarm", "members.json"]);
    const members = asRecord(asRecord(parsed?.raw)?.members);
    if (!members) return;
    for (const [name, rawMember] of Object.entries(members)) {
      const member = asRecord(rawMember);
      if (!member) continue;
      const childId = stringValue(member.conversation_id) ?? stringValue(member.conversationId);
      if (!childId || childId === this.rootConversationId || !isSafeSegment(childId)) continue;
      const role = stringValue(member.role) ?? name;
      if (role === "coordinator") continue;
      const killed =
        member.killed === true ||
        stringValue(member.desired_state)?.toUpperCase() === "KILLED" ||
        stringValue(member.phase)?.toUpperCase() === "KILLED";
      const stopped =
        stringValue(member.desired_state)?.toUpperCase() === "STOPPED" ||
        stringValue(member.phase)?.toUpperCase() === "STOPPED";
      const wakeMode = stringValue(member.wake_mode)?.toLowerCase();
      const parked = wakeMode === "mentions" || wakeMode === "anything";
      const desired = stringValue(member.desired_state)?.toUpperCase();
      const phase = stringValue(member.phase)?.toUpperCase();
      const working =
        !killed &&
        !stopped &&
        !parked &&
        (wakeMode === "working" || wakeMode === undefined) &&
        (desired === undefined || desired === "RUNNING") &&
        (phase === undefined || phase === "RUNNING");
      const existing = children.get(childId) ?? { childId, role };
      existing.role = existing.role === "subagent" ? role : existing.role;
      existing.parentToolCallId =
        stringValue(member.parentToolCallId) ??
        stringValue(member.toolCallId) ??
        existing.parentToolCallId;
      existing.swarm = { killed, name, parked, stopped, working };
      children.set(childId, existing);
    }
  }

  async #readInbox(
    systemGenerated: readonly string[],
    children: Map<string, ChildRecord>,
    rootReal: string,
  ): Promise<{ messages: readonly AntigravityInboxMessage[] }> {
    const listed = await this.#listDirectorySafe([...systemGenerated, "messages"], rootReal);
    if (!listed) return { messages: [] };
    let readReceipts: Record<string, boolean> = {};
    if (listed.entries.some((entry) => entry.name === "read.json")) {
      const receipts = await this.#readJsonFile(
        [...systemGenerated, "messages", "read.json"],
        rootReal,
      );
      const record = asRecord(receipts?.raw);
      if (record) {
        readReceipts = Object.fromEntries(
          Object.entries(record).filter(
            (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
          ),
        );
      }
    }
    const files = listed.entries
      .filter((entry) => entry.isFile && entry.name.endsWith(".json") && entry.name !== "read.json")
      .slice(0, MAX_INBOX_MESSAGE_FILES);
    const messages: AntigravityInboxMessage[] = [];
    for (const file of files) {
      const parsed = await this.#readJsonFile(
        [...systemGenerated, "messages", file.name],
        rootReal,
      );
      const message = parseInboxMessage(parsed?.raw, file.name, readReceipts);
      if (!message) continue;
      messages.push(message);
      const senderChildId =
        message.sender &&
        message.sender !== this.rootConversationId &&
        message.sender !== "system" &&
        isSafeSegment(message.sender)
          ? message.sender
          : undefined;
      if (senderChildId && !children.has(senderChildId)) {
        // Parent inbox may report a child before/without subagents/*.json.
        children.set(senderChildId, { childId: senderChildId, role: "subagent" });
      }
      const launchCall = message.sourceMetadata?.tool?.toolCall;
      if (launchCall?.id && isLaunchToolName(launchCall.name)) {
        const launchChildId =
          senderChildId ??
          (message.sourceMetadata?.conversationId &&
          message.sourceMetadata.conversationId !== this.rootConversationId &&
          isSafeSegment(message.sourceMetadata.conversationId)
            ? message.sourceMetadata.conversationId
            : undefined);
        if (launchChildId) {
          const child = children.get(launchChildId) ?? { childId: launchChildId, role: "subagent" };
          child.parentToolCallId ??= launchCall.id;
          if (launchCall.argumentsJson) {
            const args = asRecord(safeParseJson(launchCall.argumentsJson));
            const nested =
              (Array.isArray(args?.Subagents) ? args.Subagents : undefined) ??
              (Array.isArray(args?.subagents) ? args.subagents : undefined) ??
              [];
            const firstEntry = asRecord(nested[0]);
            const role =
              stringValue(args?.role) ??
              stringValue(args?.name) ??
              stringValue(firstEntry?.Role) ??
              stringValue(firstEntry?.role);
            if (role && child.role === "subagent") child.role = role;
          }
          children.set(launchChildId, child);
        }
      }
    }
    return { messages };
  }

  #applyReports(
    children: Map<string, ChildRecord>,
    messages: readonly AntigravityInboxMessage[],
  ): void {
    for (const child of children.values()) {
      const report = messages.find((message) => {
        if (message.sender === child.childId) return true;
        return (
          message.sender === "system" && message.sourceMetadata?.conversationId === child.childId
        );
      });
      if (report) {
        child.report = report.content ?? child.report;
        child.reportAt = parseTimestamp(report.timestamp);
      }
    }
  }

  async #applyLaunchMessage(child: ChildRecord, rootReal: string): Promise<void> {
    if (child.parentToolCallId) return;
    const base = ["antigravity-acp", "brain", child.childId, ".system_generated", "messages"];
    const listed = await this.#listDirectorySafe(base, rootReal);
    if (!listed) return;
    const files = listed.entries
      .filter((entry) => entry.isFile && entry.name.endsWith(".json") && entry.name !== "read.json")
      .slice(0, 256);
    for (const file of files) {
      const parsed = await this.#readJsonFile([...base, file.name], rootReal);
      const message = parseInboxMessage(parsed?.raw, file.name, {});
      if (!message) continue;
      const call = message.sourceMetadata?.tool?.toolCall;
      if (message.sender === this.rootConversationId && call?.id && isLaunchToolName(call.name)) {
        child.parentToolCallId ??= call.id;
        if (!child.prompt && message.content) child.prompt = message.content;
        if (call.argumentsJson) {
          const args = safeParseJson(call.argumentsJson);
          const parsedArgs = asRecord(args);
          const role = stringValue(parsedArgs?.name) ?? stringValue(parsedArgs?.role);
          if (role && child.role === "subagent") child.role = role;
        }
      }
      if (message.sender === this.rootConversationId) {
        const at = parseTimestamp(message.timestamp);
        if (at !== undefined && child.reportAt !== undefined && at > child.reportAt) {
          child.instructedAfterReport = true;
        }
      }
    }
  }

  #resolveChildStatus(child: ChildRecord): AntigravityChildWorkChild["status"] {
    const state = child.recordState?.toUpperCase() ?? "";
    if (state.includes("KILLED") || state.includes("STOPPED") || state.includes("CANCEL")) {
      return "stopped";
    }
    if (state.includes("FAILED") || state.includes("ERROR")) return "failed";
    if (
      state.includes("COMPLETED") ||
      state.includes("COMPLETE") ||
      state.includes("DONE") ||
      state.includes("IDLE") ||
      state.includes("SUCCESS")
    ) {
      return "completed";
    }
    if (child.swarm) {
      if (child.swarm.killed || child.swarm.stopped) return "stopped";
      if (child.report && !child.instructedAfterReport) return "completed";
      if (child.swarm.working) return "running";
      return "completed";
    }
    if (child.report && !child.instructedAfterReport) return "completed";
    if (
      state.includes("ALIVE") ||
      state.includes("RUNNING") ||
      state.includes("PENDING") ||
      state.includes("IN_PROGRESS")
    ) {
      return "running";
    }
    return child.report ? "completed" : "running";
  }

  async #readTranscriptSteps(
    childId: string,
    rootReal: string,
  ): Promise<{
    steps: AntigravityChildTranscriptStep[];
    truncated: boolean;
    bytesRead: number;
    totalBytes: number;
    rejected: boolean;
  }> {
    let state = this.#transcripts.get(childId);
    if (!state) {
      state = { bytesRead: 0, offset: 0, partialLine: "", truncated: false };
      this.#transcripts.set(childId, state);
    }
    const candidatePaths: Array<readonly string[]> = [
      ["antigravity-acp", "brain", childId, ".system_generated", "logs", "transcript.jsonl"],
      [
        "antigravity-acp",
        "brain",
        this.rootConversationId,
        ".system_generated",
        "brain",
        childId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ],
    ];
    let walked: WalkResult | undefined;
    let anyRejected = false;
    for (const segments of candidatePaths) {
      const result = await this.#walkPath(segments, "file", rootReal);
      if (result.status === "ok") {
        walked = result;
        break;
      }
      if (result.status === "rejected") anyRejected = true;
    }
    if (!walked) {
      return {
        bytesRead: state.bytesRead,
        rejected: anyRejected,
        steps: [],
        totalBytes: 0,
        truncated: state.truncated,
      };
    }
    const handle = await open(walked.path!, fsConstants.O_RDONLY | O_NOFOLLOW).catch(
      () => undefined,
    );
    if (!handle) {
      return {
        bytesRead: state.bytesRead,
        rejected: false,
        steps: [],
        totalBytes: 0,
        truncated: state.truncated,
      };
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return {
          bytesRead: state.bytesRead,
          rejected: true,
          steps: [],
          totalBytes: 0,
          truncated: state.truncated,
        };
      }
      const totalBytes = stat.size;
      if (state.truncated || stat.size <= state.offset) {
        return {
          bytesRead: state.bytesRead,
          rejected: false,
          steps: [],
          totalBytes,
          truncated: state.truncated,
        };
      }
      const remainingBudget = this.transcriptByteBudget - state.bytesRead;
      if (remainingBudget <= 0) {
        state.truncated = true;
        return {
          bytesRead: state.bytesRead,
          rejected: false,
          steps: [],
          totalBytes,
          truncated: true,
        };
      }
      const toRead = Math.min(stat.size - state.offset, remainingBudget);
      const buffer = Buffer.alloc(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, state.offset);
      if (bytesRead <= 0) {
        return {
          bytesRead: state.bytesRead,
          rejected: false,
          steps: [],
          totalBytes,
          truncated: state.truncated,
        };
      }
      state.offset += bytesRead;
      state.bytesRead += bytesRead;
      const textChunk = buffer.subarray(0, bytesRead).toString("utf8");
      const combined = state.partialLine + textChunk;
      const lines = combined.split("\n");
      state.partialLine = lines.pop() ?? "";
      const steps: AntigravityChildTranscriptStep[] = [];
      for (const line of lines) {
        const trimmed = line.replace(/\r$/u, "").trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed) as unknown;
        } catch {
          continue;
        }
        const step = parseTranscriptStep(parsed);
        if (step) steps.push(step);
      }
      if (state.bytesRead >= this.transcriptByteBudget && state.offset < totalBytes) {
        state.truncated = true;
      }
      if (state.offset < totalBytes && toRead === 0) {
        state.truncated = true;
      }
      return {
        bytesRead: state.bytesRead,
        rejected: false,
        steps,
        totalBytes,
        truncated: state.truncated,
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}

function emptyScan(): AntigravityChildWorkScan {
  return {
    activeChildIds: [],
    children: [],
    hasPendingWork: false,
    parentMessages: [],
    rejectedSymlinks: [],
    transcriptTruncatedChildIds: [],
    unreadHighPriorityMessages: [],
  };
}
