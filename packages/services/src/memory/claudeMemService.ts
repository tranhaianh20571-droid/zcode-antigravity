import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLAUDE_MEM_DATABASE_FILENAME,
  CLAUDE_MEM_DEFAULT_WORKER_PORT,
  CLAUDE_MEM_SETTINGS_FILENAME,
  CLAUDE_MEM_WORKER_PID_FILENAME,
  CLAUDE_MEM_WORKER_PORT_FILENAME,
  CLAUDE_MEM_ZCODE_DATA_SUBDIR,
  type ClaudeMemDiagnosticsResult,
  type ClaudeMemHealth,
  type ClaudeMemInstallInput,
  type ClaudeMemObservation,
  type ClaudeMemObservationLookupOptions,
  type ClaudeMemPluginUpdateCheckResult,
  type ClaudeMemProjectSummary,
  type ClaudeMemResolvedModel,
  type ClaudeMemSearchInput,
  type ClaudeMemSearchResult,
  type ClaudeMemSettingsPatch,
  type ClaudeMemStatus,
  type ClaudeMemStorageMaintenanceResult,
} from "@zcode/shared";
import { atomicWritePrivateTextFile, resolveHomeDir, resolveZcodeHome } from "@zcode/shared/node";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { createClaudeMemSqliteReader, measureClaudeMemDatabaseSize } from "./claudeMemSqlite.js";
import {
  ClaudeMemPluginUpdateController,
  ClaudeMemWorkerClient,
  ensureClaudeMemBunInstalled,
  installManagedClaudeMemPlugin,
} from "./claudeMemWorkerClient.js";
import {
  buildClaudeMemSettings,
  buildClaudeMemWorkerEnv,
  cleanupClaudeMemManagedConfig,
  composeClaudeMemStatus,
  extractClaudeMemRawSettingsSummary,
  hasLegacyChromaKeys,
  isHostManagedOnlyClaudeMemPatch,
  readClaudeMemSettingsRaw,
  resolveClaudeMemObserverModel,
  resolveClaudeMemWorkerStartMode,
  type ClaudeMemCredentialReader,
  type ClaudeMemProviderSettingsReader,
} from "./claudeMemConfig.js";

export type {
  ClaudeMemCredentialReader,
  ClaudeMemProviderSettingsReader,
} from "./claudeMemConfig.js";
import {
  ClaudeMemServiceError,
  asNonEmptyString,
  asRecord,
  createDefaultClaudeMemCommandRunner,
  createDefaultClaudeMemWorkerSpawner,
  detectBunBinary,
  detectBunVersionWithRunner,
  detectClaudeMemPlugin,
  executeBunUpgradeFlow,
  extractErrorMessage,
  isProcessAlive,
  readInstalledClaudeMemVersion,
  resolveWorkerScriptPath,
  sleepMs,
  waitForProcessExit,
  type ClaudeMemCommandRunner,
  type ClaudeMemWorkerProcess,
} from "./claudeMemCommandRuntime.js";
import type {
  ClaudeMemHostSettingsWriter,
  ClaudeMemServiceOptions,
  ClaudeMemUninstallOptions,
  IClaudeMemService,
} from "./memory.js";
import {
  resolveClaudeMemCommandEnv,
  runClaudeMemDiagnostics,
  startManagedClaudeMemWorkerRun,
} from "./claudeMemWorkerData.js";

export type {
  ClaudeMemCommandResult,
  ClaudeMemCommandRunner,
  ClaudeMemWorkerProcess,
  ClaudeMemWorkerSpawner,
  ClaudeMemWorkerSpawnInput,
} from "./claudeMemCommandRuntime.js";
export type {
  ClaudeMemHostSettingsWriter,
  ClaudeMemServiceOptions,
  ClaudeMemUninstallOptions,
  IClaudeMemService,
} from "./memory.js";

const log = createServiceLogger("claude-mem");

const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 1_500;
// Windows 首次冷启动 Bun worker-service.cjs 约需 8–10 秒，5 秒过短会误报「未响应」假失败。
const DEFAULT_START_TIMEOUT_MS = 15_000;
const START_POLL_INTERVAL_MS = 50;

export { ClaudeMemServiceError } from "./claudeMemCommandRuntime.js";

