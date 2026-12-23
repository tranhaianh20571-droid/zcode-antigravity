import { useCallback, useEffect, useRef, useState } from "react";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type {
  AntigravityAccountsUiService,
  AntigravityRuntimeStatusView,
  AntigravityRuntimeUpgradeProgressView,
} from "./antigravityAccountsUiTypes.js";

interface AntigravityUpgradeAttempt {
  readonly requestId: string;
  cancelled: boolean;
}

const BACKEND_ACTIVE_TURN_MESSAGE = "请先等待当前 Antigravity 对话完成或停止后再升级";
const BACKEND_EXTERNAL_RUNTIME_MESSAGE =
  "当前使用的是外部 PATH 或自定义路径安装的 Antigravity 运行时";

function isAbortLikeError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}

function createUpgradeRequestId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

/**
 * 顶部运行时版本条与流式升级的 UI 展示投影：
 * Host 是升级执行与取消的唯一权威；Renderer 只持本次点击的 requestId、进度投影与查询视图。
 * 离开设置页只退订进度事件、不中止 Host 上已在进行的升级；只有用户点「取消」才调用 cancelRuntimeUpgrade。
 */
export function useAntigravityRuntimeUpgrade({
  service,
  intl,
  setError,
}: {
  readonly service: AntigravityAccountsUiService;
  readonly intl: IntlInstance;
  readonly setError: (message: string | null) => void;
}) {
  const [runtimeStatus, setRuntimeStatus] = useState<AntigravityRuntimeStatusView | null>(null);
  const [runtimeChecking, setRuntimeChecking] = useState(false);
  const [runtimeUpgradeProgress, setRuntimeUpgradeProgress] =
    useState<AntigravityRuntimeUpgradeProgressView | null>(null);
  const upgradeAttemptRef = useRef<AntigravityUpgradeAttempt | null>(null);

  useEffect(() => {
    const subscription = service.onRuntimeUpgradeProgress?.((event) => {
      const active = upgradeAttemptRef.current;
      // 只消费本次点击触发的升级进度，忽略其它窗口或已取消升级的迟到事件。
      if (!active || active.cancelled || event.requestId !== active.requestId) return;
      setRuntimeUpgradeProgress(event);
    });
    return () => {
      if (typeof subscription === "function") subscription();
      else subscription?.dispose();
    };
  }, [service]);

  const loadRuntimeStatus = useCallback(
    async (forceCheck: boolean) => {
      if (!service.getRuntimeStatus) return;
      setRuntimeChecking(true);
      try {
        const next = await service.getRuntimeStatus({ forceCheck });
        setRuntimeStatus(next);
      } catch (statusError) {
        logger.warn("[AntigravityAccountsSection] 查询 Antigravity 运行时版本失败", statusError);
      } finally {
        setRuntimeChecking(false);
      }
    },
    [service],
  );

  useEffect(() => {
    void loadRuntimeStatus(false);
  }, [loadRuntimeStatus]);

  const checkRuntimeUpdates = useCallback(() => {
    void loadRuntimeStatus(true);
  }, [loadRuntimeStatus]);

  const startRuntimeUpgrade = useCallback(async () => {
    if (!service.upgradeRuntime || upgradeAttemptRef.current) return;
    setError(null);
    const attempt: AntigravityUpgradeAttempt = {
      requestId: createUpgradeRequestId(),
      cancelled: false,
    };
    upgradeAttemptRef.current = attempt;
    setRuntimeUpgradeProgress({ requestId: attempt.requestId, phase: "downloading_runtime" });
    try {
      const next = await service.upgradeRuntime({ requestId: attempt.requestId });
      if (upgradeAttemptRef.current === attempt && !attempt.cancelled) {
        setRuntimeStatus(next);
        logger.info("[AntigravityAccountsSection] Antigravity 运行时升级完成");
      }
    } catch (upgradeError) {
      // 主动取消（AbortError 或 attempt.cancelled）静默恢复，不展示红色报错。
      if (
        attempt.cancelled ||
        upgradeAttemptRef.current !== attempt ||
        isAbortLikeError(upgradeError)
      ) {
        return;
      }
      logger.error("[AntigravityAccountsSection] 升级 Antigravity 运行时失败", upgradeError);
      const rawMessage =
        upgradeError instanceof Error ? upgradeError.message : String(upgradeError);
      if (rawMessage.includes(BACKEND_ACTIVE_TURN_MESSAGE)) {
        setError(
          intl.formatMessage({
            id: "settings.modelProvider.antigravity.runtimeUpgradeActiveTurn",
          }),
        );
      } else if (rawMessage.includes(BACKEND_EXTERNAL_RUNTIME_MESSAGE)) {
        setError(
          intl.formatMessage({
            id: "settings.modelProvider.antigravity.runtimeExternalUpgradeHint",
          }),
        );
      } else {
        setError(rawMessage);
      }
    } finally {
      if (upgradeAttemptRef.current === attempt) {
        upgradeAttemptRef.current = null;
        setRuntimeUpgradeProgress(null);
      }
    }
  }, [intl, service, setError]);

  const handleStartRuntimeUpgrade = useCallback(() => {
    void startRuntimeUpgrade();
  }, [startRuntimeUpgrade]);

  const cancelRuntimeUpgrade = useCallback(() => {
    const attempt = upgradeAttemptRef.current;
    if (!attempt) return;
    // 与登录取消一致：先恢复可操作态并清空视图，再异步通知 Host abort，不弹红错。
    attempt.cancelled = true;
    upgradeAttemptRef.current = null;
    setRuntimeUpgradeProgress(null);
    setError(null);
    if (!service.cancelRuntimeUpgrade) return;
    void service.cancelRuntimeUpgrade(attempt.requestId).catch((cancelError: unknown) => {
      logger.warn("[AntigravityAccountsSection] 取消 Antigravity 运行时升级失败", cancelError);
    });
  }, [service, setError]);

  return {
    runtimeStatus,
    runtimeChecking,
    runtimeUpgradeProgress,
    checkRuntimeUpdates,
    startRuntimeUpgrade: handleStartRuntimeUpgrade,
    cancelRuntimeUpgrade,
  } as const;
}
