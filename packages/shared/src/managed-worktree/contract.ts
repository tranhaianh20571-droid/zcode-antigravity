// 受管 worktree 共享契约：目录布局（纯路径）与 Hook Trust identity 解析的输入/端口类型。
export type { ManagedWorktreePathParts } from "./layout.js";
export type {
  ResolveWorkspaceHookTrustIdentityInput,
  WorkspaceHookTrustIdentityFs,
} from "./trust-identity.js";

export interface WorkspacePlansDirInput {
  /** 数据根目录（ZCODE_DATA_BASE_DIR 优先，否则 homedir）；计划根 = <dataBaseDir>/.zcode/plans。 */
  dataBaseDir?: string;
  /** 会话 workspace 身份键（workspaceIdentity?.trim() || workspacePath）。 */
  workspaceKey?: string | null;
  /** 工作区路径；仅用于可读 slug 与 workspaceKey 缺省回退。 */
  workspacePath?: string;
}
