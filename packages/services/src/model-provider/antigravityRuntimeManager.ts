import { randomUUID } from "node:crypto";
import {
  ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE,
  ANTIGRAVITY_UPGRADE_EXTERNAL_RUNTIME_MESSAGE,
  applyAntigravityProxyEnv,
  checkAntigravityRuntimeStatus,
  cleanupStaleAntigravityBinaries,
  resolveManagedAntigravityExecutablePath,
  stopProcessesForExecutablePath,
  throwIfAntigravityAborted,
  upgradeManagedAntigravity,
  type AntigravityRuntimeStatus,
  type EffectiveProxyConfig,
  type RunAntigravitySystemCommand,
} from "@zcode/provider-node";
import type { DynamicProxyFetchHandle } from "../providers/api/nodeApiNetwork.js";
import type { AntigravityRuntimeUpgradeProgressEvent } from "./antigravityAccount.js";

export const ANTIGRAVITY_RUNTIME_UPGRADE_BUSY_MESSAGE =
  "Antigravity 运行时正在替换升级，请稍后再试";

export interface AntigravityRuntimeManagerOptions {
  readonly zcodeHome: string;
  readonly platform?: NodeJS.Platform;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly customPathOverride?: string;
  readonly executablePath?: string;
  readonly resolveProxyConfig: (signal?: AbortSignal) => Promise<EffectiveProxyConfig>;
  readonly createProxyFetch: (proxy: EffectiveProxyConfig) => DynamicProxyFetchHandle;
  readonly runCommand?: RunAntigravitySystemCommand;
  readonly hasActiveAntigravityTurn?: () => boolean | Promise<boolean>;
  readonly stopIdleAntigravityProcesses?: () => Promise<void> | void;
  readonly stopTrackedAuthProcesses: () => Promise<number>;
  readonly hasTrackedAuthProcesses?: () => boolean;
  readonly onBinaryReplaced: () => void;
}

export interface AntigravityRuntimeUpgradeRunOptions {
  readonly requestId?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: AntigravityRuntimeUpgradeProgressEvent) => void;
}

/**
 * 托管运行时版本状态与升级的单所有者协作者（由 `AntigravityAccountService` 组合持有）：
 * - 独占本地探测/配额操作计数 `#activeLocalOperations` 与替换互斥标记 `#replacingRuntime`；
 * - 独占单次升级 flight `#upgradeInFlight`；取消与进度事件流由外层 service / RPC 通过 AbortSignal 驱动。
 */
export class AntigravityRuntimeManager {
  readonly #options: AntigravityRuntimeManagerOptions;
  #activeLocalOperations = 0;
  #replacingRuntime = false;
  #upgradeInFlight: Promise<AntigravityRuntimeStatus> | null = null;

  constructor(options: AntigravityRuntimeManagerOptions) {
    this.#options = options;
  }

