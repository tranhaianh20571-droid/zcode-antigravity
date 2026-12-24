import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLAUDE_MEM_DATABASE_FILENAME,
  CLAUDE_MEM_DEFAULT_WORKER_PORT,
  CLAUDE_MEM_LEAN_DEFAULTS,
  CLAUDE_MEM_SETTINGS_FILENAME,
  CLAUDE_MEM_WORKER_PID_FILENAME,
  CLAUDE_MEM_WORKER_PORT_FILENAME,
  CLAUDE_MEM_ZCODE_DATA_SUBDIR,
  isWindowsBunLeakVersion,
  resolveClaudeMemStatusViewState,
  type ClaudeMemHealth,
  type ClaudeMemInstallInput,
  type ClaudeMemObservation,
  type ClaudeMemProjectSummary,
  type ClaudeMemResolvedModel,
  type ClaudeMemRulesInjectMode,
  type ClaudeMemSearchInput,
  type ClaudeMemSearchResult,
  type ClaudeMemSettingsPatch,
  type ClaudeMemStatus,
} from "@zcode/shared";
import { atomicWritePrivateTextFile, resolveHomeDir, resolveZcodeHome } from "@zcode/shared/node";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { createClaudeMemSqliteReader } from "./claudeMemSqlite.js";
import { ClaudeMemWorkerClient } from "./claudeMemWorkerClient.js";
import {
  buildClaudeMemSettings,
  cleanupClaudeMemManagedConfig,
  parseBooleanSetting,
  parseRulesInjectMode,
  resolveClaudeMemObserverModel,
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
  candidateExecutableNames,
  createDefaultClaudeMemCommandRunner,
  createDefaultClaudeMemWorkerSpawner,
  directoryExists,
  extractErrorMessage,
  fileExists,
  findOnPath,
  findPluginDirectory,
  isProcessAlive,
  resolveExplicitPath,
  sleepMs,
  type ClaudeMemCommandResult,
  type ClaudeMemCommandRunner,
  type ClaudeMemWorkerProcess,
  type ClaudeMemWorkerSpawner,
  type ClaudeMemWorkerSpawnInput,
} from "./claudeMemCommandRuntime.js";

export type {
  ClaudeMemCommandResult,
  ClaudeMemCommandRunner,
  ClaudeMemWorkerProcess,
  ClaudeMemWorkerSpawner,
  ClaudeMemWorkerSpawnInput,
} from "./claudeMemCommandRuntime.js";

const log = createServiceLogger("claude-mem");

const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 1_500;
const DEFAULT_START_TIMEOUT_MS = 5_000;
const START_POLL_INTERVAL_MS = 50;

export { ClaudeMemServiceError } from "./claudeMemCommandRuntime.js";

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
  readonly bunBinary?: string;
  readonly bunVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly defaultWorkerPort?: number;
  readonly runner?: ClaudeMemCommandRunner;
  readonly fetch?: typeof fetch;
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
  readonly pluginInstaller?: (input: {
    readonly bunPath: string;
    readonly managedPluginDir: string;
    readonly runner: ClaudeMemCommandRunner;
  }) => Promise<void> | void;
  readonly requestTimeoutMs?: number;
  readonly startTimeoutMs?: number;
  readonly installTimeoutMs?: number;
  readonly removePluginOnUninstall?: boolean;
}

