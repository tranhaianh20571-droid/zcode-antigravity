import type {
  ClaudeMemCaptureObservationInput,
  ClaudeMemCaptureSessionEndInput,
  ClaudeMemCaptureSessionInitInput,
  ClaudeMemCaptureSummarizeInput,
  ClaudeMemContextInjectInput,
  ClaudeMemGetObservationsInput,
  ClaudeMemMemorySaveInput,
  ClaudeMemRulesInput,
  ClaudeMemRuntimeState,
  ClaudeMemSearchInput,
  ClaudeMemTimelineInput,
  ClaudeMemTranscriptSegmentInput,
} from "./contract.js";
import { CLAUDE_MEM_DISABLED_TOOL_MESSAGE } from "./contract.js";
import { CLAUDE_MEM_DEFAULT_WORKER_PORT } from "@zcode/shared";

/**
 * Pure port between the in-process claude-mem runtime logic and its I/O adapter.
 *
 * `@zcode/contracts` only depends on this interface: the real HTTP/fs adapter is
 * constructed once by bootstrap and injected into Core and Antigravity adapters.
 */
export interface ClaudeMemRuntimePort {
  resolveSettings(): Promise<ClaudeMemRuntimeState>;
  resetSession(sessionId?: string): void;
  getContextInject(input?: ClaudeMemContextInjectInput): Promise<string | null>;
  getSmartRules(input: ClaudeMemRulesInput): Promise<string | null>;
  captureSessionInit(input: ClaudeMemCaptureSessionInitInput): void;
  captureObservation(input: ClaudeMemCaptureObservationInput): void;
  captureSummarize(input: ClaudeMemCaptureSummarizeInput): void;
  captureSessionEnd(input: ClaudeMemCaptureSessionEndInput): void;
  flushPendingCaptures(): Promise<void>;
  memorySearch(input?: ClaudeMemSearchInput): Promise<string>;
  memoryTimeline(input?: ClaudeMemTimelineInput): Promise<string>;
  memoryGetObservations(input: ClaudeMemGetObservationsInput): Promise<string>;
  memoryTranscriptSegment(input: ClaudeMemTranscriptSegmentInput): Promise<string>;
  memorySave(input: ClaudeMemMemorySaveInput): Promise<string>;
}

const UNAVAILABLE_STATE: ClaudeMemRuntimeState = {
  enabled: false,
  rulesInjectMode: "file",
  workerPort: CLAUDE_MEM_DEFAULT_WORKER_PORT,
  dataDir: "",
  settingsPath: "",
};

/**
 * No-op fallback port used by Core when bootstrap did not inject an adapter.
 * It performs zero I/O and reports claude-mem as disabled, so runtimes created
 * without a host adapter keep the exact zero-overhead disabled behavior.
 */
export function createUnavailableClaudeMemRuntimePort(): ClaudeMemRuntimePort {
  return {
    async resolveSettings() {
      return UNAVAILABLE_STATE;
    },
    resetSession() {},
    async getContextInject() {
      return null;
    },
    async getSmartRules() {
      return null;
    },
    captureSessionInit() {},
    captureObservation() {},
    captureSummarize() {},
    captureSessionEnd() {},
    async flushPendingCaptures() {},
    async memorySearch() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
    async memoryTimeline() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
    async memoryGetObservations() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
    async memoryTranscriptSegment() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
    async memorySave() {
      return CLAUDE_MEM_DISABLED_TOOL_MESSAGE;
    },
  };
}
