import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  LoaderCircle,
  LogOut,
  RefreshCw,
} from "lucide-react";
import type { IPlatformService } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

export type AntigravityAccountAuthMethod =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform";

export interface AntigravityAccountThoughtLevelView {
  readonly value: string;
  readonly name?: string;
}

export interface AntigravityAccountModelView {
  readonly modelId: string;
  readonly name?: string;
  readonly thoughtLevels: readonly AntigravityAccountThoughtLevelView[];
}

export interface AntigravityAccountSummaryView {
  readonly profileId: string;
  readonly providerId?: string;
  readonly authMethod: AntigravityAccountAuthMethod;
  readonly accountEmail?: string;
  readonly displayName?: string;
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
  readonly models: readonly AntigravityAccountModelView[];
}

export interface AntigravityLoginPromptView {
  readonly profileId: string;
  readonly authMethod: "oauth-personal" | "oauth-business";
  readonly authorizationUrl: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly callbackUrl: string;
  readonly submitResponse?: (response: string) => Promise<unknown>;
  readonly waitForCompletion: () => Promise<unknown>;
  readonly cancel: () => Promise<void>;
}

export interface AntigravityQuotaWindowView {
  readonly id: string;
  readonly name?: string;
  readonly window?: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

export interface AntigravityQuotaView {
  readonly checkedAt: string;
  readonly windows: readonly AntigravityQuotaWindowView[];
  readonly email?: string;
  readonly throttled?: boolean;
}

export interface AntigravityAccountsUiService {
  listAccounts(): Promise<readonly AntigravityAccountSummaryView[]>;
  startPersonalLogin(
    profileId?: string,
    options?: { readonly displayName?: string },
  ): Promise<AntigravityLoginPromptView>;
  startBusinessLogin(
    profileId?: string,
    options?: {
      readonly displayName?: string;
      readonly gcpProject?: string | null;
      readonly gcpLocation?: string | null;
    },
  ): Promise<AntigravityLoginPromptView>;
  saveApiKeyAccount(input: {
    readonly profileId?: string;
    readonly authMethod: "gemini-api-key" | "agent-platform";
    readonly apiKey: string;
    readonly displayName?: string | null;
    readonly gcpProject?: string | null;
    readonly gcpLocation?: string | null;
  }): Promise<AntigravityAccountSummaryView>;
  refreshModels(profileId: string): Promise<AntigravityAccountSummaryView>;
  readQuota(profileId: string): Promise<AntigravityQuotaView>;
  logoutAccount(profileId: string): Promise<unknown>;
}

const AUTH_METHOD_LABEL_IDS: Record<AntigravityAccountAuthMethod, string> = {
  "oauth-personal": "settings.modelProvider.antigravity.authPersonal",
  "oauth-business": "settings.modelProvider.antigravity.authBusiness",
  "gemini-api-key": "settings.modelProvider.antigravity.authGeminiApiKey",
  "agent-platform": "settings.modelProvider.antigravity.authAgentPlatform",
};

const OTHER_AUTH_METHODS: readonly AntigravityAccountAuthMethod[] = [
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
];

function authMethodNeedsApiKey(method: AntigravityAccountAuthMethod): boolean {
  return method === "gemini-api-key" || method === "agent-platform";
}

function authMethodNeedsGcp(method: AntigravityAccountAuthMethod): boolean {
  return method === "oauth-business" || method === "agent-platform";
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below when clipboard permission is restricted.
    }
  }
  return false;
}

