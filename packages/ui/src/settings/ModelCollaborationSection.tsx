import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_ENTRY_DECIDER_CONFIDENCE_THRESHOLD,
  DEFAULT_ENTRY_DECIDER_TIMEOUT_MS,
  type EntryDeciderSettings,
} from "@zcode/shared";
import {
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL_ITEM,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER_ITEM,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SAVE,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SAVE_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH,
  testId,
} from "@zcode/shared/test-ids";
import type { IServiceAccessor, ProviderSettingsView } from "@zcode/services";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsFormActions } from "@/settings/SettingsFormActions.js";
import { WorkerDefaultModelSection } from "@/settings/WorkerDefaultModelSection.js";

const UNSET_SELECT_VALUE = "__unset__";

export interface ModelCollaborationSectionProps {
  services: IServiceAccessor;
  onManageModels?: () => void;
}

interface EntryDeciderDraft {
  enabled: boolean;
  providerId: string;
  model: string;
  endpointPath: string;
  timeoutMs: string;
  confidenceThreshold: string;
}

interface ProviderOption {
  providerId: string;
  label: string;
}

function buildEntryDeciderDraft(entryDecider: EntryDeciderSettings | undefined): EntryDeciderDraft {
  return {
    enabled: entryDecider?.enabled === true,
    providerId: entryDecider?.providerId?.trim() ?? "",
    model: entryDecider?.model?.trim() ?? "",
    endpointPath: entryDecider?.endpointPath?.trim() ?? "",
    timeoutMs: String(entryDecider?.timeoutMs ?? DEFAULT_ENTRY_DECIDER_TIMEOUT_MS),
    confidenceThreshold: String(
      entryDecider?.confidenceThreshold ?? DEFAULT_ENTRY_DECIDER_CONFIDENCE_THRESHOLD,
    ),
  };
}

function extractProviderOptions(view: ProviderSettingsView | null): ProviderOption[] {
  if (!view) return [];
  return view.providers
    .filter((provider) => provider.enabled && provider.executable)
    .map((provider) => ({
      providerId: provider.providerId,
      label: provider.providerName?.trim() || provider.providerId,
    }));
}

function extractModelIds(view: ProviderSettingsView | null, providerId: string): string[] {
  if (!view || !providerId) return [];
  const provider = view.providers.find(
    (candidate) => candidate.providerId === providerId && candidate.enabled && candidate.executable,
  );
  if (!provider) return [];
  return provider.models
    .filter((model) => model.enabled && model.executable)
    .map((model) => model.modelId);
}

export type EntryDeciderEndpointValidation = { ok: true; value?: string } | { ok: false };

/**
 * 与 CLI 适配器的同源校验保持一致：只接受以 `/` 开头的同源相对路径，
 * 拒绝协议/跨域/协议相对地址、反斜杠、空白与带用户信息的地址。
 */
