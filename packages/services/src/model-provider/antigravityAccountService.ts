import { randomUUID } from "node:crypto";
import {
  AntigravityProfileAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  parseModelConfig,
  type AntigravityProfileAuthMethod,
  type PersonalProviderConfigRepository,
} from "@zcode/provider";
import {
  AntigravityAuthService,
  AntigravityQuotaProbe,
  applyAntigravityProxyEnv,
  buildAntigravityProxyEnv,
  createAntigravityAbortError,
  discoverAntigravityExecutable,
  probeAntigravityModelCatalog,
  raceWithAntigravityAbort,
  resolveAntigravityProfileDir,
  resolveEffectiveProxyConfig,
  throwIfAntigravityAborted,
  type AntigravityBusinessLoginHandle,
  type AntigravityCredentialStore,
  type AntigravityDownloadProgress,
  type AntigravityLoginCompletion,
  type AntigravityLogoutResult,
  type AntigravityModelCatalogEntry,
  type AntigravityPersonalLoginHandle,
  type AntigravityPlanTierInfo,
  type AntigravityQuotaResult,
  type AntigravityRuntimeStatus,
  type AntigravityStoredCredential,
  type EffectiveProxyConfig,
  type RunAntigravitySystemCommand,
} from "@zcode/provider-node";
import type { ICredentialService } from "#src/credential/credential.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  createDynamicProxyFetch,
  type DynamicProxyFetchHandle,
} from "../providers/api/nodeApiNetwork.js";
import type {
  AntigravityLoginProgressEvent,
  AntigravityRuntimeUpgradeProgressEvent,
} from "./antigravityAccount.js";
import { AntigravityRuntimeManager } from "./antigravityRuntimeManager.js";

const log = createServiceLogger("antigravity-account");

export const ANTIGRAVITY_PROVIDER_BASE_URL = "https://antigravity.google/acp";

export function resolveAntigravityProviderId(profileId: string): string {
  const id = profileId.trim();
  if (!id) throw new Error("Antigravity profileId 不能为空");
  return `antigravity-profile-${id}`;
}

