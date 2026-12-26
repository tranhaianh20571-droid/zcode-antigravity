import type {
  ClaudeMemHealth,
  ClaudeMemInstallInput,
  ClaudeMemObservation,
  ClaudeMemPluginUpdateCheckResult,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
  ClaudeMemSettingsPatch,
  ClaudeMemStatus,
  ClaudeMemStorageMaintenanceResult,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface ClaudeMemUninstallOptions {
  /** 彻底删除 claude-mem 数据目录（含 claude-mem.db 与 -wal/-shm）；缺省保留数据库。 */
  readonly deleteData?: boolean;
}

export interface IMemoryService {
  /** 读取 Host 级统一 `claude-mem` 后端状态；旧 Host / 测试 double 可不提供。 */
  getClaudeMemStatus?(): Promise<ClaudeMemStatus>;

  /** 一键安装缺失依赖、复用 ZCode 已配置模型生成配置并启动 Worker。 */
  installClaudeMem?(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus>;

  /** 一键升级本机 Bun 运行时（Windows 内存泄漏风险修复），并在升级前后安全停启 Worker。 */
  upgradeClaudeMemBun?(): Promise<ClaudeMemStatus>;

  /** 检查托管 `claude-mem` 新版本并支持安全一键更新。 */
  checkClaudeMemPluginUpdate?(options?: {
    readonly force?: boolean;
  }): Promise<ClaudeMemPluginUpdateCheckResult>;
  upgradeClaudeMemPlugin?(): Promise<ClaudeMemStatus>;

  /** 记忆空间裁剪与自动 VACUUM 缩容，以及按项目清空记忆。 */
  pruneClaudeMemStorage?(options?: {
    readonly forceVacuum?: boolean;
  }): Promise<ClaudeMemStorageMaintenanceResult>;
  clearClaudeMemProject?(project: string): Promise<ClaudeMemStorageMaintenanceResult>;

  /** 启动、停止与重启 `claude-mem` 本地 Worker。 */
  startClaudeMemWorker?(): Promise<ClaudeMemStatus>;
  stopClaudeMemWorker?(): Promise<ClaudeMemStatus>;
  restartClaudeMemWorker?(): Promise<ClaudeMemStatus>;
  checkClaudeMemHealth?(): Promise<ClaudeMemHealth>;

  /** 切换统一记忆开关、更新配置与卸载。 */
  setClaudeMemEnabled?(enabled: boolean): Promise<ClaudeMemStatus>;
  updateClaudeMemSettings?(patch: ClaudeMemSettingsPatch): Promise<ClaudeMemStatus>;
  uninstallClaudeMem?(options?: ClaudeMemUninstallOptions): Promise<ClaudeMemStatus>;

  /** 通过本地 Worker API 与只读 SQLite 回退浏览、搜索与删除单条记忆。 */
  listClaudeMemProjects?(): Promise<readonly ClaudeMemProjectSummary[]>;
  searchClaudeMemObservations?(input?: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult>;
  getClaudeMemObservation?(id: string | number): Promise<ClaudeMemObservation | null>;
  deleteClaudeMemObservation?(id: string | number): Promise<boolean>;
}

export const IMemoryService = createServiceDescriptor<IMemoryService>(ServiceChannels.Memory);
