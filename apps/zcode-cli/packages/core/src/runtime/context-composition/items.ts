// 指令文件的条目（名字与元数据大小）。类别大小按请求里公告的真实文本计，这里只出明细。
import { normalizedInstructionSources } from "../../context/sections/request-user-context.js";
import { estimateTokens } from "../../context/utils.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ContextCompositionNamedSize } from "./classifier.js";

export function collectContextCompositionItems(runtime: AgentRuntimeInternal): {
  skillItems: ContextCompositionNamedSize[];
  instructionItems: ContextCompositionNamedSize[];
} {
  return {
    skillItems: runtime.buildSkillUsageDetails().map((skill) => ({
      name: skill.name,
      chars: skill.chars,
      tokens: skill.tokens,
    })),
    instructionItems: collectInstructionItems(runtime),
  };
}

function collectInstructionItems(runtime: AgentRuntimeInternal): ContextCompositionNamedSize[] {
  const instructions = runtime.contextSourceSnapshot?.userInstructions;
  return instructions
    ? normalizedInstructionSources(instructions)
        .filter((source) => source.content.trim().length > 0)
        .map((source) => sizedItem(source.filePath || source.fileName, source.content))
    : [];
}

function sizedItem(name: string, content: string): ContextCompositionNamedSize {
  return { name, chars: content.length, tokens: estimateTokens(content) };
}
