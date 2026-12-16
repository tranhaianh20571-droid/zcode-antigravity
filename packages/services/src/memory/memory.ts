import type {
  ClaudeMemHealth,
  ClaudeMemInstallInput,
  ClaudeMemObservation,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
  ClaudeMemSettingsPatch,
  ClaudeMemStatus,
  Memory,
  MemoryConfig,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

export const PROJECT_MEMORY_PREVIEW_LIMIT_EXCEEDED_ERROR_CODE =
  "PROJECT_MEMORY_PREVIEW_LIMIT_EXCEEDED";
export const PROJECT_MEMORY_FILE_CHANGED_ERROR_CODE =
  "PROJECT_MEMORY_FILE_CHANGED";

export interface ProjectMemoryFileSummary {
  name: string;
  /** 已由 MemoryService 校验并限制在本地 Project Memory 根目录内的实际路径。 */
  path: string;
  kind: "index" | "item";
  size: number;
  updatedAt: number;
}

export interface ProjectMemoryWorkspaceSummary {
  id: string;
  label: string;
  updatedAt: number;
  files: ProjectMemoryFileSummary[];
}

export interface IMemoryService {
  /**
   * 加载指定 agent 的 memory 文件
   * @param workspacePath workspace 路径
   * @param agentId agent ID (如 'claude', 'gemini' 等)
   */
  loadMemory(params: {
    workspacePath: string;
    agentId: string;
  }): Promise<{ memory: Memory | null }>;

  /**
   * 保存 memory 配置
   */
  saveMemory(params: {
    workspacePath: string;
    agentId: string;
    config: MemoryConfig;
  }): Promise<void>;

  /**
   * 清除 memory 内容
   */
  clearMemory(params: {
    workspacePath: string;
    agentId: string;
  }): Promise<void>;

  /**
   * 获取用户级 memory 目录路径，并确保目录存在
   */
  getUserMemoryDirectory(): Promise<{ path: string }>;

  /** 列出当前本地 profile 中可查看的 Project Memory。 */
  listProjectMemories(): Promise<ProjectMemoryWorkspaceSummary[]>;

  /** 原样读取一个 Project Memory Markdown 文件。 */
  readProjectMemoryFile(params: {
    workspaceId: string;
    fileName: string;
  }): Promise<{ content: string; updatedAt: number }>;

  /** 读取 Host 级统一 `claude-mem` 后端状态；旧 Host / 测试 double 可不提供。 */
  getClaudeMemStatus?(): Promise<ClaudeMemStatus>;

  /** 一键安装缺失依赖、复用 ZCode 已配置模型生成配置并启动 Worker。 */
  installClaudeMem?(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus>;

  /** 启动、停止与重启 `claude-mem` 本地 Worker。 */
  startClaudeMemWorker?(): Promise<ClaudeMemStatus>;
  stopClaudeMemWorker?(): Promise<ClaudeMemStatus>;
  restartClaudeMemWorker?(): Promise<ClaudeMemStatus>;
  checkClaudeMemHealth?(): Promise<ClaudeMemHealth>;

  /** 切换统一记忆开关、更新配置与卸载。 */
  setClaudeMemEnabled?(enabled: boolean): Promise<ClaudeMemStatus>;
  updateClaudeMemSettings?(patch: ClaudeMemSettingsPatch): Promise<ClaudeMemStatus>;
  uninstallClaudeMem?(): Promise<ClaudeMemStatus>;

  /** 通过本地 Worker API 与只读 SQLite 回退浏览、搜索与删除单条记忆。 */
  listClaudeMemProjects?(): Promise<readonly ClaudeMemProjectSummary[]>;
  searchClaudeMemObservations?(input?: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult>;
  getClaudeMemObservation?(id: string | number): Promise<ClaudeMemObservation | null>;
  deleteClaudeMemObservation?(id: string | number): Promise<boolean>;
}

export const IMemoryService = createServiceDescriptor<IMemoryService>(
  ServiceChannels.Memory,
);