export function validateEntryDeciderEndpointPath(raw: string): EntryDeciderEndpointValidation {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (
    /\s/u.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.startsWith("//") ||
    !trimmed.startsWith("/") ||
    /^[a-z][a-z0-9+.-]*:/iu.test(trimmed)
  ) {
    return { ok: false };
  }
  try {
    const base = new URL("https://entry-decider.invalid");
    const resolved = new URL(trimmed, base);
    if (resolved.origin !== base.origin || resolved.username || resolved.password) {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function parseEntryDeciderTimeoutMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= 100 && value <= 30_000 ? value : null;
}

function parseEntryDeciderConfidenceThreshold(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

export function ModelCollaborationSection({
  services,
  onManageModels,
}: ModelCollaborationSectionProps) {
  const { intl } = useZCodeIntl();
  const { settings, error: settingsError, refresh, update } = useSettings({ services });
  const providerSettingsRead = useProviderSettingsServiceView(services.providerSettingsService);
  const providerSettingsView =
    providerSettingsRead.state.status === "ready" ? providerSettingsRead.state.view : null;
  const providerListLoading = providerSettingsRead.state.status === "loading";
  const providerListError =
    providerSettingsRead.state.status === "error" ? providerSettingsRead.state.error : null;

  const incomingDraft = buildEntryDeciderDraft(settings?.entryDecider);
  const incomingDraftSignature = JSON.stringify(incomingDraft);
  const [draft, setDraft] = useState<EntryDeciderDraft>(incomingDraft);
  const lastSyncedSignatureRef = useRef(incomingDraftSignature);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveErrorId, setSaveErrorId] = useState<string | null>(null);
  const [savingCancellation, setSavingCancellation] = useState(false);
  const [cancellationErrorId, setCancellationErrorId] = useState<string | null>(null);
  const [savingWorktreeIsolation, setSavingWorktreeIsolation] = useState(false);
  const [worktreeIsolationErrorId, setWorktreeIsolationErrorId] = useState<string | null>(null);

  useEffect(() => {
    if (lastSyncedSignatureRef.current === incomingDraftSignature) return;
    lastSyncedSignatureRef.current = incomingDraftSignature;
    setDraft(buildEntryDeciderDraft(settings?.entryDecider));
    setSubmitAttempted(false);
    setSaveErrorId(null);
  }, [incomingDraftSignature, settings?.entryDecider]);

  const providerOptions = useMemo(
    () => extractProviderOptions(providerSettingsView),
    [providerSettingsView],
  );
  const providerViewReady = providerSettingsView !== null;
  const providerAvailable = providerOptions.some(
    (option) => option.providerId === draft.providerId,
  );
  const providerUnavailable =
    providerViewReady && draft.providerId.length > 0 && !providerAvailable;
  const availableModelIds = useMemo(
    () => extractModelIds(providerSettingsView, draft.providerId),
    [providerSettingsView, draft.providerId],
  );
  const modelAvailable = availableModelIds.includes(draft.model);
  const modelUnavailable =
    providerViewReady && providerAvailable && draft.model.length > 0 && !modelAvailable;

  const providerSelectOptions = useMemo(() => {
    if (
      providerUnavailable &&
      !providerOptions.some((option) => option.providerId === draft.providerId)
    ) {
      return [
        {
          providerId: draft.providerId,
          label: `${draft.providerId} · ${intl.formatMessage({
            id: "settings.modelCollaboration.decider.unavailableOption",
          })}`,
        },
        ...providerOptions,
      ];
    }
    return providerOptions;
  }, [draft.providerId, intl, providerOptions, providerUnavailable]);

  const modelSelectOptions = useMemo(() => {
    const options = availableModelIds.map((modelId) => ({ modelId, available: true }));
    if (modelUnavailable && !options.some((option) => option.modelId === draft.model)) {
      return [
        {
          modelId: draft.model,
          available: false,
          label: `${draft.model} · ${intl.formatMessage({
            id: "settings.modelCollaboration.decider.unavailableOption",
          })}`,
        },
        ...options.map((option) => ({ ...option, label: option.modelId })),
      ];
    }
    if (!providerAvailable && providerUnavailable && draft.model) {
      return [
        {
          modelId: draft.model,
          available: false,
          label: `${draft.model} · ${intl.formatMessage({
            id: "settings.modelCollaboration.decider.unavailableOption",
          })}`,
        },
      ];
    }
    return options.map((option) => ({ ...option, label: option.modelId }));
  }, [
    availableModelIds,
    draft.model,
    intl,
    modelUnavailable,
    providerAvailable,
    providerUnavailable,
  ]);

  const endpointValidation = validateEntryDeciderEndpointPath(draft.endpointPath);
  const timeoutValue = parseEntryDeciderTimeoutMs(draft.timeoutMs);
  const confidenceValue = parseEntryDeciderConfidenceThreshold(draft.confidenceThreshold);
  const providerErrorId = draft.enabled
    ? !draft.providerId
      ? "settings.modelCollaboration.decider.providerRequired"
      : providerUnavailable
        ? "settings.modelCollaboration.decider.providerUnavailable"
        : null
    : null;
  const modelErrorId = draft.enabled
    ? !draft.model
      ? "settings.modelCollaboration.decider.modelRequired"
      : modelUnavailable || (providerUnavailable && draft.model.length > 0)
        ? "settings.modelCollaboration.decider.modelUnavailable"
        : null
    : null;
  const endpointErrorId = endpointValidation.ok
    ? null
    : "settings.modelCollaboration.decider.endpointPathInvalid";
  const timeoutErrorId =
    timeoutValue === null ? "settings.modelCollaboration.decider.timeoutInvalid" : null;
  const confidenceErrorId =
    confidenceValue === null ? "settings.modelCollaboration.decider.confidenceInvalid" : null;
  const showProviderError = (submitAttempted || draft.enabled) && providerErrorId !== null;
  const showModelError = (submitAttempted || draft.enabled) && modelErrorId !== null;
  const showEndpointError = submitAttempted && endpointErrorId !== null;
  const showTimeoutError = submitAttempted && timeoutErrorId !== null;
  const showConfidenceError = submitAttempted && confidenceErrorId !== null;

  const handleProviderChange = useCallback(
    (nextProviderId: string) => {
      setDraft((current) => {
        const nextModels = extractModelIds(providerSettingsView, nextProviderId);
        return {
          ...current,
          providerId: nextProviderId,
          model: nextProviderId === current.providerId ? current.model : (nextModels[0] ?? ""),
        };
      });
      setSaveErrorId(null);
    },
    [providerSettingsView],
  );

  const handleModelChange = useCallback((nextModel: string) => {
    setDraft((current) => ({ ...current, model: nextModel }));
    setSaveErrorId(null);
  }, []);

  const handleSave = useCallback(async () => {
    setSubmitAttempted(true);
    setSaveErrorId(null);
    if (
      providerErrorId ||
      modelErrorId ||
      endpointErrorId ||
      timeoutErrorId ||
      confidenceErrorId ||
      !endpointValidation.ok ||
      timeoutValue === null ||
      confidenceValue === null
    ) {
      return;
    }
    setSaving(true);
    try {
      const nextEntryDecider: EntryDeciderSettings = {
        enabled: draft.enabled,
        ...(draft.providerId.trim() ? { providerId: draft.providerId.trim() } : {}),
        ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
        timeoutMs: timeoutValue,
        confidenceThreshold: confidenceValue,
        ...(endpointValidation.value ? { endpointPath: endpointValidation.value } : {}),
      };
      await update({ entryDecider: nextEntryDecider });
    } catch (error) {
      logger.warn("[settings] 保存入口 Decider 配置失败", {
        error: error instanceof Error ? error.message : String(error),
      });
      setSaveErrorId("settings.modelCollaboration.decider.saveError");
    } finally {
      setSaving(false);
    }
  }, [
    confidenceErrorId,
    confidenceValue,
    draft,
    endpointErrorId,
    endpointValidation,
    modelErrorId,
    providerErrorId,
    timeoutErrorId,
    timeoutValue,
    update,
  ]);

  const handleCancellationChange = useCallback(
    async (enabled: boolean) => {
      setCancellationErrorId(null);
      setSavingCancellation(true);
      try {
        await update({ workerToolCancellationEnabled: enabled });
      } catch (error) {
        logger.warn("[settings] 保存长耗时工具精准取消开关失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        setCancellationErrorId("settings.modelCollaboration.workerToolCancellation.saveError");
      } finally {
        setSavingCancellation(false);
      }
    },
    [update],
  );

  const handleWorktreeIsolationChange = useCallback(
    async (enabled: boolean) => {
      setWorktreeIsolationErrorId(null);
      setSavingWorktreeIsolation(true);
      try {
        await update({ workerDefaultWorktreeIsolation: enabled });
      } catch (error) {
        logger.warn("[settings] 保存多路并发写仓默认 Worktree 隔离开关失败", {
          error: error instanceof Error ? error.message : String(error),
        });
        setWorktreeIsolationErrorId(
          "settings.modelCollaboration.workerDefaultWorktreeIsolation.saveError",
        );
      } finally {
        setSavingWorktreeIsolation(false);
      }
    },
    [update],
  );

  const label = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );

  if (settingsError && !settings) {
    return (
      <Alert>
        <AlertDescription>{label("settings.modelCollaboration.loadFailed")}</AlertDescription>
        <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
          {label("common.retry")}
        </Button>
      </Alert>
    );
  }
  if (!settings) {
    return <p className="text-ui-sm text-foreground-subtle">{label("common.loading")}</p>;
  }

  const providerSelectValue = draft.providerId || UNSET_SELECT_VALUE;
  const modelSelectValue = draft.model || UNSET_SELECT_VALUE;
  const providerLabel = label("settings.modelCollaboration.decider.providerLabel");
  const modelLabel = label("settings.modelCollaboration.decider.modelLabel");
  const endpointLabel = label("settings.modelCollaboration.decider.endpointPathLabel");
  const timeoutLabel = label("settings.modelCollaboration.decider.timeoutLabel");
  const confidenceLabel = label("settings.modelCollaboration.decider.confidenceLabel");
  const cancellationEnabled = settings.workerToolCancellationEnabled === true;
  const worktreeIsolationEnabled = settings.workerDefaultWorktreeIsolation === true;

  return (
    <div className="space-y-6" data-testid="settings-model-collaboration-section">
      <section className="space-y-3">
        <div className="space-y-1">
          <h3 className="text-ui-lg font-semibold text-foreground">
            {label("settings.modelCollaboration.decider.title")}
          </h3>
          <p className="max-w-3xl text-ui-base leading-6 text-foreground-subtle">
            {label("settings.modelCollaboration.decider.description")}
          </p>
        </div>
        <SettingsGroupCard>
          <SettingsRow
            searchId="settings.modelCollaboration.decider.enabled"
            controlLayout="wide"
            label={label("settings.modelCollaboration.decider.enabled")}
            description={label("settings.modelCollaboration.decider.enabledDescription")}
            control={
              <Switch
                data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH}
                aria-label={label("settings.modelCollaboration.decider.enabled")}
                checked={draft.enabled}
                disabled={saving}
                onCheckedChange={(enabled) => {
                  setDraft((current) => ({ ...current, enabled }));
                  setSaveErrorId(null);
                }}
              />
            }
          />
          <div className="space-y-4 border-t border-border px-4 py-4">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER}
                    className="text-ui-sm font-medium text-foreground-subtle"
                  >
                    {providerLabel}
                  </label>
                  {onManageModels ? (
                    <Button type="button" variant="ghost" size="sm" onClick={onManageModels}>
                      {label("chat.toolbar.model.manageModels")}
                    </Button>
                  ) : null}
                </div>
                <Select
                  value={providerSelectValue}
                  onValueChange={handleProviderChange}
                  disabled={saving || providerListLoading}
                >
                  <SelectTrigger
                    id={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER}
                    data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER}
                    data-current-value={draft.providerId}
                    size="lg"
                    className="w-full min-w-0 justify-between"
                    aria-label={providerLabel}
                    aria-invalid={showProviderError || undefined}
                  >
                    <SelectValue
                      placeholder={label("settings.modelCollaboration.decider.providerPlaceholder")}
                    />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    align="start"
                    sideOffset={4}
                    className="w-(--radix-select-trigger-width)"
                  >
                    {draft.providerId ? null : (
                      <SelectItem value={UNSET_SELECT_VALUE} disabled>
                        {label("settings.modelCollaboration.decider.providerPlaceholder")}
                      </SelectItem>
                    )}
                    {providerSelectOptions.map((option) => (
                      <SelectItem
                        key={option.providerId}
                        value={option.providerId}
                        data-testid={testId(
                          TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER_ITEM,
                          option.providerId,
                        )}
                      >
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {providerListError ? (
                  <div className="flex flex-wrap items-center gap-2 text-ui-sm text-destructive">
                    <span>{label("settings.modelCollaboration.decider.providerLoadFailed")}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={providerSettingsRead.reload}
                    >
                      {label("common.retry")}
                    </Button>
                  </div>
                ) : providerViewReady && providerOptions.length === 0 ? (
                  <p className="text-ui-sm leading-5 text-foreground-subtlest">
                    {label("settings.modelCollaboration.decider.noProviders")}
                  </p>
                ) : null}
                {showProviderError ? (
                  <p
                    role="alert"
                    data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER_ERROR}
                    className="text-ui-sm text-destructive"
                  >
                    {label(providerErrorId!)}
                  </p>
                ) : null}
              </div>
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL}
                  className="block text-ui-sm font-medium text-foreground-subtle"
                >
                  {modelLabel}
                </label>
                <Select
                  value={modelSelectValue}
                  onValueChange={handleModelChange}
                  disabled={
                    saving ||
                    providerListLoading ||
                    !draft.providerId ||
                    !providerAvailable ||
                    modelSelectOptions.length === 0
                  }
                >
                  <SelectTrigger
                    id={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL}
                    data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL}
                    data-current-value={draft.model}
                    size="lg"
                    className="w-full min-w-0 justify-between"
                    aria-label={modelLabel}
                    aria-invalid={showModelError || undefined}
                  >
                    <SelectValue
                      placeholder={label("settings.modelCollaboration.decider.modelPlaceholder")}
                    />
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    align="start"
                    sideOffset={4}
                    className="w-(--radix-select-trigger-width)"
                  >
                    {draft.model ? null : (
                      <SelectItem value={UNSET_SELECT_VALUE} disabled>
                        {label("settings.modelCollaboration.decider.modelPlaceholder")}
                      </SelectItem>
                    )}
                    {modelSelectOptions.map((option) => (
                      <SelectItem
                        key={option.modelId}
                        value={option.modelId}
                        disabled={!option.available}
                        data-testid={testId(
                          TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL_ITEM,
                          option.modelId,
                        )}
                      >
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {providerViewReady &&
                providerAvailable &&
                availableModelIds.length === 0 &&
                draft.providerId ? (
                  <p className="text-ui-sm leading-5 text-foreground-subtlest">
                    {label("settings.modelCollaboration.decider.noModels")}
                  </p>
                ) : null}
                {showModelError ? (
                  <p
                    role="alert"
                    data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL_ERROR}
                    className="text-ui-sm text-destructive"
                  >
                    {label(modelErrorId!)}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT}
                className="block text-ui-sm font-medium text-foreground-subtle"
              >
                {endpointLabel}
              </label>
              <Input
                id={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT}
                data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT}
                size="lg"
                value={draft.endpointPath}
                spellCheck={false}
                aria-invalid={showEndpointError || undefined}
                placeholder={label("settings.modelCollaboration.decider.endpointPathPlaceholder")}
                className="w-full font-mono compact-web:text-mobile-input-safe"
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setDraft((current) => ({ ...current, endpointPath: value }));
                  setSaveErrorId(null);
                }}
              />
              <p className="text-ui-sm leading-5 text-foreground-subtlest">
                {label("settings.modelCollaboration.decider.endpointPathDescription")}
              </p>
              {showEndpointError ? (
                <p
                  role="alert"
                  data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT_ERROR}
                  className="text-ui-sm text-destructive"
                >
                  {label(endpointErrorId!)}
                </p>
              ) : null}
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT}
                  className="block text-ui-sm font-medium text-foreground-subtle"
                >
                  {timeoutLabel}
                </label>
                <Input
                  id={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT}
                  data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT}
                  size="lg"
                  inputMode="numeric"
                  value={draft.timeoutMs}
                  spellCheck={false}
                  aria-invalid={showTimeoutError || undefined}
                  placeholder={String(DEFAULT_ENTRY_DECIDER_TIMEOUT_MS)}
                  className="w-full tabular-nums compact-web:text-mobile-input-safe"
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setDraft((current) => ({ ...current, timeoutMs: value }));
                    setSaveErrorId(null);
                  }}
                />
                <p className="text-ui-sm leading-5 text-foreground-subtlest">
                  {label("settings.modelCollaboration.decider.timeoutDescription")}
                </p>
                {showTimeoutError ? (
                  <p
                    role="alert"
                    data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT_ERROR}
                    className="text-ui-sm text-destructive"
                  >
                    {label(timeoutErrorId!)}
                  </p>
                ) : null}
              </div>
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE}
                  className="block text-ui-sm font-medium text-foreground-subtle"
                >
                  {confidenceLabel}
                </label>
                <Input
                  id={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE}
                  data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE}
                  size="lg"
                  inputMode="decimal"
                  value={draft.confidenceThreshold}
                  spellCheck={false}
                  aria-invalid={showConfidenceError || undefined}
                  placeholder={String(DEFAULT_ENTRY_DECIDER_CONFIDENCE_THRESHOLD)}
                  className="w-full tabular-nums compact-web:text-mobile-input-safe"
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setDraft((current) => ({ ...current, confidenceThreshold: value }));
                    setSaveErrorId(null);
                  }}
                />
                <p className="text-ui-sm leading-5 text-foreground-subtlest">
                  {label("settings.modelCollaboration.decider.confidenceDescription")}
                </p>
                {showConfidenceError ? (
                  <p
                    role="alert"
                    data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE_ERROR}
                    className="text-ui-sm text-destructive"
                  >
                    {label(confidenceErrorId!)}
                  </p>
                ) : null}
              </div>
            </div>

            <ul className="space-y-1 text-ui-sm leading-5 text-foreground-subtle">
              <li>{label("settings.modelCollaboration.decider.fallbackNote")}</li>
              <li>{label("settings.modelCollaboration.decider.sessionNote")}</li>
              <li>{label("settings.modelCollaboration.decider.credentialsNote")}</li>
            </ul>

            {saveErrorId ? (
              <Alert
                variant="destructive"
                data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SAVE_ERROR}
              >
                <AlertDescription>{label(saveErrorId)}</AlertDescription>
              </Alert>
            ) : null}

            <SettingsFormActions>
              <Button
                type="button"
                variant="default"
                size="lg"
                data-testid={TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SAVE}
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving ? label("common.saving") : label("common.save")}
              </Button>
            </SettingsFormActions>
          </div>
        </SettingsGroupCard>
      </section>

      <WorkerDefaultModelSection services={services} />

      <section className="space-y-3">
        <div className="space-y-1">
          <h3 className="text-ui-lg font-semibold text-foreground">
            {label("settings.modelCollaboration.workerToolCancellation.title")}
          </h3>
        </div>
        <SettingsGroupCard>
          <SettingsRow
            searchId="settings.modelCollaboration.workerToolCancellation.enabled"
            controlLayout="wide"
            label={label("settings.modelCollaboration.workerToolCancellation.enabled")}
            description={label(
              "settings.modelCollaboration.workerToolCancellation.enabledDescription",
            )}
            control={
              <Switch
                data-testid={TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH}
                aria-label={label("settings.modelCollaboration.workerToolCancellation.enabled")}
                checked={cancellationEnabled}
                disabled={savingCancellation}
                onCheckedChange={(enabled) => void handleCancellationChange(enabled)}
              />
            }
          />
          {cancellationErrorId ? (
            <div className="border-t border-border px-4 py-3">
              <Alert variant="destructive">
                <AlertDescription
                  data-testid={TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_ERROR}
                >
                  {label(cancellationErrorId)}
                </AlertDescription>
              </Alert>
            </div>
          ) : null}
        </SettingsGroupCard>
      </section>

      <section className="space-y-3">
        <div className="space-y-1">
          <h3 className="text-ui-lg font-semibold text-foreground">
            {label("settings.modelCollaboration.workerDefaultWorktreeIsolation.title")}
          </h3>
        </div>
        <SettingsGroupCard>
          <SettingsRow
            searchId="settings.modelCollaboration.workerDefaultWorktreeIsolation.enabled"
            controlLayout="wide"
            label={label("settings.modelCollaboration.workerDefaultWorktreeIsolation.enabled")}
            description={label(
              "settings.modelCollaboration.workerDefaultWorktreeIsolation.enabledDescription",
            )}
            control={
              <Switch
                data-testid="settings-model-collaboration-worker-default-worktree-isolation-switch"
                aria-label={label(
                  "settings.modelCollaboration.workerDefaultWorktreeIsolation.enabled",
                )}
                checked={worktreeIsolationEnabled}
                disabled={savingWorktreeIsolation}
                onCheckedChange={(enabled) => void handleWorktreeIsolationChange(enabled)}
              />
            }
          />
          {worktreeIsolationErrorId ? (
            <div className="border-t border-border px-4 py-3">
              <Alert variant="destructive">
                <AlertDescription data-testid="settings-model-collaboration-worker-default-worktree-isolation-error">
                  {label(worktreeIsolationErrorId)}
                </AlertDescription>
              </Alert>
            </div>
          ) : null}
        </SettingsGroupCard>
      </section>
    </div>
  );
}