export function AntigravityAccountsSection({
  service,
  platform: platformOverride,
}: {
  service: AntigravityAccountsUiService;
  platform?: Pick<IPlatformService, "openExternal">;
}) {
  const { intl } = useZCodeIntl();
  const optionalPlatform = useOptionalPlatform();
  const platform = platformOverride ?? optionalPlatform;
  const [accounts, setAccounts] = useState<readonly AntigravityAccountSummaryView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showOtherMethods, setShowOtherMethods] = useState(false);
  const [otherAuthMethod, setOtherAuthMethod] =
    useState<Exclude<AntigravityAccountAuthMethod, "oauth-personal">>("oauth-business");
  const [displayName, setDisplayName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [gcpProject, setGcpProject] = useState("");
  const [gcpLocation, setGcpLocation] = useState("");
  const [loginPrompt, setLoginPrompt] = useState<AntigravityLoginPromptView | null>(null);
  const [loginResponse, setLoginResponse] = useState("");
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false);
  const [showManualUrlFallback, setShowManualUrlFallback] = useState(false);
  const [quotaByProfile, setQuotaByProfile] = useState<
    Readonly<Record<string, AntigravityQuotaView | { readonly error: string }>>
  >({});
  const copyFeedbackTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);

  const clearCopyFeedbackTimer = useCallback(() => {
    if (copyFeedbackTimerRef.current !== null) {
      globalThis.clearTimeout(copyFeedbackTimerRef.current);
      copyFeedbackTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    // 登录提示切换/卸载时清掉复制反馈定时器，避免旧定时器回写下一次登录的复制状态。
    clearCopyFeedbackTimer();
    setCopiedAuthUrl(false);
    setShowManualUrlFallback(false);
  }, [clearCopyFeedbackTimer, loginPrompt]);

  useEffect(() => clearCopyFeedbackTimer, [clearCopyFeedbackTimer]);

  const reloadAccounts = useCallback(async () => {
    try {
      const next = await service.listAccounts();
      setAccounts(next);
    } catch (reloadError) {
      logger.error("[AntigravityAccountsSection] 加载 Antigravity 账号失败", reloadError);
      setError(reloadError instanceof Error ? reloadError.message : String(reloadError));
    } finally {
      setLoading(false);
    }
  }, [service]);

  useEffect(() => {
    void reloadAccounts();
  }, [reloadAccounts]);

  // 企业 SSO 回调是自动回环完成，发起后立即后台监听，不需要用户多点一次「完成登录」。
  useEffect(() => {
    if (!loginPrompt || loginPrompt.authMethod !== "oauth-business") return;
    let active = true;
    void loginPrompt
      .waitForCompletion()
      .then(async () => {
        if (!active) return;
        setLoginPrompt(null);
        setDisplayName("");
        setGcpProject("");
        setGcpLocation("");
        await reloadAccounts();
      })
      .catch((waitError) => {
        if (!active) return;
        logger.error("[AntigravityAccountsSection] 等待 Antigravity 企业登录失败", waitError);
        setError(waitError instanceof Error ? waitError.message : String(waitError));
        setLoginPrompt(null);
      });
    return () => {
      active = false;
    };
  }, [loginPrompt, reloadAccounts]);

  const beginOAuthLogin = useCallback(
    async (method: "oauth-personal" | "oauth-business") => {
      setError(null);
      setBusyKey(method);
      try {
        const prompt =
          method === "oauth-personal"
            ? await service.startPersonalLogin(undefined, {
                displayName: displayName.trim() || undefined,
              })
            : await service.startBusinessLogin(undefined, {
                displayName: displayName.trim() || undefined,
                gcpProject: gcpProject.trim() || null,
                gcpLocation: gcpLocation.trim() || null,
              });
        setLoginPrompt(prompt);
        setLoginResponse("");
        setCopiedAuthUrl(false);
        setShowManualUrlFallback(false);
        platform?.openExternal(prompt.authorizationUrl);
        logger.info("[AntigravityAccountsSection] 已发起 Antigravity 登录", {
          profileId: prompt.profileId,
          authMethod: method,
        });
      } catch (loginError) {
        logger.error("[AntigravityAccountsSection] 发起 Antigravity 登录失败", loginError);
        setError(loginError instanceof Error ? loginError.message : String(loginError));
      } finally {
        setBusyKey(null);
      }
    },
    [displayName, gcpLocation, gcpProject, platform, service],
  );

  const submitOtherMethod = useCallback(async () => {
    if (otherAuthMethod === "oauth-business") {
      await beginOAuthLogin("oauth-business");
      return;
    }
    if (!apiKey.trim()) {
      setError(intl.formatMessage({ id: "settings.modelProvider.antigravity.apiKeyRequired" }));
      return;
    }
    setError(null);
    setBusyKey(otherAuthMethod);
    try {
      const saved = await service.saveApiKeyAccount({
        authMethod: otherAuthMethod,
        apiKey: apiKey.trim(),
        displayName: displayName.trim() || null,
        gcpProject: gcpProject.trim() || null,
        gcpLocation: gcpLocation.trim() || null,
      });
      setApiKey("");
      setDisplayName("");
      setGcpProject("");
      setGcpLocation("");
      setShowOtherMethods(false);
      await reloadAccounts();
      logger.info("[AntigravityAccountsSection] 已保存 Antigravity API Key 账号", {
        profileId: saved.profileId,
        authMethod: otherAuthMethod,
      });
    } catch (saveError) {
      logger.error("[AntigravityAccountsSection] 保存 Antigravity 账号失败", saveError);
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusyKey(null);
    }
  }, [
    apiKey,
    beginOAuthLogin,
    displayName,
    gcpLocation,
    gcpProject,
    intl,
    otherAuthMethod,
    reloadAccounts,
    service,
  ]);

  const submitLoginResponse = useCallback(async () => {
    if (!loginPrompt?.submitResponse || !loginResponse.trim()) return;
    setError(null);
    setBusyKey(loginPrompt.profileId);
    try {
      await loginPrompt.submitResponse(loginResponse);
      setLoginPrompt(null);
      setLoginResponse("");
      setDisplayName("");
      await reloadAccounts();
    } catch (submitError) {
      logger.error("[AntigravityAccountsSection] 提交 Antigravity 登录响应失败", submitError);
      setError(submitError instanceof Error ? submitError.message : String(submitError));
    } finally {
      setBusyKey(null);
    }
  }, [loginPrompt, loginResponse, reloadAccounts]);

  const handleCopyAuthUrl = useCallback(async () => {
    if (!loginPrompt) return;
    const ok = await copyTextToClipboard(loginPrompt.authorizationUrl);
    clearCopyFeedbackTimer();
    if (ok) {
      setCopiedAuthUrl(true);
      copyFeedbackTimerRef.current = globalThis.setTimeout(() => {
        copyFeedbackTimerRef.current = null;
        setCopiedAuthUrl(false);
      }, 2_000);
    } else {
      setCopiedAuthUrl(false);
      setShowManualUrlFallback(true);
    }
  }, [clearCopyFeedbackTimer, loginPrompt]);

  const cancelLogin = useCallback(async () => {
    if (!loginPrompt) return;
    const current = loginPrompt;
    setLoginPrompt(null);
    setLoginResponse("");
    setCopiedAuthUrl(false);
    setShowManualUrlFallback(false);
    try {
      await current.cancel();
    } catch (cancelError) {
      logger.warn("[AntigravityAccountsSection] 取消 Antigravity 登录失败", cancelError);
    }
  }, [loginPrompt]);

  const refreshModels = useCallback(
    async (targetProfileId: string) => {
      setBusyKey(targetProfileId);
      setError(null);
      try {
        await service.refreshModels(targetProfileId);
        await reloadAccounts();
      } catch (refreshError) {
        logger.error("[AntigravityAccountsSection] 刷新 Antigravity 模型失败", refreshError);
        setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
      } finally {
        setBusyKey(null);
      }
    },
    [reloadAccounts, service],
  );

  const loadQuota = useCallback(
    async (targetProfileId: string) => {
      setBusyKey(targetProfileId);
      setError(null);
      try {
        const quota = await service.readQuota(targetProfileId);
        setQuotaByProfile((current) => ({ ...current, [targetProfileId]: quota }));
      } catch (quotaError) {
        logger.error("[AntigravityAccountsSection] 查询 Antigravity 配额失败", quotaError);
        setQuotaByProfile((current) => ({
          ...current,
          [targetProfileId]: {
            error: quotaError instanceof Error ? quotaError.message : String(quotaError),
          },
        }));
      } finally {
        setBusyKey(null);
      }
    },
    [service],
  );

  const signOut = useCallback(
    async (targetProfileId: string) => {
      setBusyKey(targetProfileId);
      setError(null);
      try {
        await service.logoutAccount(targetProfileId);
        setQuotaByProfile((current) => {
          const next = { ...current };
          delete next[targetProfileId];
          return next;
        });
        await reloadAccounts();
        logger.info("[AntigravityAccountsSection] 已登出 Antigravity 账号", {
          profileId: targetProfileId,
        });
      } catch (logoutError) {
        logger.error("[AntigravityAccountsSection] 登出 Antigravity 账号失败", logoutError);
        setError(logoutError instanceof Error ? logoutError.message : String(logoutError));
      } finally {
        setBusyKey(null);
      }
    },
    [reloadAccounts, service],
  );

  return (
    <section className="space-y-4" data-antigravity-accounts-section="true">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-ui-base font-semibold text-foreground">
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.title" })}
          </h3>
          <p className="text-ui-base leading-5 text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.description" })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="lg"
            disabled={busyKey !== null || loginPrompt !== null}
            onClick={() => void beginOAuthLogin("oauth-personal")}
          >
            {busyKey === "oauth-personal" ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : null}
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.signInWithGoogle" })}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busyKey !== null || loginPrompt !== null}
            aria-expanded={showOtherMethods}
            onClick={() => setShowOtherMethods((open) => !open)}
          >
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.otherMethods" })}
            {showOtherMethods ? (
              <ChevronUp className="size-3.5" />
            ) : (
              <ChevronDown className="size-3.5" />
            )}
          </Button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-base text-destructive"
        >
          {error}
        </div>
      ) : null}

      {showOtherMethods && !loginPrompt ? (
        <div className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="grid gap-3 md:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "settings.modelProvider.antigravity.authMethod" })}
              <select
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-ui-base text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                value={otherAuthMethod}
                disabled={busyKey !== null}
                onChange={(event) =>
                  setOtherAuthMethod(
                    event.target.value as Exclude<AntigravityAccountAuthMethod, "oauth-personal">,
                  )
                }
              >
                {OTHER_AUTH_METHODS.map((method) => (
                  <option key={method} value={method}>
                    {intl.formatMessage({ id: AUTH_METHOD_LABEL_IDS[method] })}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "settings.modelProvider.antigravity.displayNameOptional" })}
              <Input
                size="lg"
                value={displayName}
                placeholder={intl.formatMessage({
                  id: "settings.modelProvider.antigravity.displayNamePlaceholder",
                })}
                onChange={(event) => setDisplayName(event.target.value)}
                disabled={busyKey !== null}
              />
            </label>
            {authMethodNeedsApiKey(otherAuthMethod) ? (
              <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "settings.modelProvider.antigravity.apiKey" })}
                <Input
                  size="lg"
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  disabled={busyKey !== null}
                />
              </label>
            ) : null}
            {authMethodNeedsGcp(otherAuthMethod) ? (
              <>
                <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
                  {intl.formatMessage({ id: "settings.modelProvider.antigravity.gcpProject" })}
                  <Input
                    size="lg"
                    value={gcpProject}
                    onChange={(event) => setGcpProject(event.target.value)}
                    disabled={busyKey !== null}
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
                  {intl.formatMessage({ id: "settings.modelProvider.antigravity.gcpLocation" })}
                  <Input
                    size="lg"
                    value={gcpLocation}
                    onChange={(event) => setGcpLocation(event.target.value)}
                    disabled={busyKey !== null}
                  />
                </label>
              </>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="lg"
              disabled={busyKey !== null}
              onClick={() => void submitOtherMethod()}
            >
              {busyKey !== null ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
              {intl.formatMessage({
                id:
                  otherAuthMethod === "oauth-business"
                    ? "settings.modelProvider.antigravity.signIn"
                    : "settings.modelProvider.antigravity.addAccount",
              })}
            </Button>
          </div>
        </div>
      ) : null}

      {loginPrompt ? (
        <div className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="space-y-1">
            <div className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "settings.modelProvider.antigravity.loginInProgress" })}
            </div>
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({
                id:
                  loginPrompt.authMethod === "oauth-personal"
                    ? "settings.modelProvider.antigravity.personalAuthHint"
                    : "settings.modelProvider.antigravity.businessAuthHint",
              })}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => platform?.openExternal(loginPrompt.authorizationUrl)}
            >
              <ExternalLink className="size-3.5" />
              {intl.formatMessage({ id: "settings.modelProvider.antigravity.openAuthUrl" })}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => void handleCopyAuthUrl()}
            >
              {copiedAuthUrl ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {intl.formatMessage({
                id: copiedAuthUrl
                  ? "settings.modelProvider.antigravity.authUrlCopied"
                  : "settings.modelProvider.antigravity.copyAuthUrl",
              })}
            </Button>
            <Button type="button" variant="ghost" size="lg" onClick={() => void cancelLogin()}>
              {intl.formatMessage({ id: "settings.modelProvider.antigravity.cancel" })}
            </Button>
          </div>

          {showManualUrlFallback ? (
            <Input
              size="lg"
              readOnly
              value={loginPrompt.authorizationUrl}
              onFocus={(event) => event.currentTarget.select()}
              aria-label={intl.formatMessage({
                id: "settings.modelProvider.antigravity.copyAuthUrl",
              })}
            />
          ) : null}

          {loginPrompt.authMethod === "oauth-personal" && loginPrompt.submitResponse ? (
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submitLoginResponse();
              }}
            >
              <Input
                size="lg"
                className="min-w-64 flex-1"
                value={loginResponse}
                onChange={(event) => setLoginResponse(event.target.value)}
                placeholder={intl.formatMessage({
                  id: "settings.modelProvider.antigravity.pasteCodeOrUrl",
                })}
              />
              <Button
                type="submit"
                size="lg"
                disabled={busyKey !== null || !loginResponse.trim()}
              >
                {busyKey === loginPrompt.profileId ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : null}
                {intl.formatMessage({ id: "settings.modelProvider.antigravity.submitLogin" })}
              </Button>
            </form>
          ) : (
            <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <LoaderCircle className="size-3.5 animate-spin" />
              <span>
                {intl.formatMessage(
                  { id: "settings.modelProvider.antigravity.businessCallback" },
                  { url: loginPrompt.callbackUrl },
                )}
              </span>
            </div>
          )}
        </div>
      ) : null}

      <div className="space-y-3">
        {loading ? (
          <div className="flex items-center gap-2 text-ui-base text-foreground-subtle">
            <LoaderCircle className="size-3.5 animate-spin" />
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.loading" })}
          </div>
        ) : accounts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-4 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.empty" })}
          </div>
        ) : (
          accounts.map((account) => {
            const quota = quotaByProfile[account.profileId];
            const primaryLabel =
              account.displayName?.trim() ||
              account.accountEmail?.trim() ||
              intl.formatMessage({ id: AUTH_METHOD_LABEL_IDS[account.authMethod] });
            const secondaryParts = [
              account.displayName?.trim() && account.accountEmail?.trim()
                ? account.accountEmail.trim()
                : null,
              account.gcpProject?.trim() ? account.gcpProject.trim() : null,
            ].filter((part): part is string => Boolean(part));
            return (
              <article
                key={account.profileId}
                className="space-y-3 rounded-xl border border-border bg-card p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-ui-base font-semibold text-foreground">
                        {primaryLabel}
                      </span>
                      <span className="rounded-full border border-border bg-background px-2 py-0.5 text-ui-sm text-foreground-subtle">
                        {intl.formatMessage({ id: AUTH_METHOD_LABEL_IDS[account.authMethod] })}
                      </span>
                    </div>
                    {secondaryParts.length > 0 ? (
                      <div className="text-ui-sm text-foreground-subtle">
                        {secondaryParts.join(" · ")}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() => void refreshModels(account.profileId)}
                    >
                      <RefreshCw className="size-3.5" />
                      {intl.formatMessage({ id: "settings.modelProvider.antigravity.refreshModels" })}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() => void loadQuota(account.profileId)}
                    >
                      {intl.formatMessage({ id: "settings.modelProvider.antigravity.viewQuota" })}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() => void signOut(account.profileId)}
                    >
                      <LogOut className="size-3.5" />
                      {intl.formatMessage({ id: "settings.modelProvider.antigravity.signOut" })}
                    </Button>
                  </div>
                </div>
                {account.models.length > 0 ? (
                  <ul className="space-y-1.5">
                    {account.models.map((model) => (
                      <li key={model.modelId} className="text-ui-sm text-foreground">
                        <span className="font-medium">{model.name || model.modelId}</span>
                        {model.thoughtLevels.length > 0 ? (
                          <span className="ml-2 text-foreground-subtle">
                            {model.thoughtLevels.map((level) => level.name || level.value).join(" / ")}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-ui-sm text-foreground-subtle">
                    {intl.formatMessage({ id: "settings.modelProvider.antigravity.noModels" })}
                  </p>
                )}
                {quota ? (
                  <div className="space-y-1.5 rounded-lg border border-border bg-background p-3">
                    {"error" in quota ? (
                      <p className="text-ui-sm text-destructive">{quota.error}</p>
                    ) : (
                      <>
                        <div className="text-ui-sm text-foreground-subtle">
                          {intl.formatMessage(
                            { id: "settings.modelProvider.antigravity.quotaCheckedAt" },
                            { time: quota.checkedAt },
                          )}
                          {quota.throttled
                            ? ` · ${intl.formatMessage({
                                id: "settings.modelProvider.antigravity.quotaThrottled",
                              })}`
                            : ""}
                        </div>
                        {quota.windows.length > 0 ? (
                          <ul className="space-y-1">
                            {quota.windows.map((window) => (
                              <li
                                key={window.id}
                                className="flex items-center justify-between gap-3 text-ui-sm text-foreground"
                              >
                                <span>{window.name || window.id}</span>
                                <span className="text-foreground-subtle">
                                  {Math.round(window.usedPercent)}%
                                  {window.resetsAt ? ` · ${window.resetsAt}` : ""}
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-ui-sm text-foreground-subtle">
                            {intl.formatMessage({
                              id: "settings.modelProvider.antigravity.noQuotaWindows",
                            })}
                          </p>
                        )}
                      </>
                    )}
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
