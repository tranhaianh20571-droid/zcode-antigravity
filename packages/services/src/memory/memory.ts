import type {
  ClaudeMemDiagnosticsResult,
  ClaudeMemHealth,
  ClaudeMemInstallInput,
  ClaudeMemObservation,
  ClaudeMemObservationLookupOptions,
  ClaudeMemPluginUpdateCheckResult,
  ClaudeMemProjectSummary,
  ClaudeMemResolvedModel,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
  ClaudeMemSettingsPatch,
  ClaudeMemStatus,
  ClaudeMemStorageMaintenanceResult,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type {
  ClaudeMemCommandRunner,
  ClaudeMemWorkerSpawner,
} from "./claudeMemCommandRuntime.js";
import type {
  ClaudeMemCredentialReader,
  ClaudeMemProviderSettingsReader,
} from "./claudeMemConfig.js";

export interface ClaudeMemUninstallOptions {
  /** 彻底删除 claude-mem 数据目录（含 claude-mem.db 与 -wal/-shm）；缺省保留数据库。 */
  readonly deleteData?: boolean;
}

export interface ClaudeMemHostSettingsWriter {
  get?(): Promise<{ readonly claudeMemEnabled?: boolean; readonly memoryEnabled?: boolean }>;
  update(patch: { claudeMemEnabled?: boolean; memoryEnabled?: boolean }): Promise<void>;
}

export interface ClaudeMemServiceOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly settingsPath?: string;
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly workerPidPath?: string;
  readonly pluginRoot?: string;
  readonly managedPluginRoot?: string;
  readonly managedBunRoot?: string;
  readonly bunBinary?: string;
  readonly bunReleaseBaseUrl?: string;
  readonly resolveProxyEnv?: () => Promise<Record<string, string>>;
  readonly bunVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly defaultWorkerPort?: number;
  readonly runner?: ClaudeMemCommandRunner;
  /** 本地 127.0.0.1 Worker HTTP 直连（缺省 globalThis.fetch）。 */
  readonly fetch?: typeof fetch;
  /** 外网下载/更新代理（缺省回退 fetch）；绝不用于本地 loopback 探测。 */
  readonly networkFetch?: typeof fetch;
  readonly now?: () => number;
  readonly credentialService?: ClaudeMemCredentialReader;
  readonly providerSettingsService?: ClaudeMemProviderSettingsReader;
  readonly resolveObserverModel?: (input: {
    readonly providerId: string;
    readonly modelId: string;
  }) => Promise<ClaudeMemResolvedModel | null> | ClaudeMemResolvedModel | null;
  readonly settingService?: ClaudeMemHostSettingsWriter;
  readonly onIntegrationChanged?: (enabled: boolean) => Promise<void> | void;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly killProcess?: (pid: number, signal?: NodeJS.Signals) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly spawnWorker?: ClaudeMemWorkerSpawner;
  readonly bunInstaller?: () => Promise<void> | void;
  readonly bunUpgrader?: (input: {
    readonly bunPath: string;
    readonly runner: ClaudeMemCommandRunner;
  }) => Promise<void> | void;
  readonly pluginInstaller?: (input: {
    readonly bunPath: string;
    readonly managedPluginDir: string;
    readonly runner: ClaudeMemCommandRunner;
  }) => Promise<void> | void;
  readonly requestTimeoutMs?: number;
  readonly startTimeoutMs?: number;
  readonly installTimeoutMs?: number;
  readonly removePluginOnUninstall?: boolean;
  readonly npmRegistryUrl?: string;
  readonly resolveLatestPluginVersion?: () => Promise<string>;
  readonly updateCheckCacheTtlMs?: number;
  readonly autoUpdateIntervalMs?: number;
  readonly autoUpdateInitialDelayMs?: number;
  readonly setTimer?: (run: () => void, ms: number) => () => void;
}

export interface IClaudeMemService {
  getStatus(): Promise<ClaudeMemStatus>;
  detectEnvironment(): Promise<ClaudeMemStatus>;
  checkHealth(): Promise<ClaudeMemHealth>;
  diagnose(): Promise<ClaudeMemDiagnosticsResult>;
  ensureWorkerRunning(): Promise<boolean>;
  installAndConfigure(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus>;
  install(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus>;
  upgradeBun(): Promise<ClaudeMemStatus>;
  checkPluginUpdate(options?: {
    readonly force?: boolean;
  }): Promise<ClaudeMemPluginUpdateCheckResult>;
  upgradePlugin(): Promise<ClaudeMemStatus>;
  pruneStorage(options?: {
    readonly forceVacuum?: boolean;
  }): Promise<ClaudeMemStorageMaintenanceResult>;
  clearProjectMemories(project: string): Promise<ClaudeMemStorageMaintenanceResult>;
  startWorker(): Promise<ClaudeMemStatus>;
  stopWorker(): Promise<ClaudeMemStatus>;
  restartWorker(): Promise<ClaudeMemStatus>;
  setEnabled(enabled: boolean): Promise<ClaudeMemStatus>;
  disable(): Promise<ClaudeMemStatus>;
  updateSettings(patch: ClaudeMemSettingsPatch): Promise<ClaudeMemStatus>;
  uninstall(options?: ClaudeMemUninstallOptions): Promise<ClaudeMemStatus>;
  listProjects(): Promise<readonly ClaudeMemProjectSummary[]>;
  searchObservations(input?: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult>;
  getObservation(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<ClaudeMemObservation | null>;
  deleteObservation(id: string | number, options?: ClaudeMemObservationLookupOptions): Promise<boolean>;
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
  /** 端到端诊断：配置开关、Worker 健康、读写删无痕闭环与摘要模型连通性。 */
  diagnoseClaudeMem?(): Promise<ClaudeMemDiagnosticsResult>;

  /** 切换统一记忆开关、更新配置与卸载。 */
  setClaudeMemEnabled?(enabled: boolean): Promise<ClaudeMemStatus>;
  updateClaudeMemSettings?(patch: ClaudeMemSettingsPatch): Promise<ClaudeMemStatus>;
  uninstallClaudeMem?(options?: ClaudeMemUninstallOptions): Promise<ClaudeMemStatus>;

  /** 通过本地 Worker API 与只读 SQLite 回退浏览、搜索与删除单条记忆。 */
  listClaudeMemProjects?(): Promise<readonly ClaudeMemProjectSummary[]>;
  searchClaudeMemObservations?(input?: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult>;
  getClaudeMemObservation?(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<ClaudeMemObservation | null>;
  deleteClaudeMemObservation?(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<boolean>;
}

export const IMemoryService = createServiceDescriptor<IMemoryService>(ServiceChannels.Memory);
