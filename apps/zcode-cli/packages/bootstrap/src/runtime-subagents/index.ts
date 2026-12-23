import {
  parseAgentProfileFromMarkdown,
  type AgentProfile,
  type AgentProfileParseDiagnostic,
  resolveSubagentRuntimeProfiles,
  type SubagentRuntimeConfig,
} from "@zcode/shared";

/** 独立 CLI 的磁盘 loader 复用共享纯解析器，保留原文件配置来源。 */
import type { RuntimeSubagentConfiguration } from "./contract.js";

export function parseRuntimeSubagentConfig(configuration: RuntimeSubagentConfiguration) {
  const profiles: AgentProfile[] = [];
  const diagnostics: AgentProfileParseDiagnostic[] = [];
  for (const document of configuration.documents) {
    const result = parseAgentProfileFromMarkdown(document);
    if (result.diagnostic) diagnostics.push(result.diagnostic);
    if (!result.profile) continue;
    if (result.profile.name.trim().toLowerCase() === "worker") {
      // 手写 worker.md 撞内置保留名：给出可观测诊断并拒绝进入 profile 列表（resolveSubagentRuntimeProfiles 亦兜底过滤）。
      diagnostics.push({
        code: "agent_reserved_name",
        message: `Agent name "worker" is reserved by a built-in agent; ignoring ${document.path}`,
        ...(document.path ? { path: document.path } : {}),
      });
      continue;
    }
    profiles.push(
      document.namespace
        ? { ...result.profile, name: `${document.namespace}/${result.profile.name}` }
        : result.profile,
    );
  }
  return {
    ...resolveSubagentRuntimeProfiles(profiles, configuration.state),
    diagnostics,
  };
}

/** Host 已完成纯解析；失败回退不能混入旧模板或磁盘覆盖。 */
export function subagentProfilesFromSnapshot(snapshot: SubagentRuntimeConfig) {
  return snapshot.kind === "ready"
    ? // 旧 Host 不发 builtInModelInheritParent（CR-01），在这一处补成空列表，下游不用各自判空。
      { ...snapshot, builtInModelInheritParent: snapshot.builtInModelInheritParent ?? [] }
    : {
        profiles: [],
        builtInModelSelectionOverrides: {},
        builtInModelInheritParent: [],
        pluginAgentModelSelectionOverrides: {},
      };
}