  assertNotReplacing(): void {
    if (this.#replacingRuntime) throw new Error(ANTIGRAVITY_RUNTIME_UPGRADE_BUSY_MESSAGE);
  }

  beginLocalOperation(): void {
    this.assertNotReplacing();
    this.#activeLocalOperations += 1;
  }

  endLocalOperation(): void {
    this.#activeLocalOperations = Math.max(0, this.#activeLocalOperations - 1);
  }

  async getRuntimeStatus(
    options: { readonly forceCheck?: boolean } = {},
  ): Promise<AntigravityRuntimeStatus> {
    const proxy = await this.#options.resolveProxyConfig();
    const transport = this.#options.createProxyFetch(proxy);
    try {
      const customOverride = this.#options.customPathOverride ?? this.#options.executablePath;
      return await checkAntigravityRuntimeStatus({
        zcodeHome: this.#options.zcodeHome,
        ...(customOverride ? { customPathOverride: customOverride } : {}),
        baseEnv: applyAntigravityProxyEnv(this.#options.baseEnv ?? process.env, proxy),
        fetchImpl: transport.fetch,
        ...(this.#options.platform ? { platform: this.#options.platform } : {}),
        ...(this.#options.runCommand ? { runCommand: this.#options.runCommand } : {}),
        ...(options.forceCheck !== undefined ? { forceCheck: options.forceCheck } : {}),
      });
    } finally {
      await transport.dispose().catch(() => undefined);
    }
  }

  async cleanupStaleRuntimeBinaries(): Promise<readonly string[]> {
    return cleanupStaleAntigravityBinaries(this.#options.zcodeHome);
  }

  async #hasActiveTurnForUpgrade(): Promise<boolean> {
    if (this.#activeLocalOperations > 0 || this.#options.hasTrackedAuthProcesses?.()) return true;
    return (await this.#options.hasActiveAntigravityTurn?.()) ?? false;
  }

  async #stopRuntimeProcessesForUpgrade(): Promise<void> {
    // 先关闭新本地探测准入再停旧进程，避免停止过程中又拉起新的 agy 持有二进制锁。
    this.#replacingRuntime = true;
    await this.#options.stopTrackedAuthProcesses();
    this.#options.onBinaryReplaced();
    if (this.#options.stopIdleAntigravityProcesses) {
      await this.#options.stopIdleAntigravityProcesses();
      return;
    }
    const managedPath = resolveManagedAntigravityExecutablePath(
      this.#options.zcodeHome,
      this.#options.platform ?? process.platform,
    );
    await stopProcessesForExecutablePath(managedPath, {
      platform: this.#options.platform ?? process.platform,
    });
  }

  async upgradeRuntime(
    options: AntigravityRuntimeUpgradeRunOptions = {},
  ): Promise<AntigravityRuntimeStatus> {
    if (this.#upgradeInFlight) {
      throw new Error("Antigravity 运行时正在升级中，请勿重复发起");
    }
    throwIfAntigravityAborted(options.signal);
    if (await this.#hasActiveTurnForUpgrade()) {
      throw new Error(ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE);
    }
    const status = await this.getRuntimeStatus({ forceCheck: false });
    throwIfAntigravityAborted(options.signal);
    if (!status.canSelfUpgrade && (status.source === "path" || status.source === "custom")) {
      throw new Error(ANTIGRAVITY_UPGRADE_EXTERNAL_RUNTIME_MESSAGE);
    }

    const requestId = options.requestId?.trim() || randomUUID();
    const run = (async () => {
      const proxy = await this.#options.resolveProxyConfig(options.signal);
      const transport = this.#options.createProxyFetch(proxy);
      const emit = (
        phase: AntigravityRuntimeUpgradeProgressEvent["phase"],
        extra: Partial<AntigravityRuntimeUpgradeProgressEvent> = {},
      ) => {
        try {
          options.onProgress?.({ requestId, phase, ...extra });
        } catch {
          // 进度监听异常不影响升级主流程。
        }
      };
      try {
        await upgradeManagedAntigravity({
          zcodeHome: this.#options.zcodeHome,
          fetchImpl: transport.fetch,
          ...(this.#options.platform ? { platform: this.#options.platform } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          hasActiveAntigravityTurn: () => this.#hasActiveTurnForUpgrade(),
          stopRunningProcesses: () => this.#stopRuntimeProcessesForUpgrade(),
          onReplaceStart: () => emit("replacing_runtime"),
          onProgress: (progress) =>
            emit("downloading_runtime", {
              ...(progress.version ? { version: progress.version } : {}),
              downloadedBytes: progress.downloadedBytes,
              totalBytes: progress.totalBytes,
            }),
        });
      } finally {
        await transport.dispose().catch(() => undefined);
      }
      // 新二进制已就位后再清一次缓存，确保下次解析与配额探测立即使用新版本。
      this.#options.onBinaryReplaced();
      return await this.getRuntimeStatus({ forceCheck: false });
    })();
    this.#upgradeInFlight = run;
    try {
      return await run;
    } finally {
      if (this.#upgradeInFlight === run) this.#upgradeInFlight = null;
      this.#replacingRuntime = false;
    }
  }
}
