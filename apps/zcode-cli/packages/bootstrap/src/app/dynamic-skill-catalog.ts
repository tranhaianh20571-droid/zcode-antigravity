import { join } from "node:path";
import {
  createCatalogSkillPort,
  createSkillCatalogSource,
  type CatalogSkillPort,
} from "@zcode/adapters/skills/catalog";
import { resolvePath, type ConfigResult } from "@zcode/adapters/config";
import {
  BROWSER_USE_PROFILE_ENV,
  resolveBrowserUseProfile,
  type BrowserUseProfile,
  type BrowserUseProfileResolution,
} from "@zcode/core/browser-client";
import { discoverWorkspaceHookConfigPathsAsync } from "@zcode/shared/workspace-hook-discovery";
import type { Logger, PluginLoadOutcome, SkillRoot } from "@zcode/contracts";
import type { ZCodeAppOptions } from "./types.js";
import { getPluginStorageRoot } from "./paths.js";
import {
  DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS,
  OFFICIAL_BROWSER_USE_PLUGIN_ID,
  OFFICIAL_VISUALIZE_PLUGIN_ID,
} from "./official-plugin-definitions.js";
import { collectDynamicWorkflowDisabledSkillPaths } from "./dynamic-workflow-gate.js";

const BROWSER_USE_SKILL_DIRS: Record<BrowserUseProfile, string> = {
  baseline: "control-browser",
  compact: "control-browser-compact",
};

/**
 * 解析当前进程环境的 Browser Use Profile（唯一实现见 core browser-client 的 resolveBrowserUseProfile）。
 * 未设置或空白为 baseline；非法值回退 baseline 并带出 invalidValue 供调用方告警。
 */
export function resolveBrowserUseProfileForEnv(
  env: NodeJS.ProcessEnv | undefined,
): BrowserUseProfileResolution {
  return resolveBrowserUseProfile((env ?? process.env)[BROWSER_USE_PROFILE_ENV]);
}

/** 非法 Profile 值只在有 logger 的入口层记录一条 warn；文档 Worker 侧只回退不重复打印。 */
export function warnInvalidBrowserUseProfile(
  logger: Logger | undefined,
  resolution: BrowserUseProfileResolution,
): void {
  if (resolution.invalidValue === undefined) return;
  logger?.warn("Invalid browser use profile; falling back to baseline", {
    variable: BROWSER_USE_PROFILE_ENV,
    value: resolution.invalidValue,
  });
}

/**
 * 两个 Browser Use 技能变体使用不同技能名，并复用动态技能目录的按路径禁用机制：
 * 发现按路径去重、加载按名称解析，所以这里只剔除另一 Profile 的 SKILL.md 绝对路径。
 * 只处理 browser-use 官方插件的技能根；文件缺失时只是一个永不命中的路径，无副作用。
 */
export function collectBrowserUseProfileDisabledSkillPaths(
  pluginSkillRoots: readonly SkillRoot[],
  profile: BrowserUseProfile,
): string[] {
  const disabledSkillDir =
    profile === "compact" ? BROWSER_USE_SKILL_DIRS.baseline : BROWSER_USE_SKILL_DIRS.compact;
  return pluginSkillRoots
    .filter((root) => root.pluginId === OFFICIAL_BROWSER_USE_PLUGIN_ID)
    .map((root) => join(root.path, disabledSkillDir, "SKILL.md"));
}

/**
 * 会话的 skill 端口读进程级实时目录（规则见根目录 docs/skills-live-catalog.md）。
 * 配置文件路径与 MCP 配置源同一份：两者监听同一组提交点，同一路径在进程内共用系统句柄。
 */
export async function createAppSkillPort(input: {
  options: ZCodeAppOptions;
  configResult: ConfigResult;
  pluginOutcome: PluginLoadOutcome;
  bundledSkillRoots: readonly SkillRoot[];
  cliStorageRoot: string;
  workingDirectory: string;
  logger: Logger;
}): Promise<CatalogSkillPort> {
  const { options, configResult, workingDirectory } = input;
  const projectPaths = await discoverWorkspaceHookConfigPathsAsync({
    workingDirectory,
    explicitProjectConfigPath: options.projectConfigPath,
    includeMissing: true,
  });
  const userPath = options.skipUserConfig ? undefined : configResult.sources.user.path;
  const homeDirectory =
    options.env?.HOME?.trim() || options.env?.USERPROFILE?.trim() || resolvePath("~/");
  const profileResolution = resolveBrowserUseProfileForEnv(options.env);
  warnInvalidBrowserUseProfile(input.logger, profileResolution);
  const sourceOptions = {
    homeDirectory,
    workingDirectory,
    additionalDirectories: options.additionalDirectories,
    configPaths: [...projectPaths.map((ref) => ref.path), ...(userPath ? [userPath] : [])],
    userConfigPath: userPath,
    pluginStorageRoot: options.pluginStorageRoot ?? getPluginStorageRoot(input.cliStorageRoot),
    pluginRoots: input.pluginOutcome.plugins,
    defaultEnabledPlugins: new Set(DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS),
    bundledRoots: input.bundledSkillRoots,
    // 动态工作流关闭时不提供 dynamic-workflows 技能：
    // 十个工具都不在场，再让模型读到「怎么写工作流脚本」只会诱导它去调不存在的工具。
    fixedDisabledPaths: [
      ...(options.runtimeConfig?.dynamicWorkflowEnabled === false
        ? collectDynamicWorkflowDisabledSkillPaths(input.bundledSkillRoots)
        : []),
      // Browser Use Profile 只暴露当前变体；另一变体的 SKILL.md 按路径剔除。
      ...collectBrowserUseProfileDisabledSkillPaths(
        input.pluginOutcome.skillRoots,
        profileResolution.profile,
      ),
    ],
    // 终端会话没有内联视图宿主；只过滤官方插件身份，与启动时的 visualize 门一致。
    excludedPluginIds: options.includeVisualize ? [] : [OFFICIAL_VISUALIZE_PLUGIN_ID],
    logger: input.logger,
  };
  const source = options.skillCatalogSourceRegistry
    ? await options.skillCatalogSourceRegistry.acquire(sourceOptions)
    : await createSkillCatalogSource(sourceOptions);
  return createCatalogSkillPort(source);
}