export function resolveOrGenerateAntigravityProfileId(profileId?: string): string {
  const trimmed = profileId?.trim();
  if (trimmed) return trimmed;
  return `ag-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

export interface AntigravityAccountServiceOptions {
  readonly zcodeHome: string;
  readonly credentialService: Pick<ICredentialService, "load" | "save" | "delete">;
  readonly personalProviderConfigRepository: PersonalProviderConfigRepository;
  readonly executablePath?: string;
  readonly customPathOverride?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly resolveProxyConfig?: (
    signal?: AbortSignal,
  ) => Promise<EffectiveProxyConfig> | EffectiveProxyConfig;
  readonly now?: () => number;
  readonly minQuotaIntervalMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly clientVersion?: string;
  readonly hasActiveAntigravityTurn?: () => boolean | Promise<boolean>;
  readonly stopIdleAntigravityProcesses?: () => Promise<void> | void;
  readonly runCommand?: RunAntigravitySystemCommand;
}

export interface AntigravityUpgradeRuntimeServiceOptions {
  readonly requestId?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: AntigravityRuntimeUpgradeProgressEvent) => void;
}

export interface AntigravityStartLoginServiceOptions {
  readonly displayName?: string;
  readonly requestId?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: AntigravityLoginProgressEvent) => void;
}

export interface AntigravityStartBusinessLoginServiceOptions extends AntigravityStartLoginServiceOptions {
  readonly gcpProject?: string | null;
  readonly gcpLocation?: string | null;
}

interface AntigravityExecutableFlight {
  readonly promise: Promise<string>;
  readonly controller: AbortController;
  consumers: number;
  readonly listeners: Set<(progress: AntigravityDownloadProgress) => void>;
}

export interface AntigravityAccountView {
  readonly profileId: string;
  readonly providerId: string;
  readonly authMethod: AntigravityProfileAuthMethod;
  readonly accountEmail?: string;
  readonly displayName?: string;
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
  readonly planTierId?: string;
  readonly planTierName?: string;
  readonly models: readonly AntigravityModelCatalogEntry[];
}

export interface SaveAntigravityApiKeyAccountInput {
  readonly profileId?: string;
  readonly authMethod: "gemini-api-key" | "agent-platform";
  readonly apiKey: string;
  readonly accountEmail?: string | null;
  readonly displayName?: string | null;
  readonly gcpProject?: string | null;
  readonly gcpLocation?: string | null;
}

export interface AntigravityAccountLoginHandle {
  readonly profileId: string;
  readonly authMethod: "oauth-personal" | "oauth-business";
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly callbackUrl: string;
  waitForCompletion(): Promise<AntigravityLoginCompletion>;
  cancel(): Promise<void>;
}

export interface AntigravityPersonalAccountLoginHandle extends AntigravityAccountLoginHandle {
  readonly authMethod: "oauth-personal";
  submitResponse(response: string): Promise<AntigravityLoginCompletion>;
}

export interface AntigravityBusinessAccountLoginHandle extends AntigravityAccountLoginHandle {
  readonly authMethod: "oauth-business";
}

/**
 * Host service wrapper wiring the isolated Antigravity runtime/auth/quota
 * engine to ZCode's encrypted credential service and personal provider config
 * repository. Every Antigravity account is persisted as its own personal
 * provider instance with discovered models and thinking levels.
 */
export class AntigravityAccountService {
  readonly #options: AntigravityAccountServiceOptions;
  readonly #auth: AntigravityAuthService;
  readonly #runtimeManager: AntigravityRuntimeManager;
  #executablePromise: Promise<string> | null = null;
  #executableFlight: AntigravityExecutableFlight | null = null;
  #quotaProbe: AntigravityQuotaProbe | null = null;

  constructor(options: AntigravityAccountServiceOptions) {
    this.#options = options;
    const credentialStore: AntigravityCredentialStore = {
      load: (key) => options.credentialService.load(key),
      save: (key, value) => options.credentialService.save(key, value),
      delete: (key) => options.credentialService.delete(key),
    };
    this.#auth = new AntigravityAuthService({
      zcodeHome: options.zcodeHome,
      executablePath: () => this.#resolveExecutablePath(),
      credentialStore,
      baseEnv: options.baseEnv,
      platform: options.platform,
      clientVersion: options.clientVersion,
    });
    const invalidateBinaryCaches = () => {
      this.#quotaProbe = null;
      this.#executablePromise = null;
      this.#executableFlight = null;
    };
    this.#runtimeManager = new AntigravityRuntimeManager({
      zcodeHome: options.zcodeHome,
      platform: options.platform,
      baseEnv: options.baseEnv,
      customPathOverride: options.customPathOverride,
      executablePath: options.executablePath,
      resolveProxyConfig: (signal) => this.#resolveProxyConfig(signal),
      createProxyFetch: (proxy) => this.#createProxyFetchForProxy(proxy),
      runCommand: options.runCommand,
      hasActiveAntigravityTurn: options.hasActiveAntigravityTurn,
      stopIdleAntigravityProcesses: options.stopIdleAntigravityProcesses,
      stopTrackedAuthProcesses: async () => {
        const stopped = await this.#auth.stopTrackedProcesses();
        invalidateBinaryCaches();
        return stopped;
      },
      hasTrackedAuthProcesses: () => this.#auth.hasTrackedProcesses(),
      onBinaryReplaced: invalidateBinaryCaches,
    });
  }

  get authService(): AntigravityAuthService {
    return this.#auth;
  }

  async #resolveProxyConfig(signal?: AbortSignal): Promise<EffectiveProxyConfig> {
    if (this.#options.resolveProxyConfig) {
      return raceWithAntigravityAbort(
        Promise.resolve(this.#options.resolveProxyConfig(signal)),
        signal,
      );
    }
    return resolveEffectiveProxyConfig({
      env: this.#options.baseEnv ?? process.env,
      ...(this.#options.platform ? { platform: this.#options.platform } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  async #childBaseEnv(signal?: AbortSignal): Promise<Record<string, string>> {
    const proxy = await this.#resolveProxyConfig(signal);
    return applyAntigravityProxyEnv(this.#options.baseEnv ?? process.env, proxy);
  }

  #createProxyFetchForProxy(proxy: EffectiveProxyConfig): DynamicProxyFetchHandle {
    if (this.#options.fetchImpl) {
      return { fetch: this.#options.fetchImpl, dispose: async () => undefined };
    }
    return createDynamicProxyFetch(async () => ({
      httpProxy: proxy.httpProxy,
      noProxy: proxy.noProxy,
      caCertPath: proxy.caCertPath,
    }));
  }

  #beginLocalRuntimeOperation(): void {
    this.#runtimeManager.beginLocalOperation();
  }

  #endLocalRuntimeOperation(): void {
    this.#runtimeManager.endLocalOperation();
  }

  #createExecutableFlight(proxyOverride?: EffectiveProxyConfig): AntigravityExecutableFlight {
    const controller = new AbortController();
    const listeners = new Set<(progress: AntigravityDownloadProgress) => void>();
    const promise = (async () => {
      const proxy = proxyOverride ?? (await this.#resolveProxyConfig(controller.signal));
      // 下载 fetch 与子进程 proxyEnv 同源：本次托管解析共用同一个 proxy 决议；下载结束立即释放连接池。
      const transport = this.#createProxyFetchForProxy(proxy);
      try {
        const executable = await discoverAntigravityExecutable({
          zcodeHome: this.#options.zcodeHome,
          ...(this.#options.customPathOverride
            ? { customPathOverride: this.#options.customPathOverride }
            : {}),
          baseEnv: applyAntigravityProxyEnv(this.#options.baseEnv ?? process.env, proxy),
          fetchImpl: transport.fetch,
          ...(this.#options.platform ? { platform: this.#options.platform } : {}),
          signal: controller.signal,
          onProgress: (progress) => {
            for (const listener of listeners) {
              try {
                listener(progress);
              } catch {
                // 单个进度监听器异常不中断共享运行时下载。
              }
            }
          },
        });
        return executable.path;
      } finally {
        await transport.dispose().catch(() => undefined);
      }
    })();
    return { promise, controller, consumers: 0, listeners };
  }

  async #resolveExecutablePath(
    options: {
      readonly signal?: AbortSignal;
      readonly proxy?: EffectiveProxyConfig;
      readonly onDownloadProgress?: (progress: AntigravityDownloadProgress) => void;
    } = {},
  ): Promise<string> {
    throwIfAntigravityAborted(options.signal);
    if (this.#options.executablePath) return this.#options.executablePath;
    let flight = this.#executableFlight;
    if (!flight || !this.#executablePromise) {
      const created = this.#createExecutableFlight(options.proxy);
      flight = created;
      this.#executableFlight = created;
      this.#executablePromise = created.promise;
      const clear = () => {
        // 仅清理本 flight 自身，避免被取消的旧 flight 迟到 reject 清掉新 flight。
        if (this.#executableFlight === created) {
          this.#executableFlight = null;
          this.#executablePromise = null;
        }
      };
      created.promise.then(clear, clear);
    }

    const { signal, onDownloadProgress } = options;
    flight.consumers += 1;
    if (onDownloadProgress) flight.listeners.add(onDownloadProgress);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (onDownloadProgress) flight.listeners.delete(onDownloadProgress);
      flight.consumers = Math.max(0, flight.consumers - 1);
    };
    const onAbort = () => {
      release();
      // 最后一个等待者取消时立刻释放 #executablePromise 并中止底层下载，绝不缓存 rejected Promise。
      if (flight.consumers === 0 && this.#executableFlight === flight) {
        this.#executableFlight = null;
        this.#executablePromise = null;
        flight.controller.abort(createAntigravityAbortError(signal?.reason));
      }
    };
    try {
      throwIfAntigravityAborted(signal);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      return await raceWithAntigravityAbort(flight.promise, signal);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release();
    }
  }

  async #getQuotaProbe(): Promise<AntigravityQuotaProbe> {
    if (!this.#quotaProbe) {
      const executablePath = await this.#resolveExecutablePath();
      this.#quotaProbe = new AntigravityQuotaProbe({
        executablePath,
        zcodeHome: this.#options.zcodeHome,
        baseEnv: this.#options.baseEnv,
        platform: this.#options.platform,
        now: this.#options.now,
        minIntervalMs: this.#options.minQuotaIntervalMs,
      });
    }
    return this.#quotaProbe;
  }

  async listAccounts(): Promise<AntigravityAccountView[]> {
    const snapshot = await this.#options.personalProviderConfigRepository.read();
    const accounts: AntigravityAccountView[] = [];
    for (const rule of snapshot.providers.rules()) {
      const access = rule.config.access;
      if (access?.type !== "antigravity-profile" || !access.profileId || !access.authMethod) {
        continue;
      }
      const modelIds = rule.config.personalModelIds ?? [];
      const models: AntigravityModelCatalogEntry[] = [];
      for (const modelId of modelIds) {
        const modelConfig = snapshot.models.getExact(rule.providerId, modelId);
        const values = modelConfig?.optionSpecs?.reasoningLevel?.values ?? [];
        models.push(
          Object.freeze({
            modelId,
            name: modelId,
            thoughtLevels: Object.freeze(values.map((value) => Object.freeze({ value }))),
          }),
        );
      }
      accounts.push(
        Object.freeze({
          providerId: rule.providerId,
          profileId: access.profileId,
          authMethod: access.authMethod,
          ...(typeof access.accountEmail === "string" && access.accountEmail
            ? { accountEmail: access.accountEmail }
            : {}),
          ...(typeof access.displayName === "string" && access.displayName
            ? { displayName: access.displayName }
            : {}),
          ...(typeof access.gcpProject === "string" && access.gcpProject
            ? { gcpProject: access.gcpProject }
            : {}),
          ...(typeof access.gcpLocation === "string" && access.gcpLocation
            ? { gcpLocation: access.gcpLocation }
            : {}),
          ...(typeof access.planTierId === "string" && access.planTierId
            ? { planTierId: access.planTierId }
            : {}),
          ...(typeof access.planTierName === "string" && access.planTierName
            ? { planTierName: access.planTierName }
            : {}),
          models: Object.freeze(models),
        }),
      );
    }
    return accounts;
  }

  async getAccount(profileId: string): Promise<AntigravityAccountView | null> {
    const providerId = resolveAntigravityProviderId(profileId);
    const accounts = await this.listAccounts();
    return accounts.find((account) => account.providerId === providerId) ?? null;
  }

  async #persistAccountProvider(
    profileId: string,
    credential: AntigravityStoredCredential,
    models: readonly AntigravityModelCatalogEntry[],
  ): Promise<AntigravityAccountView> {
    const providerId = resolveAntigravityProviderId(profileId);
    const label =
      credential.displayName?.trim() || credential.accountEmail?.trim() || profileId.trim();
    const access = new AntigravityProfileAccessConfig({
      profileId: profileId.trim(),
      authMethod: credential.authMethod,
      ...(credential.accountEmail ? { accountEmail: credential.accountEmail } : {}),
      ...(credential.gcpProject ? { gcpProject: credential.gcpProject } : {}),
      ...(credential.gcpLocation ? { gcpLocation: credential.gcpLocation } : {}),
      ...(credential.displayName ? { displayName: credential.displayName } : {}),
      ...(credential.planTierId ? { planTierId: credential.planTierId } : {}),
      ...(credential.planTierName ? { planTierName: credential.planTierName } : {}),
    });
    const api = new ProviderApiConfig({
      type: "antigravity-acp",
      baseUrl: ANTIGRAVITY_PROVIDER_BASE_URL,
    });
    const modelIds = models.map((model) => model.modelId);
    const providerConfig = new ProviderConfig({
      group: "standard-personal",
      access,
      api,
      personalModelIds: modelIds,
      modelOrder: modelIds,
    });
    await this.#options.personalProviderConfigRepository.update((current) => {
      let nextModels = current.models.deleteExactForProvider(providerId);
      for (const model of models) {
        const reasoningValues =
          model.thoughtLevels.length > 0
            ? model.thoughtLevels.map((level) => level.value)
            : ["default"];
        const config = parseModelConfig({
          enabled: true,
          properties: {
            requiresMfjsToolSchema: false,
            contextWindow: 1_000_000,
            inputFormat: {
              supportsText: true,
              supportsImage: true,
              supportsVideo: false,
              supportsAudio: false,
              supportsPdf: true,
            },
            outputFormat: { supportsText: true },
            supportsToolCall: true,
            supportsJsonSchemaOutput: false,
            supportsNativeWebSearch: false,
            supportsMidConversationSystem: false,
          },
          optionSpecs: {
            reasoningLevel: { values: reasoningValues, map: "{}" },
            maxOutputTokens: { max: 65_536, map: "{}" },
          },
        });
        nextModels = nextModels.setExact(providerId, model.modelId, config);
      }
      const providers = current.providers.setRule({
        ...current.providers.getRule(providerId),
        providerId,
        providerName: `Antigravity · ${label}`,
        enabled: true,
        config: providerConfig,
      });
      return {
        providers,
        models: nextModels,
        providerOrder: current.providerOrder,
      };
    });
    return Object.freeze({
      profileId: profileId.trim(),
      providerId,
      authMethod: credential.authMethod,
      ...(credential.accountEmail ? { accountEmail: credential.accountEmail } : {}),
      ...(credential.displayName ? { displayName: credential.displayName } : {}),
      ...(credential.gcpProject ? { gcpProject: credential.gcpProject } : {}),
      ...(credential.gcpLocation ? { gcpLocation: credential.gcpLocation } : {}),
      ...(credential.planTierId ? { planTierId: credential.planTierId } : {}),
      ...(credential.planTierName ? { planTierName: credential.planTierName } : {}),
      models: Object.freeze([...models]),
    });
  }

  async #catalogForCredential(
    profileId: string,
    credential: AntigravityStoredCredential,
  ): Promise<{ models: AntigravityModelCatalogEntry[]; tier?: AntigravityPlanTierInfo }> {
    this.#beginLocalRuntimeOperation();
    try {
      const executablePath = await this.#resolveExecutablePath();
      const baseEnv = await this.#childBaseEnv();
      const profileDir = resolveAntigravityProfileDir(this.#options.zcodeHome, profileId.trim());
      const managedEnv: Record<string, string> = {};
      if (credential.apiKey) {
        if (credential.authMethod === "gemini-api-key")
          managedEnv.GEMINI_API_KEY = credential.apiKey;
        if (credential.authMethod === "agent-platform")
          managedEnv.GOOGLE_API_KEY = credential.apiKey;
      }
      const result = await probeAntigravityModelCatalog({
        executablePath,
        zcodeHome: this.#options.zcodeHome,
        profileDir,
        profileId: profileId.trim(),
        authMethod: credential.authMethod,
        baseEnv,
        managedEnv,
        platform: this.#options.platform,
        clientVersion: this.#options.clientVersion,
      });
      if (!result.cleanup.verified) {
        log.warn(undefined, "Antigravity 临时会话清理存在未通过归属校验的文件", {
          profileId: profileId.trim(),
          skipped: result.cleanup.skippedFiles.length,
        });
      }
      return Object.freeze({
        models: [...result.models],
        ...(result.tier ? { tier: result.tier } : {}),
      });
    } finally {
      this.#endLocalRuntimeOperation();
    }
  }

  async #applyCatalogTier(
    profileId: string,
    credential: AntigravityStoredCredential,
    tier: AntigravityPlanTierInfo | undefined,
  ): Promise<AntigravityStoredCredential> {
    if (!tier) return credential;
    const planTierId = tier.id ?? credential.planTierId;
    const planTierName = tier.name ?? credential.planTierName;
    const patch = {
      ...(planTierId !== undefined ? { planTierId } : {}),
      ...(planTierName !== undefined ? { planTierName } : {}),
    };
    const saved = await this.#auth
      .updateCredentialMetadata(profileId, patch)
      .catch((error: unknown) => {
        log.warn(undefined, "Antigravity 套餐信息写入加密凭据失败", {
          profileId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
    return Object.freeze({ ...(saved ?? credential), ...patch });
  }

  async #afterLogin(
    profileId: string,
    completion: AntigravityLoginCompletion,
    displayName?: string,
  ): Promise<void> {
    const credential = await this.#auth.getCredential(profileId);
    if (!credential) return;
    let catalog: { models: AntigravityModelCatalogEntry[]; tier?: AntigravityPlanTierInfo } = {
      models: [],
    };
    try {
      catalog = await this.#catalogForCredential(profileId, credential);
    } catch (error) {
      log.warn(undefined, "Antigravity 登录后模型目录探测失败", {
        profileId: profileId.trim(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const enrichedCredential: AntigravityStoredCredential = {
      ...credential,
      ...(completion.accountEmail ? { accountEmail: completion.accountEmail } : {}),
      ...(displayName ? { displayName } : {}),
    };
    const mergedCredential = await this.#applyCatalogTier(
      profileId,
      enrichedCredential,
      catalog.tier,
    );
    await this.#persistAccountProvider(profileId, mergedCredential, catalog.models);
    log.info(undefined, "Antigravity 账号登录完成并已登记独立 Provider", {
      profileId: profileId.trim(),
      authMethod: completion.authMethod,
      modelCount: catalog.models.length,
    });
  }

  async #prepareRuntimeForLogin(options: {
    readonly authMethod: "oauth-personal" | "oauth-business";
    readonly requestId: string;
    readonly signal?: AbortSignal;
    readonly onProgress?: (event: AntigravityLoginProgressEvent) => void;
  }): Promise<{ executablePath: string; proxyEnv: Record<string, string> }> {
    const emit = (
      phase: AntigravityLoginProgressEvent["phase"],
      extra: Partial<AntigravityLoginProgressEvent> = {},
    ) => {
      try {
        options.onProgress?.({
          requestId: options.requestId,
          authMethod: options.authMethod,
          phase,
          ...extra,
        });
      } catch {
        // 进度事件仅作展示投影，监听器异常不能破坏登录状态机。
      }
    };
    throwIfAntigravityAborted(options.signal);
    this.#runtimeManager.assertNotReplacing();
    emit("resolving_runtime");
    const proxy = await this.#resolveProxyConfig(options.signal);
    throwIfAntigravityAborted(options.signal);
    emit("resolving_runtime", { proxySource: proxy.source });
    const proxyEnv = buildAntigravityProxyEnv(proxy);
    const executablePath = await this.#resolveExecutablePath({
      ...(options.signal ? { signal: options.signal } : {}),
      proxy,
      onDownloadProgress: (progress) => {
        emit("downloading_runtime", {
          ...(progress.version ? { version: progress.version } : {}),
          downloadedBytes: progress.downloadedBytes,
          totalBytes: progress.totalBytes,
          proxySource: proxy.source,
        });
      },
    });
    throwIfAntigravityAborted(options.signal);
    emit("launching_auth", { proxySource: proxy.source });
    return { executablePath, proxyEnv };
  }

  async startPersonalLogin(
    profileId?: string,
    options: AntigravityStartLoginServiceOptions = {},
  ): Promise<AntigravityPersonalAccountLoginHandle> {
    const resolvedProfileId = resolveOrGenerateAntigravityProfileId(profileId);
    const prepared = await this.#prepareRuntimeForLogin({
      authMethod: "oauth-personal",
      requestId: options.requestId?.trim() || randomUUID(),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    const handle: AntigravityPersonalLoginHandle = await this.#auth.startPersonalLogin(
      resolvedProfileId,
      {
        ...(options.signal ? { signal: options.signal } : {}),
        proxyEnv: prepared.proxyEnv,
        executablePath: prepared.executablePath,
      },
    );
    let completionPromise: Promise<AntigravityLoginCompletion> | null = null;
    return {
      profileId: handle.profileId,
      authMethod: "oauth-personal",
      authorizationUrl: handle.authorizationUrl,
      redirectUri: handle.redirectUri,
      state: handle.state,
      callbackUrl: handle.callbackUrl,
      submitResponse: async (response) => {
        const completion = await handle.submitResponse(response);
        await this.#afterLogin(handle.profileId, completion, options.displayName);
        return completion;
      },
      waitForCompletion: () => {
        completionPromise ??= handle.waitForCompletion();
        return completionPromise;
      },
      cancel: () => handle.cancel(),
    };
  }

  async startBusinessLogin(
    profileId?: string,
    options: AntigravityStartBusinessLoginServiceOptions = {},
  ): Promise<AntigravityBusinessAccountLoginHandle> {
    const resolvedProfileId = resolveOrGenerateAntigravityProfileId(profileId);
    const prepared = await this.#prepareRuntimeForLogin({
      authMethod: "oauth-business",
      requestId: options.requestId?.trim() || randomUUID(),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
    const handle: AntigravityBusinessLoginHandle = await this.#auth.startBusinessLogin(
      resolvedProfileId,
      {
        gcpProject: options.gcpProject,
        gcpLocation: options.gcpLocation,
      },
      {
        ...(options.signal ? { signal: options.signal } : {}),
        proxyEnv: prepared.proxyEnv,
        executablePath: prepared.executablePath,
      },
    );
    let wrappedPromise: Promise<AntigravityLoginCompletion> | null = null;
    return {
      profileId: handle.profileId,
      authMethod: "oauth-business",
      authorizationUrl: handle.authorizationUrl,
      redirectUri: handle.redirectUri,
      state: handle.state,
      callbackUrl: handle.callbackUrl,
      waitForCompletion: () => {
        wrappedPromise ??= handle.waitForCompletion().then(async (completion) => {
          await this.#afterLogin(handle.profileId, completion, options.displayName);
          return completion;
        });
        return wrappedPromise;
      },
      cancel: () => handle.cancel(),
    };
  }

  async saveApiKeyAccount(
    input: SaveAntigravityApiKeyAccountInput,
  ): Promise<AntigravityAccountView> {
    const profileId = resolveOrGenerateAntigravityProfileId(input.profileId);
    await this.#auth.saveApiKeyCredential(profileId, {
      authMethod: input.authMethod,
      apiKey: input.apiKey,
      gcpProject: input.gcpProject,
      gcpLocation: input.gcpLocation,
      accountEmail: input.accountEmail,
      displayName: input.displayName,
    });
    const credential = (await this.#auth.getCredential(profileId))!;
    let catalog: { models: AntigravityModelCatalogEntry[]; tier?: AntigravityPlanTierInfo } = {
      models: [],
    };
    try {
      catalog = await this.#catalogForCredential(profileId, credential);
    } catch (error) {
      log.warn(undefined, "Antigravity API Key 账号模型目录探测失败", {
        profileId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const mergedCredential = await this.#applyCatalogTier(profileId, credential, catalog.tier);
    const view = await this.#persistAccountProvider(profileId, mergedCredential, catalog.models);
    log.info(undefined, "Antigravity API Key 账号已保存（加密凭据）", {
      profileId,
      authMethod: input.authMethod,
      modelCount: catalog.models.length,
    });
    return view;
  }

  async refreshModels(profileId: string): Promise<AntigravityAccountView> {
    const id = profileId.trim();
    const credential = await this.#auth.getCredential(id);
    if (!credential) throw new Error(`Antigravity 账号尚未登录: ${id}`);
    const { models, tier } = await this.#catalogForCredential(id, credential);
    const mergedCredential = await this.#applyCatalogTier(id, credential, tier);
    const view = await this.#persistAccountProvider(id, mergedCredential, models);
    log.info(undefined, "Antigravity 账号模型目录已刷新", {
      profileId: id,
      modelCount: models.length,
    });
    return view;
  }

  async readQuota(profileId: string): Promise<AntigravityQuotaResult> {
    const id = profileId.trim();
    const credential = await this.#auth.getCredential(id);
    if (!credential) throw new Error(`Antigravity 账号尚未登录: ${id}`);
    this.#beginLocalRuntimeOperation();
    try {
      const [probe, baseEnv] = await Promise.all([this.#getQuotaProbe(), this.#childBaseEnv()]);
      const result = await probe.readQuota({
        profileId: id,
        profileDir: resolveAntigravityProfileDir(this.#options.zcodeHome, id),
        authMethod: credential.authMethod,
        baseEnv,
        expectedEmail: credential.accountEmail ?? null,
        expectedTokenSha256: credential.tokenSha256 ?? null,
      });
      // 老账号升级到稳定 refresh_token 指纹或发生同账号刷新后，顺手回写新指纹完成自愈。
      if (result.tokenSha256 && result.tokenSha256 !== credential.tokenSha256) {
        await this.#auth
          .updateCredentialMetadata(id, { tokenSha256: result.tokenSha256 })
          .catch((error: unknown) => {
            log.warn(undefined, "Antigravity 稳定 token 指纹回写失败", {
              profileId: id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      return result;
    } finally {
      this.#endLocalRuntimeOperation();
    }
  }

  getRuntimeStatus(
    options: { readonly forceCheck?: boolean } = {},
  ): Promise<AntigravityRuntimeStatus> {
    return this.#runtimeManager.getRuntimeStatus(options);
  }

  cleanupStaleRuntimeBinaries(): Promise<readonly string[]> {
    return this.#runtimeManager.cleanupStaleRuntimeBinaries();
  }

  upgradeRuntime(
    options: AntigravityUpgradeRuntimeServiceOptions = {},
  ): Promise<AntigravityRuntimeStatus> {
    return this.#runtimeManager.upgradeRuntime(options);
  }

  async logoutAccount(profileId: string): Promise<AntigravityLogoutResult> {
    const id = profileId.trim();
    const providerId = resolveAntigravityProviderId(id);
    const result = await this.#auth.logoutAccount(id);
    await this.#options.personalProviderConfigRepository.update((current) => ({
      providers: current.providers.delete(providerId),
      models: current.models.deleteExactForProvider(providerId),
      providerOrder: current.providerOrder?.filter((candidate) => candidate !== providerId),
    }));
    log.info(undefined, "Antigravity 账号已独立登出", {
      profileId: id,
      stoppedProcesses: result.stoppedProcesses,
      removedTokenFiles: result.removedTokenFiles.length,
    });
    return result;
  }
}

export function createAntigravityAccountService(
  options: AntigravityAccountServiceOptions,
): AntigravityAccountService {
  return new AntigravityAccountService(options);
}

export { createAntigravityAccountRpcService } from "./antigravityAccountRpcService.js";
