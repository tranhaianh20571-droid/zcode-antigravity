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
  discoverAntigravityExecutable,
  probeAntigravityModelCatalog,
  resolveAntigravityProfileDir,
  type AntigravityBusinessLoginHandle,
  type AntigravityCredentialStore,
  type AntigravityLoginCompletion,
  type AntigravityLogoutResult,
  type AntigravityModelCatalogEntry,
  type AntigravityPersonalLoginHandle,
  type AntigravityQuotaResult,
  type AntigravityStoredCredential,
} from "@zcode/provider-node";
import type { ICredentialService } from "#src/credential/credential.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  AntigravityAccountRpcLoginSession,
  IAntigravityAccountService,
} from "./antigravityAccount.js";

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
  readonly now?: () => number;
  readonly minQuotaIntervalMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly clientVersion?: string;
}

export interface AntigravityAccountView {
  readonly profileId: string;
  readonly providerId: string;
  readonly authMethod: AntigravityProfileAuthMethod;
  readonly accountEmail?: string;
  readonly displayName?: string;
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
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
  #executablePromise: Promise<string> | null = null;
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
  }

  get authService(): AntigravityAuthService {
    return this.#auth;
  }

  async #resolveExecutablePath(): Promise<string> {
    if (this.#options.executablePath) return this.#options.executablePath;
    if (!this.#executablePromise) {
      this.#executablePromise = discoverAntigravityExecutable({
        zcodeHome: this.#options.zcodeHome,
        ...(this.#options.customPathOverride
          ? { customPathOverride: this.#options.customPathOverride }
          : {}),
        baseEnv: this.#options.baseEnv,
        fetchImpl: this.#options.fetchImpl,
        platform: this.#options.platform,
      })
        .then((executable) => executable.path)
        .catch((error) => {
          this.#executablePromise = null;
          throw error;
        });
    }
    return this.#executablePromise;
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
      credential.displayName?.trim() ||
      credential.accountEmail?.trim() ||
      profileId.trim();
    const access = new AntigravityProfileAccessConfig({
      profileId: profileId.trim(),
      authMethod: credential.authMethod,
      ...(credential.accountEmail ? { accountEmail: credential.accountEmail } : {}),
      ...(credential.gcpProject ? { gcpProject: credential.gcpProject } : {}),
      ...(credential.gcpLocation ? { gcpLocation: credential.gcpLocation } : {}),
      ...(credential.displayName ? { displayName: credential.displayName } : {}),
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
      models: Object.freeze([...models]),
    });
  }

  async #catalogForCredential(
    profileId: string,
    credential: AntigravityStoredCredential,
  ): Promise<AntigravityModelCatalogEntry[]> {
    const executablePath = await this.#resolveExecutablePath();
    const profileDir = resolveAntigravityProfileDir(this.#options.zcodeHome, profileId.trim());
    const managedEnv: Record<string, string> = {};
    if (credential.apiKey) {
      if (credential.authMethod === "gemini-api-key") managedEnv.GEMINI_API_KEY = credential.apiKey;
      if (credential.authMethod === "agent-platform") managedEnv.GOOGLE_API_KEY = credential.apiKey;
    }
    const result = await probeAntigravityModelCatalog({
      executablePath,
      zcodeHome: this.#options.zcodeHome,
      profileDir,
      profileId: profileId.trim(),
      authMethod: credential.authMethod,
      baseEnv: this.#options.baseEnv,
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
    return [...result.models];
  }

  async #afterLogin(
    profileId: string,
    completion: AntigravityLoginCompletion,
    displayName?: string,
  ): Promise<void> {
    const credential = await this.#auth.getCredential(profileId);
    if (!credential) return;
    let models: AntigravityModelCatalogEntry[] = [];
    try {
      models = await this.#catalogForCredential(profileId, credential);
    } catch (error) {
      log.warn(undefined, "Antigravity 登录后模型目录探测失败", {
        profileId: profileId.trim(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await this.#persistAccountProvider(
      profileId,
      {
        ...credential,
        ...(completion.accountEmail ? { accountEmail: completion.accountEmail } : {}),
        ...(displayName ? { displayName } : {}),
      },
      models,
    );
    log.info(undefined, "Antigravity 账号登录完成并已登记独立 Provider", {
      profileId: profileId.trim(),
      authMethod: completion.authMethod,
      modelCount: models.length,
    });
  }

  async startPersonalLogin(
    profileId?: string,
    options: { readonly displayName?: string } = {},
  ): Promise<AntigravityPersonalAccountLoginHandle> {
    const resolvedProfileId = resolveOrGenerateAntigravityProfileId(profileId);
    const handle: AntigravityPersonalLoginHandle =
      await this.#auth.startPersonalLogin(resolvedProfileId);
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
    options: {
      readonly displayName?: string;
      readonly gcpProject?: string | null;
      readonly gcpLocation?: string | null;
    } = {},
  ): Promise<AntigravityBusinessAccountLoginHandle> {
    const resolvedProfileId = resolveOrGenerateAntigravityProfileId(profileId);
    const handle: AntigravityBusinessLoginHandle = await this.#auth.startBusinessLogin(resolvedProfileId, {
      gcpProject: options.gcpProject,
      gcpLocation: options.gcpLocation,
    });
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

  async saveApiKeyAccount(input: SaveAntigravityApiKeyAccountInput): Promise<AntigravityAccountView> {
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
    let models: AntigravityModelCatalogEntry[] = [];
    try {
      models = await this.#catalogForCredential(profileId, credential);
    } catch (error) {
      log.warn(undefined, "Antigravity API Key 账号模型目录探测失败", {
        profileId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const view = await this.#persistAccountProvider(profileId, credential, models);
    log.info(undefined, "Antigravity API Key 账号已保存（加密凭据）", {
      profileId,
      authMethod: input.authMethod,
      modelCount: models.length,
    });
    return view;
  }

  async refreshModels(profileId: string): Promise<AntigravityAccountView> {
    const id = profileId.trim();
    const credential = await this.#auth.getCredential(id);
    if (!credential) throw new Error(`Antigravity 账号尚未登录: ${id}`);
    const models = await this.#catalogForCredential(id, credential);
    const view = await this.#persistAccountProvider(id, credential, models);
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
    const probe = await this.#getQuotaProbe();
    return probe.readQuota({
      profileId: id,
      profileDir: resolveAntigravityProfileDir(this.#options.zcodeHome, id),
      authMethod: credential.authMethod,
      expectedEmail: credential.accountEmail ?? null,
      expectedTokenSha256: credential.tokenSha256 ?? null,
    });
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

/**
 * Wraps `AntigravityAccountService` into a purely JSON-serializable RPC
 * service so Desktop Renderer Settings can drive multi-account OAuth,
 * API-key/Agent-Platform setup, model refresh, quota polling, and logout
 * across Electron IPC without passing non-serializable callbacks.
 */
export function createAntigravityAccountRpcService(
  service: AntigravityAccountService,
): IAntigravityAccountService {
  const activeLogins = new Map<string, AntigravityAccountLoginHandle>();

  const registerLoginHandle = (
    handle: AntigravityAccountLoginHandle,
  ): AntigravityAccountRpcLoginSession => {
    const loginId = randomUUID();
    activeLogins.set(loginId, handle);
    return {
      loginId,
      profileId: handle.profileId,
      authMethod: handle.authMethod,
      authorizationUrl: handle.authorizationUrl,
      redirectUri: handle.redirectUri,
      state: handle.state,
      callbackUrl: handle.callbackUrl,
    };
  };

  return {
    listAccounts: () => service.listAccounts(),
    async startPersonalLogin(profileId, options) {
      const handle = await service.startPersonalLogin(profileId, options);
      return registerLoginHandle(handle);
    },
    async startBusinessLogin(profileId, options) {
      const handle = await service.startBusinessLogin(profileId, options);
      return registerLoginHandle(handle);
    },
    async submitLoginResponse(loginId, response) {
      const handle = activeLogins.get(loginId);
      if (!handle || handle.authMethod !== "oauth-personal") {
        throw new Error("Antigravity personal OAuth login session is not active.");
      }
      try {
        return await (handle as AntigravityPersonalAccountLoginHandle).submitResponse(response);
      } finally {
        activeLogins.delete(loginId);
      }
    },
    async waitForLoginCompletion(loginId) {
      const handle = activeLogins.get(loginId);
      if (!handle) {
        throw new Error("Antigravity OAuth login session is not active.");
      }
      try {
        return await handle.waitForCompletion();
      } finally {
        activeLogins.delete(loginId);
      }
    },
    async cancelLogin(loginId) {
      const handle = activeLogins.get(loginId);
      activeLogins.delete(loginId);
      if (handle) {
        await handle.cancel();
      }
    },
    saveApiKeyAccount: (input) => service.saveApiKeyAccount(input),
    refreshModels: (profileId) => service.refreshModels(profileId),
    readQuota: (profileId) => service.readQuota(profileId),
    logoutAccount: (profileId) => service.logoutAccount(profileId),
  };
}
