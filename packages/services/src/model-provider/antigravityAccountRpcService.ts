import { randomUUID } from "node:crypto";
import { Emitter } from "@zcode/rpc";
import {
  ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE,
  createAntigravityAbortError,
  isAntigravityAbortError,
} from "@zcode/provider-node";
import type {
  AntigravityAccountRpcLoginSession,
  AntigravityLoginProgressEvent,
  AntigravityRuntimeUpgradeProgressEvent,
  IAntigravityAccountService,
} from "./antigravityAccount.js";
import type {
  AntigravityAccountLoginHandle,
  AntigravityAccountService,
  AntigravityPersonalAccountLoginHandle,
} from "./antigravityAccountService.js";

/**
 * Wraps `AntigravityAccountService` into a purely JSON-serializable RPC
 * service so Desktop Renderer Settings can drive multi-account OAuth,
 * API-key/Agent-Platform setup, model refresh, quota polling, and logout
 * across Electron IPC without passing non-serializable callbacks.
 *
 * 状态所有权：本闭包独占前置 `pendingStarts`（requestId -> AbortController）与
 * 已返回授权链接的 `activeLogins`（loginId -> handle），Renderer 只持 requestId 视图与草稿。
 */
export function createAntigravityAccountRpcService(
  service: AntigravityAccountService,
): IAntigravityAccountService {
  const progressEmitter = new Emitter<AntigravityLoginProgressEvent>();
  const pendingStarts = new Map<string, AbortController>();
  const activeLogins = new Map<string, AntigravityAccountLoginHandle>();
  const loginRequestIds = new Map<string, string>();
  const upgradeProgressEmitter = new Emitter<AntigravityRuntimeUpgradeProgressEvent>();
  const pendingUpgrades = new Map<string, AbortController>();

  const removeActiveLogin = (loginId: string): void => {
    activeLogins.delete(loginId);
    loginRequestIds.delete(loginId);
  };

  const registerLoginHandle = (
    handle: AntigravityAccountLoginHandle,
    requestId: string,
  ): AntigravityAccountRpcLoginSession => {
    const loginId = randomUUID();
    activeLogins.set(loginId, handle);
    loginRequestIds.set(loginId, requestId);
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

  const runPendingStart = async (
    authMethod: "oauth-personal" | "oauth-business",
    requestIdOption: string | undefined,
    start: (input: {
      readonly requestId: string;
      readonly signal: AbortSignal;
      readonly onProgress: (event: AntigravityLoginProgressEvent) => void;
    }) => Promise<AntigravityAccountLoginHandle>,
  ): Promise<AntigravityAccountRpcLoginSession> => {
    const requestId = requestIdOption?.trim() || randomUUID();
    if (pendingStarts.has(requestId)) {
      throw new Error(`Antigravity 登录请求已在进行中: ${requestId}`);
    }
    const controller = new AbortController();
    pendingStarts.set(requestId, controller);
    try {
      const handle = await start({
        requestId,
        signal: controller.signal,
        onProgress: (event) => {
          if (!controller.signal.aborted) progressEmitter.fire({ ...event, requestId, authMethod });
        },
      });
      // 取消发生在授权链接返回与注册 activeLogins 之间时：句柄尚未对外暴露，必须立即回收子进程。
      if (controller.signal.aborted || pendingStarts.get(requestId) !== controller) {
        await handle.cancel().catch(() => undefined);
        throw createAntigravityAbortError();
      }
      pendingStarts.delete(requestId);
      return registerLoginHandle(handle, requestId);
    } catch (error) {
      if (isAntigravityAbortError(error)) throw error;
      if (controller.signal.aborted) throw createAntigravityAbortError(error);
      throw error;
    } finally {
      if (pendingStarts.get(requestId) === controller) pendingStarts.delete(requestId);
    }
  };

  return {
    onLoginProgress: progressEmitter.event,
    listAccounts: () => service.listAccounts(),
    async startPersonalLogin(profileId, options) {
      return runPendingStart(
        "oauth-personal",
        options?.requestId,
        ({ requestId, signal, onProgress }) =>
          service.startPersonalLogin(profileId, {
            ...(options?.displayName !== undefined ? { displayName: options.displayName } : {}),
            requestId,
            signal,
            onProgress,
          }),
      );
    },
    async startBusinessLogin(profileId, options) {
      return runPendingStart(
        "oauth-business",
        options?.requestId,
        ({ requestId, signal, onProgress }) =>
          service.startBusinessLogin(profileId, {
            ...(options?.displayName !== undefined ? { displayName: options.displayName } : {}),
            ...(options?.gcpProject !== undefined ? { gcpProject: options.gcpProject } : {}),
            ...(options?.gcpLocation !== undefined ? { gcpLocation: options.gcpLocation } : {}),
            requestId,
            signal,
            onProgress,
          }),
      );
    },
    async cancelPendingLogin(requestId) {
      const id = requestId.trim();
      if (!id) return;
      // 先删 Map 再 abort，保证 abort 同步回调里重入取消是幂等 no-op。
      const controller = pendingStarts.get(id);
      if (controller) {
        pendingStarts.delete(id);
        controller.abort(createAntigravityAbortError());
      }
      // 兜底覆盖句柄已返回但 Renderer 尚未渲染 prompt 的极窄窗口，避免残留孤儿 agy 子进程。
      for (const [loginId, candidateRequestId] of loginRequestIds) {
        if (candidateRequestId !== id) continue;
        const handle = activeLogins.get(loginId);
        removeActiveLogin(loginId);
        if (handle) await handle.cancel().catch(() => undefined);
      }
    },
    async submitLoginResponse(loginId, response) {
      const handle = activeLogins.get(loginId);
      if (!handle || handle.authMethod !== "oauth-personal") {
        throw new Error("Antigravity personal OAuth login session is not active.");
      }
      try {
        return await (handle as AntigravityPersonalAccountLoginHandle).submitResponse(response);
      } finally {
        removeActiveLogin(loginId);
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
        removeActiveLogin(loginId);
      }
    },
    async cancelLogin(loginId) {
      const handle = activeLogins.get(loginId);
      removeActiveLogin(loginId);
      if (handle) {
        await handle.cancel();
      }
    },
    saveApiKeyAccount: (input) => service.saveApiKeyAccount(input),
    refreshModels: (profileId) => service.refreshModels(profileId),
    readQuota: (profileId) => service.readQuota(profileId),
    logoutAccount: (profileId) => service.logoutAccount(profileId),
    onRuntimeUpgradeProgress: upgradeProgressEmitter.event,
    getRuntimeStatus: (options) => service.getRuntimeStatus(options),
    async upgradeRuntime(options) {
      const requestId = options?.requestId?.trim() || randomUUID();
      if (pendingUpgrades.has(requestId)) {
        throw new Error(`Antigravity 运行时升级请求已在进行中: ${requestId}`);
      }
      // 进行中的登录同样正在占用 agy 子进程，替换前一并保护，不粗暴打断。
      if (pendingStarts.size > 0 || activeLogins.size > 0) {
        throw new Error(ANTIGRAVITY_UPGRADE_ACTIVE_TURN_MESSAGE);
      }
      const controller = new AbortController();
      pendingUpgrades.set(requestId, controller);
      try {
        return await service.upgradeRuntime({
          requestId,
          signal: controller.signal,
          onProgress: (event) => {
            if (!controller.signal.aborted) {
              upgradeProgressEmitter.fire({ ...event, requestId });
            }
          },
        });
      } finally {
        if (pendingUpgrades.get(requestId) === controller) pendingUpgrades.delete(requestId);
      }
    },
    async cancelRuntimeUpgrade(requestId) {
      const id = requestId.trim();
      if (!id) return;
      // 先删 Map 再 abort，保证重复取消/同步重入是幂等 no-op。
      const controller = pendingUpgrades.get(id);
      if (controller) {
        pendingUpgrades.delete(id);
        controller.abort(createAntigravityAbortError());
      }
    },
  };
}