export interface ClaudeMemUninstallOptions {
  readonly deleteData?: boolean;
}
export interface IClaudeMemService {
  getStatus(): Promise<ClaudeMemStatus>;
  detectEnvironment(): Promise<ClaudeMemStatus>;
  checkHealth(): Promise<ClaudeMemHealth>;
  installAndConfigure(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus>;
  install(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus>;
  startWorker(): Promise<ClaudeMemStatus>;
  stopWorker(): Promise<ClaudeMemStatus>;
  restartWorker(): Promise<ClaudeMemStatus>;
  setEnabled(enabled: boolean): Promise<ClaudeMemStatus>;
  disable(): Promise<ClaudeMemStatus>;
  updateSettings(patch: ClaudeMemSettingsPatch): Promise<ClaudeMemStatus>;
  uninstall(options?: ClaudeMemUninstallOptions): Promise<ClaudeMemStatus>;
  listProjects(): Promise<readonly ClaudeMemProjectSummary[]>;
  searchObservations(input?: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult>;
  getObservation(id: string | number): Promise<ClaudeMemObservation | null>;
  deleteObservation(id: string | number): Promise<boolean>;
}

export class ClaudeMemService implements IClaudeMemService {
  readonly homeDir: string;
  readonly settingsPath: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly workerPidPath: string;
  readonly workerPortPath: string;
  readonly managedPluginDir: string;
  readonly #options: ClaudeMemServiceOptions;
  readonly #env: NodeJS.ProcessEnv;
  readonly #runner: ClaudeMemCommandRunner;
  readonly #fetch: typeof fetch | undefined;
  readonly #defaultWorkerPort: number;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  readonly #workerClient: ClaudeMemWorkerClient;
  #workerHandle: ClaudeMemWorkerProcess | undefined;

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
    this.#runner = options.runner ?? createDefaultClaudeMemCommandRunner();
    this.#fetch = options.fetch ?? globalThis.fetch;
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
  }

  async detectEnvironment(): Promise<ClaudeMemStatus> {
    return await this.getStatus();
  }

  async install(input: ClaudeMemInstallInput): Promise<ClaudeMemStatus> {
    return await this.installAndConfigure(input);
  }

  async getEnvironmentStatus(): Promise<ClaudeMemStatus> {
    return await this.getStatus();
  }

  async getStatus(): Promise<ClaudeMemStatus> {
    const [bun, plugin, rawSettings] = await Promise.all([
      this.#detectBun(),
      this.#detectPlugin(),
      this.#readSettingsRaw(),
    ]);
    const bunVersion = await this.#detectBunVersion(bun.path);
    const bunLeakWarning = isWindowsBunLeakVersion(bunVersion, this.#platform);
    const rawSettingsEnv = asRecord(rawSettings?.env);
    const searchByMeaning =
      parseBooleanSetting(rawSettings?.searchByMeaning) ??
      parseBooleanSetting(rawSettings?.chromaEnabled) ??
      parseBooleanSetting(rawSettingsEnv?.CLAUDE_MEM_SEARCH_BY_MEANING) ??
      parseBooleanSetting(rawSettingsEnv?.CLAUDE_MEM_CHROMA_ENABLED) ??
      CLAUDE_MEM_LEAN_DEFAULTS.searchByMeaning;
    const redactEnabled =
      parseBooleanSetting(rawSettings?.redactEnabled) ??
      parseBooleanSetting(rawSettingsEnv?.CLAUDE_MEM_REDACT_ENABLED) ??
      CLAUDE_MEM_LEAN_DEFAULTS.redactEnabled;
    const rulesInjectMode: ClaudeMemRulesInjectMode =
      parseRulesInjectMode(rawSettings?.rulesInjectMode) ??
      parseRulesInjectMode(rawSettingsEnv?.CLAUDE_MEM_RULES_INJECT_MODE) ??
      CLAUDE_MEM_LEAN_DEFAULTS.rulesInjectMode;
    const configured = Boolean(
      rawSettings &&
      asNonEmptyString(rawSettings.providerId ?? rawSettings.observerProviderId) &&
      asNonEmptyString(rawSettings.modelId ?? rawSettings.observerModelId) &&
      asNonEmptyString(
        rawSettings.apiBaseUrl ??
          rawSettings.baseUrl ??
          asRecord(rawSettings.env)?.ANTHROPIC_BASE_URL,
      ),
    );
    const enabled = rawSettings ? rawSettings.enabled !== false : true;
    const observerProviderId = asNonEmptyString(
      rawSettings?.providerId ?? rawSettings?.observerProviderId,
    );
    const observerModelId = asNonEmptyString(rawSettings?.modelId ?? rawSettings?.observerModelId);
    const apiBaseUrl = asNonEmptyString(
      rawSettings?.apiBaseUrl ??
        rawSettings?.baseUrl ??
        asRecord(rawSettings?.env)?.ANTHROPIC_BASE_URL,
    );
    const endpoint = await this.#workerClient.resolveEndpoint(rawSettings, false);
    const health = await this.#workerClient.probeHealth(endpoint);
    const pidAlive =
      endpoint.pid !== null && (this.#options.isProcessAlive ?? isProcessAlive)(endpoint.pid);
    const workerRunning = health.healthy || pidAlive;
    const workerPort = health.healthy ? health.port : (endpoint.preferredPort ?? null);
    let credentialsValid: boolean | undefined;
    if (configured && observerProviderId && observerModelId) {
      if (this.#options.resolveObserverModel || this.#options.providerSettingsService) {
        try {
          const resolved = await resolveClaudeMemObserverModel(this.#options, {
            providerId: observerProviderId,
            modelId: observerModelId,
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
    const view = resolveClaudeMemStatusViewState({
      bunInstalled: bun.installed,
      pluginInstalled: plugin.installed,
      configured,
      enabled,
      workerHealthy: health.healthy,
      ...(credentialsValid !== undefined ? { credentialsValid } : {}),
    });
    let degradedReason = view.degradedReason;
    if (configured && enabled !== false && credentialsValid === false) {
      degradedReason = "observer_credentials_invalid";
    } else if (configured && enabled !== false && !health.healthy) {
      degradedReason = "worker_unreachable";
    }
    const observationCount = await this.#workerClient.countObservations().catch(() => 0);
    const missingDependencies: string[] = [];
    if (!bun.installed) missingDependencies.push("bun");
    if (!plugin.installed) missingDependencies.push("claude-mem");
    if (!configured) missingDependencies.push("observer-model");
    return {
      bunInstalled: bun.installed,
      pluginInstalled: plugin.installed,
      configured,
      workerRunning,
      workerPort,
      workerHealthy: health.healthy,
      viewState: view.viewState,
      ...(degradedReason ? { degradedReason } : {}),
      ...(bun.path ? { bunPath: bun.path } : {}),
      ...(plugin.path ? { pluginRoot: plugin.path } : {}),
      settingsPath: this.settingsPath,
      databasePath: this.dbPath,
      workerPid: endpoint.pid,
      enabled,
      ...(observerProviderId ? { observerProviderId } : {}),
      ...(observerModelId ? { observerModelId } : {}),
      ...(asNonEmptyString(rawSettings?.observerModelLabel)
        ? { observerModelLabel: asNonEmptyString(rawSettings?.observerModelLabel) }
        : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(bunVersion ? { bunVersion } : {}),
      bunLeakWarning,
      searchByMeaning,
      chromaEnabled: searchByMeaning,
      redactEnabled,
      rulesInjectMode,
      observationCount,
      ...(missingDependencies.length > 0 ? { missingDependencies } : {}),
      ...(credentialsValid !== undefined ? { credentialsValid } : {}),
    };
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
    await this.startWorker();
    log.info(undefined, "claude-mem configured", {
      providerId: resolved.providerId,
      modelId: resolved.modelId,
    });
    return await this.getStatus();
  }

  async startWorker(): Promise<ClaudeMemStatus> {
    const rawSettings = await this.#readSettingsRaw();
    if (!rawSettings) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_NOT_CONFIGURED",
        "claude-mem settings are missing; configure an observer model first.",
      );
    }
    const endpoint = await this.#workerClient.resolveEndpoint(rawSettings, false);
    const port = endpoint.preferredPort;
    const existingHealth = await this.#workerClient.probeHealth(endpoint);
    if (existingHealth.healthy) {
      await this.#workerClient.writePidFile(endpoint.pid, port);
      return await this.getStatus();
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
    const env = this.#buildWorkerEnv(rawSettings, port);
    const spawner = this.#options.spawnWorker ?? createDefaultClaudeMemWorkerSpawner();
    const workerScript = await resolveWorkerScriptPath(plugin.path);
    const handle = await spawner({
      command: bun.path,
      args: [workerScript, "start", "--port", String(port)],
      cwd: this.homeDir,
      env,
    });
    this.#workerHandle = handle;
    await this.#workerClient.writePidFile(handle.pid ?? null, port);
    const timeoutMs = this.#options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const deadline = this.#now() + timeoutMs;
    const sleep = this.#options.sleep ?? sleepMs;
    while (this.#now() < deadline) {
      const health = await this.#workerClient.probeHealth({
        candidatePorts: [port],
        pid: handle.pid ?? null,
        preferredPort: port,
      });
      if (health.healthy) {
        log.info(undefined, "claude-mem worker started", { port });
        return await this.getStatus();
      }
      await sleep(START_POLL_INTERVAL_MS);
    }
    log.warn(undefined, "claude-mem worker did not become healthy before timeout", { port });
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
    const settings = buildClaudeMemSettings({
      defaultWorkerPort: this.#defaultWorkerPort,
      dataDir: this.dataDir,
      existing,
      resolved,
      settingsInput: {
        enabled: existing.enabled !== false,
        ...(patch.searchByMeaning !== undefined ? { searchByMeaning: patch.searchByMeaning } : {}),
        ...(patch.chromaEnabled !== undefined ? { chromaEnabled: patch.chromaEnabled } : {}),
        ...(patch.redactEnabled !== undefined ? { redactEnabled: patch.redactEnabled } : {}),
        ...(patch.rulesInjectMode !== undefined ? { rulesInjectMode: patch.rulesInjectMode } : {}),
        ...(patch.skipReadOnlyTools !== undefined
          ? { skipReadOnlyTools: patch.skipReadOnlyTools }
          : {}),
        ...(patch.idleSleepEnabled !== undefined
          ? { idleSleepEnabled: patch.idleSleepEnabled }
          : {}),
        ...(patch.idleExitSec !== undefined ? { idleExitSec: patch.idleExitSec } : {}),
        ...(patch.disableTodoHijack !== undefined
          ? { disableTodoHijack: patch.disableTodoHijack }
          : {}),
        ...(patch.workerPort !== undefined ? { workerPort: patch.workerPort } : {}),
      },
    });
    await this.#writeSettings(settings);
    if (settings.enabled) {
      const health = await this.checkHealth();
      if (health.healthy) await this.restartWorker();
      else await this.startWorker();
    }
    return await this.getStatus();
  }

  async updateObserverModel(providerId: string, modelId: string): Promise<ClaudeMemStatus> {
    return await this.updateSettings({ providerId, modelId });
  }

  async setChromaEnabled(chromaEnabled: boolean): Promise<ClaudeMemStatus> {
    return await this.updateSettings({ chromaEnabled });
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

  async getObservation(id: string | number): Promise<ClaudeMemObservation | null> {
    return await this.#workerClient.getObservation(id);
  }

  async deleteObservation(id: string | number): Promise<boolean> {
    return await this.#workerClient.deleteObservation(id);
  }

  async #ensureBunInstalled(): Promise<void> {
    const detected = await this.#detectBun();
    if (detected.installed) return;
    if (this.#options.bunInstaller) {
      await this.#options.bunInstaller();
    } else {
      const platform = process.platform;
      const bunCommand =
        platform === "win32"
          ? {
              command: "powershell.exe",
              args: [
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "irm https://bun.sh/install.ps1 | iex",
              ],
            }
          : {
              command: "bash",
              args: ["-lc", "curl -fsSL https://bun.sh/install | bash"],
            };
      const result = await this.#runner.run(bunCommand.command, bunCommand.args, {
        env: this.#env,
        timeoutMs: this.#options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
      });
      if (result.exitCode !== 0) {
        throw new ClaudeMemServiceError(
          "CLAUDE_MEM_BUN_INSTALL_FAILED",
          `bun installation failed with exit code ${result.exitCode}.`,
        );
      }
    }
    const after = await this.#detectBun();
    if (!after.installed) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_BUN_INSTALL_FAILED",
        "bun installation completed but the bun binary could not be located.",
      );
    }
  }

  async #ensurePluginInstalled(): Promise<void> {
    const detected = await this.#detectPlugin();
    if (detected.installed) return;
    const bun = await this.#detectBun();
    if (!bun.installed || !bun.path) {
      throw new ClaudeMemServiceError("CLAUDE_MEM_BUN_MISSING", "bun is not installed.");
    }
    await mkdir(this.managedPluginDir, { recursive: true });
    if (this.#options.pluginInstaller) {
      await this.#options.pluginInstaller({
        bunPath: bun.path,
        managedPluginDir: this.managedPluginDir,
        runner: this.#runner,
      });
    } else {
      const result = await this.#runner.run(
        bun.path,
        ["add", "claude-mem@latest", "--production"],
        {
          cwd: this.managedPluginDir,
          env: this.#env,
          timeoutMs: this.#options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
        },
      );
      if (result.exitCode !== 0) {
        throw new ClaudeMemServiceError(
          "CLAUDE_MEM_PLUGIN_INSTALL_FAILED",
          `claude-mem plugin installation failed with exit code ${result.exitCode}.`,
        );
      }
    }
    const after = await this.#detectPlugin();
    if (!after.installed) {
      throw new ClaudeMemServiceError(
        "CLAUDE_MEM_PLUGIN_INSTALL_FAILED",
        "claude-mem installation completed but the plugin could not be located.",
      );
    }
  }

  async #detectBun(): Promise<{ readonly installed: boolean; readonly path?: string }> {
    const explicit = this.#options.bunBinary?.trim();
    if (explicit) {
      const path = resolveExplicitPath(explicit, this.homeDir);
      return { installed: true, path };
    }
    const platform = process.platform;
    const onPath = await findOnPath("bun", this.#env, platform);
    if (onPath) return { installed: true, path: onPath };
    const installDir = this.#env.BUN_INSTALL?.trim();
    const candidates = [
      ...(installDir ? [join(installDir, "bin", "bun")] : []),
      join(this.homeDir, ".bun", "bin", "bun"),
    ];
    for (const base of candidates) {
      for (const candidate of candidateExecutableNames(base, platform)) {
        if (await fileExists(candidate)) return { installed: true, path: candidate };
      }
    }
    return { installed: false };
  }

  async #detectPlugin(): Promise<{ readonly installed: boolean; readonly path?: string }> {
    const explicit = this.#options.pluginRoot?.trim();
    if (explicit) {
      return { installed: true, path: resolveExplicitPath(explicit, this.homeDir) };
    }
    if (await directoryExists(this.managedPluginDir)) {
      return { installed: true, path: this.managedPluginDir };
    }
    const claudePluginsRoot = join(this.homeDir, ".claude", "plugins");
    const directCandidates = [
      join(claudePluginsRoot, "claude-mem"),
      join(claudePluginsRoot, "marketplaces", "claude-mem"),
      join(claudePluginsRoot, "cache", "claude-mem"),
    ];
    for (const candidate of directCandidates) {
      if (await directoryExists(candidate)) return { installed: true, path: candidate };
    }
    const found = await findPluginDirectory(claudePluginsRoot, 4);
    return found ? { installed: true, path: found } : { installed: false };
  }

  async #readSettingsRaw(): Promise<Record<string, unknown> | null> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.settingsPath, "utf8"));
      return asRecord(parsed) ?? null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        log.warn(undefined, "failed to read claude-mem settings", {
          settingsPath: this.settingsPath,
          errorMessage: extractErrorMessage(error),
        });
      }
      return null;
    }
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

  #buildWorkerEnv(rawSettings: Record<string, unknown>, port: number): NodeJS.ProcessEnv {
    const settingsEnv = asRecord(rawSettings.env);
    const env: NodeJS.ProcessEnv = {
      ...this.#env,
      ...(settingsEnv
        ? Object.fromEntries(
            Object.entries(settingsEnv).filter(([, value]) => typeof value === "string") as Array<
              [string, string]
            >,
          )
        : {}),
      CLAUDE_MEM_DATA_DIR: this.dataDir,
      CLAUDE_MEM_WORKER_PORT: String(port),
    };
    return env;
  }

  async #detectBunVersion(bunPath: string | undefined): Promise<string | undefined> {
    if (this.#options.bunVersion !== undefined) {
      return asNonEmptyString(this.#options.bunVersion);
    }
    if (!bunPath) return undefined;
    try {
      const result = await this.#runner.run(bunPath, ["--version"], {
        env: this.#env,
        timeoutMs: 3_000,
      });
      const output = `${result.stdout}\n${result.stderr}`;
      const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(output);
      return match?.[1];
    } catch {
      return undefined;
    }
  }
}

export async function resolveWorkerScriptPath(pluginPath: string): Promise<string> {
  const candidates = [
    join(pluginPath, "scripts", "worker-service.cjs"),
    join(pluginPath, "plugin", "scripts", "worker-service.cjs"),
    join(pluginPath, "node_modules", "claude-mem", "plugin", "scripts", "worker-service.cjs"),
    join(pluginPath, "node_modules", "claude-mem", "scripts", "worker-service.cjs"),
    join(pluginPath, "scripts", "worker.js"),
  ];
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return candidates[0]!;
}

export function createClaudeMemService(options: ClaudeMemServiceOptions = {}): ClaudeMemService {
  return new ClaudeMemService(options);
}

export { createClaudeMemSqliteReader } from "./claudeMemSqlite.js";
