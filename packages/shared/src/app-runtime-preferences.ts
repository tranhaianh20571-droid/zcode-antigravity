import { z } from "zod";

export const appToolSearchModeSchema = z.enum(["auto", "local", "off"]);
export type AppToolSearchMode = z.infer<typeof appToolSearchModeSchema>;
/**
 * App 设置缺省的 ToolSearch 模式：设置 schema、Host 偏好响应与设置页初始显示都读这一处。
 * 独立 CLI 不读 App 设置，默认值另行定义；旧 Host 协议响应缺字段时仍按 off 解析。
 */
export const DEFAULT_APP_TOOL_SEARCH_MODE: AppToolSearchMode = "off";

/** 执行权限策略（Settings 统一管理）：build / guarded / yolo 三档（不新增编辑档）。 */
export const defaultPermissionModeSchema = z.enum(["build", "guarded", "yolo"]);
export type DefaultPermissionMode = z.infer<typeof defaultPermissionModeSchema>;
export const DEFAULT_NEW_SESSION_PERMISSION_MODE: DefaultPermissionMode = "build";

/** 会话入口治理模式（Composer 2 档切换）：native（原生模式，默认）/ intent（意图层 + 执行层）。 */
export const defaultGovernanceModeSchema = z.enum(["native", "intent"]);
export type DefaultGovernanceMode = z.infer<typeof defaultGovernanceModeSchema>;
export const DEFAULT_GOVERNANCE_MODE: DefaultGovernanceMode = "native";

export const APP_RUNTIME_PREFERENCES_CHANGED_BROADCAST_CHANNEL = "settings:app-runtime-preferences";
export const ASK_USER_QUESTION_E2E_CLOCK_SCALE_ENV = "ZCODE_E2E_ASK_USER_QUESTION_CLOCK_SCALE";

export const appRuntimePreferencesChangedBroadcastPayloadSchema = z
  .object({
    askUserQuestionAutoResolutionEnabled: z.boolean(),
    modelIoFullRetentionEnabled: z.boolean().default(false),
    pluginAutoRecommendationEnabled: z.boolean().default(false),
    // 执行权限策略与新会话默认入口模式随偏好广播同步至活跃会话与各窗口。
    defaultPermissionMode: defaultPermissionModeSchema.default(DEFAULT_NEW_SESSION_PERMISSION_MODE),
    defaultGovernanceMode: defaultGovernanceModeSchema.default(DEFAULT_GOVERNANCE_MODE),
  })
  .strict();

export type AppRuntimePreferencesChangedBroadcastPayload = z.infer<
  typeof appRuntimePreferencesChangedBroadcastPayloadSchema
>;