export class ClaudeMemService implements IClaudeMemService {
  readonly homeDir: string;
  readonly settingsPath: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly workerPidPath: string;
  readonly workerPortPath: string;
  readonly managedPluginDir: string;
  readonly managedBunDir: string;
  readonly #options: ClaudeMemServiceOptions;
  readonly #env: NodeJS.ProcessEnv;
  readonly #runner: ClaudeMemCommandRunner;
  readonly #fetch: typeof fetch | undefined;
  readonly #networkFetch: typeof fetch | undefined;
  readonly #defaultWorkerPort: number;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  readonly #workerClient: ClaudeMemWorkerClient;
  readonly #updateController: ClaudeMemPluginUpdateController;
  #workerHandle: ClaudeMemWorkerProcess | undefined;
  #bunUpgradeFlight: Promise<ClaudeMemStatus> | undefined;
  #ensureWorkerFlight: Promise<boolean> | undefined;

  constructor(options: ClaudeMemServiceOptions = {}) {
    this.#options = options;
    this.#env = { ...process.env, ...options.env };
    this.homeDir = resolveHomeDir(this.#env, options.homeDir);
    const zcodeHome = resolveZcodeHome(this.homeDir, { env: this.#env });
    this.dataDir =
      options.dataDir ??
      (options.settingsPath
        ? dirname(options.settingsPath)
        : join(zcodeHome, CLAUDE_MEM_ZCODE_DATA_SUBDIR));
    this.settingsPath = options.settingsPath ?? join(this.dataDir, CLAUDE_MEM_SETTINGS_FILENAME);
    this.dbPath = options.dbPath ?? join(this.dataDir, CLAUDE_MEM_DATABASE_FILENAME);
    this.workerPidPath =
      options.workerPidPath ?? join(this.dataDir, CLAUDE_MEM_WORKER_PID_FILENAME);
    this.workerPortPath = join(this.dataDir, CLAUDE_MEM_WORKER_PORT_FILENAME);
    this.managedPluginDir = options.managedPluginRoot ?? join(zcodeHome, "v2", "claude-mem");
    this.managedBunDir = options.managedBunRoot ?? join(zcodeHome, "v2", "bun");
    this.#runner = options.runner ?? createDefaultClaudeMemCommandRunner();
    this.#fetch = options.fetch ?? globalThis.fetch;
    // 根因：resolveHostProxyForUrl 不会默认放行 127.0.0.1，代理 fetch 只可用于外网下载/更新；
    // 本地 Worker 探测继续走直连 fetch，避免健康检查被系统代理拐走后永远报 worker_unreachable。
    this.#networkFetch = options.networkFetch ?? this.#fetch;
    this.#defaultWorkerPort = options.defaultWorkerPort ?? CLAUDE_MEM_DEFAULT_WORKER_PORT;
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => Date.now());
    const sqlite = createClaudeMemSqliteReader(this.dbPath);
    this.#workerClient = new ClaudeMemWorkerClient({
      workerPidPath: this.workerPidPath,
      workerPortPath: this.workerPortPath,
      defaultWorkerPort: this.#defaultWorkerPort,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
      fetchImpl: this.#fetch,
      readSettingsRaw: () => this.#readSettingsRaw(),
      sqlite,
    });
    this.#updateController = new ClaudeMemPluginUpdateController({
      managedPluginDir: this.managedPluginDir,
      dataDir: this.dataDir,
      dbPath: this.dbPath,
      resolveCommandEnv: () => this.#resolveCommandEnv(),
      fetchImpl: this.#networkFetch,
      runner: this.#runner,
      now: this.#now,
      timeoutMs: options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
      npmRegistryUrl: options.npmRegistryUrl,
      resolveLatestPluginVersion: options.resolveLatestPluginVersion,
      updateCheckCacheTtlMs: options.updateCheckCacheTtlMs,
      autoUpdateIntervalMs: options.autoUpdateIntervalMs,
      autoUpdateInitialDelayMs: options.autoUpdateInitialDelayMs,
      setTimer: options.setTimer,
      pluginInstaller: options.pluginInstaller,
      isProcessAlive: options.isProcessAlive ?? isProcessAlive,
      sleep: options.sleep ?? sleepMs,
      detectPlugin: () => this.#detectPlugin(),
      readSettingsRaw: () => this.#readSettingsRaw(),
      resolveWorkerState: async (rawSettings) => {
        const endpoint = await this.#workerClient.resolveEndpoint(rawSettings, false);
        const health = await this.#workerClient.probeHealth(endpoint);
        return {
          pid: endpoint.pid,
          healthy: health.healthy,
          ...(health.version ? { version: health.version } : {}),
        };
      },
      ensureBunPath: async () => {
        await this.#ensureBunInstalled();
        const bun = await this.#detectBun();
        if (!bun.installed || !bun.path) {
          throw new ClaudeMemServiceError("CLAUDE_MEM_BUN_MISSING", "bun is not installed.");
        }
        return bun.path;
      },
      stopWorker: async () => {
        await this.stopWorker();
      },
      startWorker: async () => {
        await this.startWorker();
      },
      cleanLegacySettingsIfNeeded: async (rawSettings) => {
        if (!hasLegacyChromaKeys(rawSettings) || !rawSettings) return;
        try {
          const cleaned = buildClaudeMemSettings({
            defaultWorkerPort: this.#defaultWorkerPort,
            dataDir: this.dataDir,
            existing: rawSettings,
            resolved: undefined,
            settingsInput: { enabled: rawSettings.enabled !== false },
          });
          await this.#writeSettings(cleaned);
        } catch (error) {
          log.warn(undefined, "failed to strip legacy chroma keys after plugin upgrade", {
            errorMessage: extractErrorMessage(error),
          });
        }
      },
      getStatus: () => this.getStatus(),
      onWarn: (message, meta) => log.warn(undefined, message, meta),
      onInfo: (message, meta) => log.info(undefined, message, meta),
    });
  }

  async detectEnvironment(): Promise<ClaudeMemStatus> {
    return await this.getStatus();
  }

  async install(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus> {
    return await this.installAndConfigure(input);
  }

  async upgradeBun(): Promise<ClaudeMemStatus> {
    if (this.#bunUpgradeFlight) return await this.#bunUpgradeFlight;
    const flight = this.#performBunUpgrade().finally(() => {
      if (this.#bunUpgradeFlight === flight) this.#bunUpgradeFlight = undefined;
    });
    this.#bunUpgradeFlight = flight;
    return await flight;
  }

  async #performBunUpgrade(): Promise<ClaudeMemStatus> {
    const detected = await this.#detectBun();
    const useManagedDownload =
      Boolean(this.#options.bunReleaseBaseUrl) || !this.#options.bunBinary?.trim();
    if (!useManagedDownload && (!detected.installed || !detected.path)) {
      await this.#ensureBunInstalled();
      return await this.getStatus();
    }
    const previousVersion = detected.path ? await this.#detectBunVersion(detected.path) : undefined;
    const rawSettings = await this.#readSettingsRaw();
    const endpoint = await this.#workerClient.resolveEndpoint(rawSettings, false);
    const health = await this.#workerClient.probeHealth(endpoint);
    const isAlive = this.#options.isProcessAlive ?? isProcessAlive;
    const workerWasRunning = health.healthy || (endpoint.pid !== null && isAlive(endpoint.pid));
    const upgraded = await executeBunUpgradeFlow({
      bunPath: detected.path,
      managedBunDir: this.managedBunDir,
      useManagedDownload,
      bunReleaseBaseUrl: this.#options.bunReleaseBaseUrl,
      fetchImpl: this.#networkFetch,
      platform: this.#platform,
      env: await this.#resolveCommandEnv(),
      timeoutMs: this.#options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
      workerWasRunning,
      workerPid: endpoint.pid,
      shouldRestoreWorker: Boolean(
        rawSettings && rawSettings.enabled !== false && workerWasRunning,
      ),
      runner: this.#runner,
      bunUpgrader: this.#options.bunUpgrader,
      isProcessAlive: isAlive,
      sleep: this.#options.sleep ?? sleepMs,
      now: this.#now,
      stopWorker: async () => {
        await this.stopWorker();
      },
      startWorker: async () => {
        await this.startWorker();
      },
      detectBun: () => this.#detectBun(),
      detectBunVersion: (path) => this.#detectBunVersion(path),
      onRestoreFailed: (error) => {
        log.warn(undefined, "failed to restore claude-mem worker after bun upgrade error", {
          errorMessage: extractErrorMessage(error),
        });
      },
    });
    log.info(undefined, "claude-mem bun upgraded", {
      previousVersion,
      bunVersion: upgraded.bunVersion,
      bunPath: upgraded.bunPath,
    });
    return await this.getStatus();
  }

  async getEnvironmentStatus(): Promise<ClaudeMemStatus> {
    return await this.getStatus();
  }

  async checkPluginUpdate(options?: {
    readonly force?: boolean;
  }): Promise<ClaudeMemPluginUpdateCheckResult> {
    return await this.#updateController.checkPluginUpdate(options);
  }

  async upgradePlugin(): Promise<ClaudeMemStatus> {
    return await this.#updateController.upgradePlugin();
  }

  async runAutoUpdateCheckIfDue(): Promise<boolean> {
    return await this.#updateController.runAutoUpdateCheckIfDue();
  }

  async pruneStorage(options?: {
    readonly forceVacuum?: boolean;
  }): Promise<ClaudeMemStorageMaintenanceResult> {
    return await this.#updateController.pruneStorage(options);
  }

  async clearProjectMemories(project: string): Promise<ClaudeMemStorageMaintenanceResult> {
    const trimmed = project.trim();
    if (!trimmed) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_INVALID_PROJECT",
        "A non-empty project name is required to clear project memories.",
      );
    }
    return await this.#updateController.pruneStorage({ project: trimmed, forceVacuum: true });
  }

  async runStorageMaintenanceIfDue(): Promise<boolean> {
    return await this.#updateController.runStorageMaintenanceIfDue();
  }

  startAutoUpdateScheduler(): () => void {
    return this.#updateController.startAutoUpdateScheduler();
  }

  dispose(): void {
    this.#updateController.dispose();
  }

  async getStatus(): Promise<ClaudeMemStatus> {
    const [bun, plugin, rawSettings] = await Promise.all([
      this.#detectBun(),
      this.#detectPlugin(),
      this.#readSettingsRaw(),
    ]);
    const [bunVersion, installedPluginVersion] = await Promise.all([
      this.#detectBunVersion(bun.path),
      readInstalledClaudeMemVersion(plugin.path),
    ]);
    const summary = extractClaudeMemRawSettingsSummary(rawSettings);
    const endpoint = await this.#workerClient.resolveEndpoint(rawSettings, false);
    const health = await this.#workerClient.probeHealth(endpoint);
    const pidAlive =
      endpoint.pid !== null && (this.#options.isProcessAlive ?? isProcessAlive)(endpoint.pid);
    let credentialsValid: boolean | undefined;
    if (summary.configured && summary.observerProviderId && summary.observerModelId) {
      if (this.#options.resolveObserverModel || this.#options.providerSettingsService) {
        try {
          const resolved = await resolveClaudeMemObserverModel(this.#options, {
            providerId: summary.observerProviderId,
            modelId: summary.observerModelId,
          });
          credentialsValid = Boolean(resolved?.apiKey && resolved?.apiBaseUrl);
        } catch {
          credentialsValid = false;
        }
      } else {
        credentialsValid = Boolean(
          asNonEmptyString(rawSettings?.apiKey ?? asRecord(rawSettings?.env)?.ANTHROPIC_API_KEY),
        );
      }
    }
    const [observationCount, databaseSizeBytes] = await Promise.all([
      this.#workerClient.countObservations().catch(() => 0),
      measureClaudeMemDatabaseSize(this.dbPath).catch(() => 0),
    ]);
    return composeClaudeMemStatus({
      bun,
      plugin,
      bunVersion,
      installedPluginVersion,
      platform: this.#platform,
      summary,
      settingsPath: this.settingsPath,
      databasePath: this.dbPath,
      endpointPid: endpoint.pid,
      endpointPreferredPort: endpoint.preferredPort,
      pidAlive,
      health,
      credentialsValid,
      observationCount,
      databaseSizeBytes,
      cachedUpdate: this.#updateController.getCachedUpdate(),
    });
  }

  async checkHealth(): Promise<ClaudeMemHealth> {
    const endpoint = await this.#workerClient.resolveEndpoint(await this.#readSettingsRaw(), false);
    return await this.#workerClient.probeHealth(endpoint);
  }

  async installAndConfigure(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus> {
    if (!input.providerId.trim() || !input.modelId.trim()) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_INVALID_MODEL",
        "A configured Zeno provider and model are required to configure claude-mem.",
      );
    }
    const resolved = await resolveClaudeMemObserverModel(this.#options, {
      providerId: input.providerId,
      modelId: input.modelId,
    });
    if (!resolved?.apiBaseUrl || !resolved?.apiKey) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_CREDENTIALS_MISSING",
        `Unable to resolve API base URL and credentials for ${input.providerId}/${input.modelId}.`,
      );
    }
    await this.#ensureBunInstalled();
    await this.#ensurePluginInstalled();
    const existing = await this.#readSettingsRaw();
    const prevProviderId = asNonEmptyString(existing?.providerId ?? existing?.observerProviderId);
    const prevModelId = asNonEmptyString(existing?.modelId ?? existing?.observerModelId);
    const prevBaseUrl = asNonEmptyString(existing?.apiBaseUrl ?? existing?.baseUrl);
    const settings = buildClaudeMemSettings({
      defaultWorkerPort: this.#defaultWorkerPort,
      dataDir: this.dataDir,
      existing,
      resolved,
      settingsInput: {
        ...input,
        enabled: true,
      },
    });
    await this.#writeSettings(settings);
    await this.#updateHostSettings({ claudeMemEnabled: true, memoryEnabled: false });
    await this.#emitIntegrationChanged(true);
    const observerChanged =
      existing !== null &&
      (prevProviderId !== resolved.providerId ||
        prevModelId !== resolved.modelId ||
        prevBaseUrl !== resolved.apiBaseUrl);
    // 修复原因：重配或切换模型走 installAndConfigure 时，若旧 Worker 已健康运行，
    // startWorker() 会 reuse 旧进程导致环境变量里仍是旧模型；配置变化时必须重启生效。
    if (observerChanged) {
      await this.restartWorker();
    } else {
      await this.startWorker();
    }
    log.info(undefined, "claude-mem configured", {
      providerId: resolved.providerId,
      modelId: resolved.modelId,
    });
    return await this.getStatus();
  }

  /**
   * 方案 2 单飞去重保活：仅在已配置且已启用时确保常驻 Worker 运行。
   * Host 启动与会话物化后台调用此入口，并发调用合并为一次。
   */
  async ensureWorkerRunning(): Promise<boolean> {
    if (this.#ensureWorkerFlight) return await this.#ensureWorkerFlight;
    const flight = this.#performEnsureWorkerRunning().finally(() => {
      if (this.#ensureWorkerFlight === flight) this.#ensureWorkerFlight = undefined;
    });
    this.#ensureWorkerFlight = flight;
    return await flight;
  }

  async #performEnsureWorkerRunning(): Promise<boolean> {
    const rawSettings = await this.#readSettingsRaw();
    const summary = extractClaudeMemRawSettingsSummary(rawSettings);
    if (!summary.configured || summary.enabled === false) return false;
    const endpoint = await this.#workerClient.resolveEndpoint(rawSettings, false);
    const health = await this.#workerClient.probeHealth(endpoint);
    if (resolveClaudeMemWorkerStartMode(health) === "reuse") return true;
    const status = await this.startWorker();
    return status.workerHealthy;
  }

  async diagnose(): Promise<ClaudeMemDiagnosticsResult> {
    return await runClaudeMemDiagnostics({
      now: this.#now,
      platform: this.#platform,
      detectBun: () => this.#detectBun(),
      detectPlugin: () => this.#detectPlugin(),
      detectBunVersion: (bunPath) => this.#detectBunVersion(bunPath),
      readInstalledPluginVersion: (pluginPath) => readInstalledClaudeMemVersion(pluginPath),
      readSettingsRaw: () => this.#readSettingsRaw(),
      ...(this.#options.settingService?.get ? { readHostSettings: () => this.#options.settingService!.get!() } : {}),
      resolveEndpoint: (raw) => this.#workerClient.resolveEndpoint(raw, false),
      probeHealth: (endpoint) => this.#workerClient.probeHealth(endpoint),
      searchObservations: (input) => this.#workerClient.searchObservations(input),
      saveObservation: (input) => this.#workerClient.saveObservation(input),
      getObservation: (id) => this.#workerClient.getObservation(id),
      deleteObservation: (id) => this.#workerClient.deleteObservation(id),
      cleanupDiagnosticSession: (project) => this.#workerClient.cleanupDiagnosticSession(project),
      countObservations: () => this.#workerClient.countObservations(),
      ...(this.#options.resolveObserverModel || this.#options.providerSettingsService
        ? { resolveObserverModel: (input) => resolveClaudeMemObserverModel(this.#options, input) }
        : {}),
      localFetch: this.#fetch,
      networkFetch: this.#networkFetch,
    });
  }

  async startWorker(): Promise<ClaudeMemStatus> {
    let rawSettings = await this.#readSettingsRaw();
    if (!rawSettings) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_NOT_CONFIGURED",
        "claude-mem settings are missing; configure an observer model first.",
      );
    }
    // 一次性平滑迁移：早期默认生成的 idleSleepEnabled=true / idleExitSec=900 自动切为方案 2 常驻。
    if (
      rawSettings.idleSleepPolicyVersion === undefined &&
      rawSettings.idleSleepEnabled === true &&
      (rawSettings.idleExitSec === 900 || rawSettings.CLAUDE_MEM_IDLE_EXIT_SEC === "900")
    ) {
      try {
        const migrated = buildClaudeMemSettings({
          defaultWorkerPort: this.#defaultWorkerPort,
          dataDir: this.dataDir,
          existing: rawSettings,
          resolved: undefined,
          settingsInput: { idleSleepEnabled: false, idleExitSec: 0, enabled: rawSettings.enabled !== false },
        });
        await this.#writeSettings(migrated);
        rawSettings = migrated;
      } catch {
        // 凭据不全等非关键迁移失败不阻断启动
      }
    }
    const endpoint = await this.#workerClient.resolveEndpoint(rawSettings, false);
    const port = endpoint.preferredPort;
    const existingHealth = await this.#workerClient.probeHealth(endpoint);
    const sleep = this.#options.sleep ?? sleepMs;
    // 端口被 <17.5.0 旧版（如被 ~/.claude/plugins 劫持的 17.2.4）占用时先停旧并等退出再起托管新版。
    const startMode = resolveClaudeMemWorkerStartMode(existingHealth);
    if (startMode === "reuse") {
      await this.#workerClient.writePidFile(endpoint.pid, port);
      return await this.getStatus();
    }
    if (startMode === "replace") {
      await this.stopWorker();
      if (endpoint.pid !== null) {
        await waitForProcessExit(endpoint.pid, {
          isProcessAlive: this.#options.isProcessAlive ?? isProcessAlive,
          sleep,
          now: this.#now,
        });
      }
    }
    const bun = await this.#detectBun();
    if (!bun.installed || !bun.path) {
      throw new ClaudeMemServiceError("CLAUDE_MEM_BUN_MISSING", "bun is not installed.");
    }
    const plugin = await this.#detectPlugin();
    if (!plugin.installed || !plugin.path) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_PLUGIN_MISSING",
        "claude-mem plugin is not installed.",
      );
    }
    const env = buildClaudeMemWorkerEnv({
      baseEnv: this.#env,
      rawSettings,
      dataDir: this.dataDir,
      port,
    });
    const spawner = this.#options.spawnWorker ?? createDefaultClaudeMemWorkerSpawner();
    const workerScript = await resolveWorkerScriptPath(plugin.path);
    // 不抢写 worker.pid：由真实 worker-service.cjs --daemon 自己维护；仅在就绪后仍缺失时兜底补写。
    const { handle, ready } = await startManagedClaudeMemWorkerRun({
      workerPidPath: this.workerPidPath,
      spawner,
      command: bun.path,
      workerScript,
      cwd: this.homeDir,
      env,
      probeHealth: (pid) =>
        this.#workerClient.probeHealth({ candidatePorts: [port], pid, preferredPort: port }),
      timeoutMs: this.#options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
      pollIntervalMs: START_POLL_INTERVAL_MS,
      now: this.#now,
      sleep,
      writeFallbackPid: (pid) => this.#workerClient.writePidFile(pid, port),
    });
    this.#workerHandle = handle;
    if (ready) log.info(undefined, "claude-mem worker started", { port });
    else log.warn(undefined, "claude-mem worker did not become healthy before timeout", { port });
    return await this.getStatus();
  }

  async stopWorker(): Promise<ClaudeMemStatus> {
    if (this.#workerHandle) {
      try {
        this.#workerHandle.kill("SIGTERM");
      } catch {
        // ignore already exited handle
      }
      this.#workerHandle = undefined;
    }
    const endpoint = await this.#workerClient.resolveEndpoint(await this.#readSettingsRaw(), false);
    const pid = endpoint.pid;
    if (pid !== null) {
      try {
        if (this.#options.killProcess) {
          this.#options.killProcess(pid, "SIGTERM");
        } else {
          process.kill(pid, "SIGTERM");
        }
      } catch {
        // process already stopped or inaccessible; pid cleanup still proceeds
      }
    }
    this.#workerClient.resetHealthyPort();
    await rm(this.workerPidPath, { force: true }).catch(() => undefined);
    log.info(undefined, "claude-mem worker stopped", { pid: pid ?? undefined });
    return await this.getStatus();
  }

  async restartWorker(): Promise<ClaudeMemStatus> {
    await this.stopWorker();
    return await this.startWorker();
  }

  async setEnabled(enabled: boolean): Promise<ClaudeMemStatus> {
    const rawSettings = await this.#readSettingsRaw();
    if (!rawSettings) {
      if (enabled) {
        throw new ClaudeMemServiceError(
          "CLAUDE_MEM_NOT_CONFIGURED",
          "claude-mem has not been configured yet.",
        );
      }
      return await this.getStatus();
    }
    const settings = { ...rawSettings, enabled };
    await this.#writeSettings(settings);
    await this.#updateHostSettings({
      claudeMemEnabled: enabled,
      ...(enabled ? { memoryEnabled: false } : {}),
    });
    await this.#emitIntegrationChanged(enabled);
    if (enabled) await this.startWorker();
    else await this.stopWorker();
    return await this.getStatus();
  }

  async disable(): Promise<ClaudeMemStatus> {
    return await this.setEnabled(false);
  }

  async updateSettings(patch: ClaudeMemSettingsPatch): Promise<ClaudeMemStatus> {
    const existing = await this.#readSettingsRaw();
    if (!existing) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_NOT_CONFIGURED",
        "claude-mem settings are missing; run setup first.",
      );
    }
    if (patch.enabled !== undefined && patch.enabled !== (existing.enabled !== false)) {
      return await this.setEnabled(patch.enabled);
    }
    const providerChanged =
      (patch.providerId !== undefined &&
        patch.providerId.trim() !==
          asNonEmptyString(existing.providerId ?? existing.observerProviderId)) ||
      (patch.modelId !== undefined &&
        patch.modelId.trim() !== asNonEmptyString(existing.modelId ?? existing.observerModelId));
    let resolved: ClaudeMemResolvedModel | null | undefined;
    if (providerChanged) {
      const providerId = patch.providerId ?? asNonEmptyString(existing.providerId) ?? "";
      const modelId = patch.modelId ?? asNonEmptyString(existing.modelId) ?? "";
      resolved = await resolveClaudeMemObserverModel(this.#options, { providerId, modelId });
      if (!resolved?.apiBaseUrl || !resolved?.apiKey) {
        throw new ClaudeMemServiceError(
          "CLAUDE_MEM_CREDENTIALS_MISSING",
          `Unable to resolve API base URL and credentials for ${providerId}/${modelId}.`,
        );
      }
    }
    const onlyHostManagedChanged = isHostManagedOnlyClaudeMemPatch(patch);
    const settings = buildClaudeMemSettings({
      defaultWorkerPort: this.#defaultWorkerPort,
      dataDir: this.dataDir,
      existing,
      resolved,
      settingsInput: { ...patch, enabled: existing.enabled !== false },
    });
    await this.#writeSettings(settings);
    // 仅调整 Zeno 托管层自动更新或保留阈值时无需重启 Worker，避免打断记忆写入。
    if (settings.enabled && !onlyHostManagedChanged) {
      const health = await this.checkHealth();
      if (health.healthy) await this.restartWorker();
      else await this.startWorker();
    }
    return await this.getStatus();
  }

  async updateObserverModel(providerId: string, modelId: string): Promise<ClaudeMemStatus> {
    return await this.updateSettings({ providerId, modelId });
  }

  async uninstall(options?: ClaudeMemUninstallOptions): Promise<ClaudeMemStatus> {
    await this.stopWorker();
    await rm(this.settingsPath, { force: true }).catch(() => undefined);
    if (this.#options.removePluginOnUninstall !== false) {
      await rm(this.managedPluginDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (options?.deleteData === true) {
      // 彻底卸载：删除整个数据目录（含 SQLite claude-mem.db 与 -wal/-shm 伴生文件），再兜底清理自定义 dbPath。
      await rm(this.dataDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      }).catch(() => undefined);
      await Promise.all(
        [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`].map((path) =>
          rm(path, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined),
        ),
      );
    }
    await this.#updateHostSettings({ claudeMemEnabled: false });
    await this.#emitIntegrationChanged(false);
    log.info(undefined, "claude-mem uninstalled", { deleteData: options?.deleteData === true });
    return await this.getStatus();
  }

  async listProjects(): Promise<readonly ClaudeMemProjectSummary[]> {
    return await this.#workerClient.listProjects();
  }

  async searchObservations(input: ClaudeMemSearchInput = {}): Promise<ClaudeMemSearchResult> {
    return await this.#workerClient.searchObservations(input);
  }

  async getObservation(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<ClaudeMemObservation | null> {
    return await this.#workerClient.getObservation(id, options);
  }

  async deleteObservation(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<boolean> {
    return await this.#workerClient.deleteObservation(id, options);
  }

  async #ensureBunInstalled(): Promise<void> {
    await ensureClaudeMemBunInstalled({
      detectBun: () => this.#detectBun(),
      bunInstaller: this.#options.bunInstaller,
      runner: this.#runner,
      env: await this.#resolveCommandEnv(),
      timeoutMs: this.#options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
    });
  }

  async #ensurePluginInstalled(): Promise<void> {
    await installManagedClaudeMemPlugin({
      detectPlugin: () => this.#detectPlugin(),
      detectBun: () => this.#detectBun(),
      managedPluginDir: this.managedPluginDir,
      pluginInstaller: this.#options.pluginInstaller,
      runner: this.#runner,
      env: await this.#resolveCommandEnv(),
      timeoutMs: this.#options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
    });
  }

  async #resolveCommandEnv(): Promise<NodeJS.ProcessEnv> {
    return await resolveClaudeMemCommandEnv(this.#env, this.#options.resolveProxyEnv);
  }

  async #detectBun(): Promise<{ readonly installed: boolean; readonly path?: string }> {
    return await detectBunBinary({
      explicitPath: this.#options.bunBinary,
      managedBunDir: this.managedBunDir,
      homeDir: this.homeDir,
      env: this.#env,
      platform: this.#platform,
    });
  }

  async #detectPlugin(): Promise<{ readonly installed: boolean; readonly path?: string }> {
    return await detectClaudeMemPlugin({
      explicitRoot: this.#options.pluginRoot,
      managedPluginDir: this.managedPluginDir,
      homeDir: this.homeDir,
    });
  }

  async #readSettingsRaw(): Promise<Record<string, unknown> | null> {
    return await readClaudeMemSettingsRaw(this.settingsPath, (error) => {
      log.warn(undefined, "failed to read claude-mem settings", {
        settingsPath: this.settingsPath,
        errorMessage: extractErrorMessage(error),
      });
    });
  }

  async #writeSettings(settings: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(this.settingsPath), { recursive: true });
    await atomicWritePrivateTextFile(this.settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  }

  async #updateHostSettings(patch: {
    readonly claudeMemEnabled?: boolean;
    readonly memoryEnabled?: boolean;
  }): Promise<void> {
    if (!this.#options.settingService) return;
    try {
      await this.#options.settingService.update(patch);
    } catch (error) {
      log.warn(undefined, "failed to update Zeno host memory settings", {
        errorMessage: extractErrorMessage(error),
      });
    }
  }

  async #emitIntegrationChanged(enabled: boolean): Promise<void> {
    if (this.#options.onIntegrationChanged) {
      try {
        await this.#options.onIntegrationChanged(enabled);
      } catch (error) {
        log.warn(undefined, "claude-mem integration sync failed", {
          enabled,
          errorMessage: extractErrorMessage(error),
        });
      }
      return;
    }
    await cleanupClaudeMemManagedConfig({ homeDir: this.homeDir, env: this.#env }).catch(
      (error) => {
        log.warn(undefined, "claude-mem managed config cleanup failed", {
          errorMessage: extractErrorMessage(error),
        });
      },
    );
  }

  async #detectBunVersion(bunPath: string | undefined): Promise<string | undefined> {
    if (this.#options.bunVersion !== undefined) {
      return asNonEmptyString(this.#options.bunVersion);
    }
    if (!bunPath) return undefined;
    return await detectBunVersionWithRunner(this.#runner, bunPath, this.#env);
  }
}

export function createClaudeMemService(options: ClaudeMemServiceOptions = {}): ClaudeMemService {
  return new ClaudeMemService(options);
}

export { resolveWorkerScriptPath } from "./claudeMemCommandRuntime.js";
export { createClaudeMemSqliteReader } from "./claudeMemSqlite.js";
