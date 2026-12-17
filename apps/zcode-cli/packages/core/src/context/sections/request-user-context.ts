// ============================================================
// Request User Context Section Builder
// ============================================================

import { join } from "node:path";

import { formatProjectMemoryIndexContent } from "../../memory/index-content.js";
import type {
  ContextSection,
  InstructionFile,
  ResolvedUserInstructionSource,
  ResolvedUserInstructions,
} from "../types.js";
import { estimateTokens } from "../utils.js";
import {
  createInstructionFile,
  INSTRUCTION_TYPE_AUTO_MEMORY,
  INSTRUCTION_TYPE_PROJECT,
  INSTRUCTION_TYPE_USER,
  renderInstructionAnnouncement,
} from "./instruction-files.js";

export function buildRequestUserContextSection(input: {
  userInstructions?: ResolvedUserInstructions;
  memoryIndexContent?: string;
  memoryRoot?: string;
  claudeMemTimeline?: string;
}): ContextSection | null {
  const instructionFiles = buildInstructionFiles(input);
  if (instructionFiles.length === 0) {
    return null;
  }
  const content = renderInstructionAnnouncement(instructionFiles);

  return {
    name: "Request User Context",
    source: "request_user_context",
    injectionTarget: "meta_user",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
    instructionFiles,
  };
}

/** 指令文件在前、Memory 索引在后；正文为空的文件不出现。 */
function buildInstructionFiles(input: {
  userInstructions?: ResolvedUserInstructions;
  memoryIndexContent?: string;
  memoryRoot?: string;
  claudeMemTimeline?: string;
}): InstructionFile[] {
  const files = input.userInstructions
    ? normalizedInstructionSources(input.userInstructions).flatMap((source) => {
        const file = buildInstructionSourceFile(source);
        return file ? [file] : [];
      })
    : [];
  const memoryIndexFile = buildProjectMemoryIndexFile(input.memoryRoot, input.memoryIndexContent);
  if (memoryIndexFile) files.push(memoryIndexFile);
  const claudeMemFile = buildClaudeMemTimelineFile(input.claudeMemTimeline);
  if (claudeMemFile) files.push(claudeMemFile);
  return files;
}

export const CLAUDE_MEM_TIMELINE_INSTRUCTION_PATH = "claude-mem://context/inject";
export const CLAUDE_MEM_TIMELINE_INSTRUCTION_TYPE =
  "claude-mem project timeline, historical project memory";

function buildClaudeMemTimelineFile(timeline: string | undefined): InstructionFile | null {
  const body = timeline?.trim();
  if (!body) return null;
  return createInstructionFile(
    CLAUDE_MEM_TIMELINE_INSTRUCTION_PATH,
    CLAUDE_MEM_TIMELINE_INSTRUCTION_TYPE,
    body,
  );
}

function buildProjectMemoryIndexFile(
  memoryRoot: string | undefined,
  indexContent: string | undefined,
): InstructionFile | null {
  if (!memoryRoot || indexContent === undefined) return null;
  const formatted = formatProjectMemoryIndexContent(indexContent);
  if (!formatted) return null;

  return createInstructionFile(
    join(memoryRoot, "MEMORY.md"),
    INSTRUCTION_TYPE_AUTO_MEMORY,
    formatted,
  );
}

export function normalizedInstructionSources(
  instructions: ResolvedUserInstructions,
): ResolvedUserInstructionSource[] {
  if (instructions.sources && instructions.sources.length > 0) {
    return instructions.sources;
  }

  return [
    {
      scope: "workspace",
      filePath: instructions.filePath,
      fileName: instructions.fileName,
      content: instructions.content,
      bytesRead: instructions.bytesRead,
      sizeBytes: instructions.sizeBytes,
      truncated: instructions.truncated,
    },
  ];
}

function buildInstructionSourceFile(source: ResolvedUserInstructionSource): InstructionFile | null {
  const body = source.truncated
    ? `${source.content}\n\n[File truncated: ${source.fileName}]`
    : source.content;
  const trimmedBody = body.trim();
  if (!trimmedBody) {
    return null;
  }

  return createInstructionFile(
    source.filePath,
    source.scope === "user" ? INSTRUCTION_TYPE_USER : INSTRUCTION_TYPE_PROJECT,
    trimmedBody,
  );
}
