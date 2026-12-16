import { useCallback, useEffect, useState } from "react";
import { LoaderCircle, RefreshCw, LogOut, ExternalLink } from "lucide-react";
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
    profileId: string,
    options?: { readonly displayName?: string },
  ): Promise<AntigravityLoginPromptView>;
  startBusinessLogin(
    profileId: string,
    options?: {
      readonly displayName?: string;
      readonly gcpProject?: string | null;
      readonly gcpLocation?: string | null;
    },
  ): Promise<AntigravityLoginPromptView>;
  saveApiKeyAccount(input: {
    readonly profileId: string;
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

const AUTH_METHODS: readonly AntigravityAccountAuthMethod[] = [
  "oauth-personal",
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
  const [busyProfileId, setBusyProfileId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [profileId, setProfileId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [authMethod, setAuthMethod] = useState<AntigravityAccountAuthMethod>("oauth-personal");
  const [apiKey, setApiKey] = useState("");
  const [gcpProject, setGcpProject] = useState("");
  const [gcpLocation, setGcpLocation] = useState("");
  const [loginPrompt, setLoginPrompt] = useState<AntigravityLoginPromptView | null>(null);
  const [loginResponse, setLoginResponse] = useState("");
  const [quotaByProfile, setQuotaByProfile] = useState<
    Readonly<Record<string, AntigravityQuotaView | { readonly error: string }>>
  >({});

  const reloadAccounts = useCallback(async () => {
    try {
      const next = await service.listAccounts();
      setAccounts(next);
    } catch (reloadError) {
      logger.error("[AntigravityAccountsSection] 加载 Antigravity 账号失败", reloadError);
      setError(
        reloadError instanceof Error ? reloadError.message : String(reloadError),
      );
    } finally {
      setLoading(false);
    }
  }, [service]);

  useEffect(() => {
    void reloadAccounts();
  }, [reloadAccounts]);

  const beginLogin = useCallback(
    async (method: "oauth-personal" | "oauth-business") => {
      const id = profileId.trim();
      if (!id) {
        setError(
          intl.formatMessage({ id: "settings.modelProvider.antigravity.profileIdRequired" }),
        );
        return;
      }
      setError(null);
      setBusyProfileId(id);
      try {
        const prompt =
          method === "oauth-personal"
            ? await service.startPersonalLogin(id, { displayName: displayName.trim() || undefined })
            : await service.startBusinessLogin(id, {
                displayName: displayName.trim() || undefined,
                gcpProject: gcpProject.trim() || null,
                gcpLocation: gcpLocation.trim() || null,
              });
        setLoginPrompt(prompt);
        setLoginResponse("");
        platform?.openExternal(prompt.authorizationUrl);
        logger.info("[AntigravityAccountsSection] 已发起 Antigravity 登录", {
          profileId: id,
          authMethod: method,
        });
      } catch (loginError) {
        logger.error("[AntigravityAccountsSection] 发起 Antigravity 登录失败", loginError);
        setError(loginError instanceof Error ? loginError.message : String(loginError));
      } finally {
        setBusyProfileId(null);
      }
    },
    [displayName, gcpLocation, gcpProject, intl, platform, profileId, service],
  );

  const addAccount = useCallback(async () => {
    if (authMethod === "oauth-personal" || authMethod === "oauth-business") {
      await beginLogin(authMethod);
      return;
    }
    const id = profileId.trim();
    if (!id) {
      setError(intl.formatMessage({ id: "settings.modelProvider.antigravity.profileIdRequired" }));
      return;
    }
    if (!apiKey.trim()) {
      setError(intl.formatMessage({ id: "settings.modelProvider.antigravity.apiKeyRequired" }));
      return;
    }
    setError(null);
    setBusyProfileId(id);
    try {
      await service.saveApiKeyAccount({
        profileId: id,
        authMethod,
        apiKey: apiKey.trim(),
        displayName: displayName.trim() || null,
        gcpProject: gcpProject.trim() || null,
        gcpLocation: gcpLocation.trim() || null,
      });
      setApiKey("");
      await reloadAccounts();
      logger.info("[AntigravityAccountsSection] 已保存 Antigravity API Key 账号", {
        profileId: id,
        authMethod,
      });
    } catch (saveError) {
      logger.error("[AntigravityAccountsSection] 保存 Antigravity 账号失败", saveError);
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusyProfileId(null);
    }
  }, [
    apiKey,
    authMethod,
    beginLogin,
    displayName,
    gcpLocation,
    gcpProject,
    intl,
    profileId,
    reloadAccounts,
    service,
  ]);

  const submitLoginResponse = useCallback(async () => {
    if (!loginPrompt?.submitResponse) return;
    setError(null);
    setBusyProfileId(loginPrompt.profileId);
    try {
      await loginPrompt.submitResponse(loginResponse);
      setLoginPrompt(null);
      setLoginResponse("");
      await reloadAccounts();
    } catch (submitError) {
      logger.error("[AntigravityAccountsSection] 提交 Antigravity 登录响应失败", submitError);
      setError(submitError instanceof Error ? submitError.message : String(submitError));
    } finally {
      setBusyProfileId(null);
    }
  }, [loginPrompt, loginResponse, reloadAccounts]);

  const waitBusinessLogin = useCallback(async () => {
    if (!loginPrompt) return;
    setError(null);
    setBusyProfileId(loginPrompt.profileId);
    try {
      await loginPrompt.waitForCompletion();
      setLoginPrompt(null);
      await reloadAccounts();
    } catch (waitError) {
      logger.error("[AntigravityAccountsSection] 等待 Antigravity 企业登录失败", waitError);
      setError(waitError instanceof Error ? waitError.message : String(waitError));
    } finally {
      setBusyProfileId(null);
    }
  }, [loginPrompt, reloadAccounts]);

  const cancelLogin = useCallback(async () => {
    if (!loginPrompt) return;
    try {
      await loginPrompt.cancel();
    } catch (cancelError) {
      logger.warn("[AntigravityAccountsSection] 取消 Antigravity 登录失败", cancelError);
    } finally {
      setLoginPrompt(null);
      setLoginResponse("");
    }
  }, [loginPrompt]);

  const refreshModels = useCallback(
    async (targetProfileId: string) => {
      setBusyProfileId(targetProfileId);
      setError(null);
      try {
        await service.refreshModels(targetProfileId);
        await reloadAccounts();
      } catch (refreshError) {
        logger.error("[AntigravityAccountsSection] 刷新 Antigravity 模型失败", refreshError);
        setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
      } finally {
        setBusyProfileId(null);
      }
    },
    [reloadAccounts, service],
  );

  const loadQuota = useCallback(
    async (targetProfileId: string) => {
      setBusyProfileId(targetProfileId);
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
        setBusyProfileId(null);
      }
    },
    [service],
  );

  const signOut = useCallback(
    async (targetProfileId: string) => {
      setBusyProfileId(targetProfileId);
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
        setBusyProfileId(null);
      }
    },
    [reloadAccounts, service],
  );

  return (
    <section className="space-y-4" data-antigravity-accounts-section="true">
      <div className="space-y-1">
        <h3 className="text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.modelProvider.antigravity.title" })}
        </h3>
        <p className="text-ui-base leading-5 text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelProvider.antigravity.description" })}
        </p>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-base text-destructive"
        >
          {error}
        </div>
      ) : null}

      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="grid gap-3 md:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.profileId" })}
            <Input
              size="lg"
              value={profileId}
              onChange={(event) => setProfileId(event.target.value)}
              placeholder="account-a"
              disabled={busyProfileId !== null}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.authMethod" })}
            <select
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-ui-base text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={authMethod}
              disabled={busyProfileId !== null}
              onChange={(event) => setAuthMethod(event.target.value as AntigravityAccountAuthMethod)}
            >
              {AUTH_METHODS.map((method) => (
                <option key={method} value={method}>
                  {intl.formatMessage({ id: AUTH_METHOD_LABEL_IDS[method] })}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.displayName" })}
            <Input
              size="lg"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              disabled={busyProfileId !== null}
            />
          </label>
          {authMethodNeedsApiKey(authMethod) ? (
            <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "settings.modelProvider.antigravity.apiKey" })}
              <Input
                size="lg"
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                disabled={busyProfileId !== null}
              />
            </label>
          ) : null}
          {authMethodNeedsGcp(authMethod) ? (
            <>
              <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "settings.modelProvider.antigravity.gcpProject" })}
                <Input
                  size="lg"
                  value={gcpProject}
                  onChange={(event) => setGcpProject(event.target.value)}
                  disabled={busyProfileId !== null}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "settings.modelProvider.antigravity.gcpLocation" })}
                <Input
                  size="lg"
                  value={gcpLocation}
                  onChange={(event) => setGcpLocation(event.target.value)}
                  disabled={busyProfileId !== null}
                />
              </label>
            </>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="lg"
            disabled={busyProfileId !== null}
            onClick={() => void addAccount()}
          >
            {busyProfileId !== null ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
            {intl.formatMessage({
              id:
                authMethod === "oauth-personal" || authMethod === "oauth-business"
                  ? "settings.modelProvider.antigravity.signIn"
                  : "settings.modelProvider.antigravity.addAccount",
            })}
          </Button>
        </div>
      </div>

      {loginPrompt ? (
        <div className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "settings.modelProvider.antigravity.loginInProgress" })}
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
            {loginPrompt.authMethod === "oauth-personal" && loginPrompt.submitResponse ? (
              <>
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
                  type="button"
                  size="lg"
                  disabled={busyProfileId !== null || !loginResponse.trim()}
                  onClick={() => void submitLoginResponse()}
                >
                  {intl.formatMessage({ id: "settings.modelProvider.antigravity.submitLogin" })}
                </Button>
              </>
            ) : (
              <span className="text-ui-base text-foreground-subtle">
                {intl.formatMessage(
                  { id: "settings.modelProvider.antigravity.businessCallback" },
                  { url: loginPrompt.callbackUrl },
                )}
              </span>
            )}
            <Button type="button" variant="ghost" size="lg" onClick={() => void cancelLogin()}>
              {intl.formatMessage({ id: "settings.modelProvider.antigravity.cancel" })}
            </Button>
          </div>
          {loginPrompt.authMethod === "oauth-business" ? (
            <Button
              type="button"
              size="lg"
              disabled={busyProfileId !== null}
              onClick={() => void waitBusinessLogin()}
            >
              {intl.formatMessage({ id: "settings.modelProvider.antigravity.finishLogin" })}
            </Button>
          ) : null}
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
            return (
              <article
                key={account.profileId}
                className="space-y-3 rounded-xl border border-border bg-card p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-ui-base font-semibold text-foreground">
                        {account.displayName?.trim() ||
                          account.accountEmail?.trim() ||
                          account.profileId}
                      </span>
                      <span className="rounded-full border border-border bg-background px-2 py-0.5 text-ui-sm text-foreground-subtle">
                        {intl.formatMessage({ id: AUTH_METHOD_LABEL_IDS[account.authMethod] })}
                      </span>
                    </div>
                    <div className="text-ui-sm text-foreground-subtle">
                      {account.profileId}
                      {account.accountEmail ? ` · ${account.accountEmail}` : ""}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyProfileId !== null}
                      onClick={() => void refreshModels(account.profileId)}
                    >
                      <RefreshCw className="size-3.5" />
                      {intl.formatMessage({ id: "settings.modelProvider.antigravity.refreshModels" })}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyProfileId !== null}
                      onClick={() => void loadQuota(account.profileId)}
                    >
                      {intl.formatMessage({ id: "settings.modelProvider.antigravity.viewQuota" })}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyProfileId !== null}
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
