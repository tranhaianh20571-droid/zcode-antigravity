import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from "react";
import { ChevronLeft, ChevronRight, RefreshCw, Search, Trash2 } from "lucide-react";
import type {
  ClaudeMemObservation,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
} from "@zcode/shared";
import {
  TID_CLAUDE_MEM_DELETE_BUTTON,
  TID_CLAUDE_MEM_MEMORY_BROWSER,
  TID_CLAUDE_MEM_OBSERVATION_DETAIL,
  TID_CLAUDE_MEM_OBSERVATION_ROW,
  TID_CLAUDE_MEM_SEARCH_INPUT,
  TID_SETTINGS_MEMORY_REFRESH,
  testId,
} from "@zcode/shared/test-ids";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  CLAUDE_MEM_MEMORY_PAGE_SIZE,
  claudeMemObservationPreview,
  formatClaudeMemObservationTime,
  readClaudeMemErrorMessage,
} from "@/settings/claudeMemSettingsTypes.js";

export interface ClaudeMemMemoryBrowserProps {
  readonly projects?: readonly ClaudeMemProjectSummary[];
  readonly initialProjects?: readonly ClaudeMemProjectSummary[];
  readonly observations?: readonly ClaudeMemObservation[];
  readonly initialObservations?: readonly ClaudeMemObservation[];
  readonly totalObservations?: number;
  readonly initialTotalObservations?: number;
  readonly selectedObservation?: ClaudeMemObservation | null;
  readonly observationDetail?: ClaudeMemObservation | null;
  readonly defaultQuery?: string;
  readonly initialQuery?: string;
  readonly defaultProject?: string;
  readonly readOnly?: boolean;
  readonly onSearch?: (input: ClaudeMemSearchInput) => Promise<ClaudeMemSearchResult>;
  readonly onGetObservation?: (id: string) => Promise<ClaudeMemObservation | null>;
  readonly onDeleteObservation?: (id: string) => Promise<boolean | void>;
  readonly onRefresh?: () => Promise<void> | void;
}

export function ClaudeMemMemoryBrowser({
  projects,
  initialProjects,
  observations,
  initialObservations,
  totalObservations: initialTotalObservations,
  selectedObservation,
  observationDetail,
  defaultQuery,
  initialQuery,
  defaultProject,
  readOnly,
  onSearch,
  onGetObservation,
  onDeleteObservation,
  onRefresh,
}: ClaudeMemMemoryBrowserProps) {
  const { intl } = useOptionalZCodeIntl();
  const [query, setQuery] = useState(defaultQuery ?? initialQuery ?? "");
  const [selectedProject, setSelectedProject] = useState(defaultProject ?? "");
  const [page, setPage] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [localObservations, setLocalObservations] = useState<readonly ClaudeMemObservation[]>(
    () => observations ?? initialObservations ?? [],
  );
  const [totalObservations, setTotalObservations] = useState(
    () =>
      initialTotalObservations ??
      (observations ?? initialObservations ?? []).length,
  );
  const [localProjects] = useState<readonly ClaudeMemProjectSummary[]>(
    () => projects ?? initialProjects ?? [],
  );
  const [browserLoading, setBrowserLoading] = useState(false);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [detailObservation, setDetailObservation] = useState<ClaudeMemObservation | null>(
    selectedObservation ?? observationDetail ?? null,
  );
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    const incoming = observations ?? initialObservations;
    if (!incoming) return;
    setLocalObservations(incoming);
    setTotalObservations(incoming.length);
  }, [initialObservations, observations]);

  useEffect(() => {
    const selected = selectedObservation ?? observationDetail;
    if (selected) setDetailObservation(selected);
  }, [observationDetail, selectedObservation]);

  useEffect(() => {
    if (!onSearch || readOnly) return;
    let cancelled = false;
    setBrowserLoading(true);
    setBrowserError(null);
    const searchInput: ClaudeMemSearchInput = {
      limit: CLAUDE_MEM_MEMORY_PAGE_SIZE,
      offset: page * CLAUDE_MEM_MEMORY_PAGE_SIZE,
      ...(query.trim() ? { query: query.trim() } : {}),
      ...(selectedProject ? { project: selectedProject } : {}),
    };
    void Promise.resolve(onSearch(searchInput))
      .then((result) => {
        if (cancelled) return;
        setLocalObservations([...result.observations]);
        setTotalObservations(result.total);
        setBrowserLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setBrowserLoading(false);
        const message = readClaudeMemErrorMessage(error);
        setBrowserError(message);
        logger.warn("[claude-mem-settings] 搜索记忆失败", { error: message });
      });
    return () => {
      cancelled = true;
    };
  }, [onSearch, page, query, readOnly, refreshNonce, selectedProject]);

  const pageCount = useMemo(
    () => Math.max(1, Math.ceil(totalObservations / CLAUDE_MEM_MEMORY_PAGE_SIZE)),
    [totalObservations],
  );

  const handleQueryChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setQuery(event.target.value);
    setPage(0);
  }, []);
  const handleProjectChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    setSelectedProject(event.target.value);
    setPage(0);
  }, []);
  const handleRefresh = useCallback(async () => {
    setBrowserError(null);
    try {
      await onRefresh?.();
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setBrowserError(message);
      logger.warn("[claude-mem-settings] 刷新记忆列表失败", { error: message });
    }
    setRefreshNonce((value) => value + 1);
  }, [onRefresh]);
  const handleSelectObservation = useCallback(
    async (observation: ClaudeMemObservation) => {
      setDetailObservation(observation);
      if (!onGetObservation) return;
      setDetailLoading(true);
      try {
        const detail = await onGetObservation(observation.id);
        if (detail) setDetailObservation(detail);
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setBrowserError(message);
        logger.warn("[claude-mem-settings] 读取记忆详情失败", { error: message });
      } finally {
        setDetailLoading(false);
      }
    },
    [onGetObservation],
  );
  const handleDeleteObservation = useCallback(
    async (id: string) => {
      if (deletingId !== null) return;
      setActionError(null);
      setDeletingId(id);
      try {
        const result = await onDeleteObservation?.(id);
        if (result === false) return;
        setLocalObservations((current) => current.filter((item) => item.id !== id));
        setTotalObservations((current) => Math.max(0, current - 1));
        setDetailObservation((current) => (current?.id === id ? null : current));
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setActionError(message);
        logger.warn("[claude-mem-settings] 删除记忆失败", { error: message });
      } finally {
        setDeletingId(null);
      }
    },
    [deletingId, onDeleteObservation],
  );

  const errorMessage = actionError ?? browserError;

  return (
    <div
      data-testid={TID_CLAUDE_MEM_MEMORY_BROWSER}
      className="space-y-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-base font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.memory.claudeMem.browser.title" })}
        </h3>
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
          {localProjects.length > 0 ? (
            <select
              aria-label={intl.formatMessage({
                id: "settings.memory.claudeMem.browser.projectFilter",
              })}
              data-testid="claude-mem-project-filter"
              value={selectedProject}
              onChange={handleProjectChange}
              className="h-8 max-w-48 rounded-lg border border-input-border bg-input px-2.5 text-ui-sm text-foreground outline-none focus-visible:border-input-border-focused"
            >
              <option value="">
                {intl.formatMessage({ id: "settings.memory.claudeMem.browser.allProjects" })}
              </option>
              {localProjects.map((project) => (
                <option key={project.project} value={project.project}>
                  {project.name ?? project.project}
                </option>
              ))}
            </select>
          ) : null}
          <div className="relative min-w-40 flex-1 sm:max-w-72">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtle"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={query}
              onChange={handleQueryChange}
              placeholder={intl.formatMessage({
                id: "settings.memory.claudeMem.browser.searchPlaceholder",
              })}
              className="h-8 rounded-lg pl-8"
              data-testid={TID_CLAUDE_MEM_SEARCH_INPUT}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={TID_SETTINGS_MEMORY_REFRESH}
            onClick={() => {
              void handleRefresh();
            }}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            {intl.formatMessage({ id: "settings.memory.claudeMem.browser.refresh" })}
          </Button>
        </div>
      </div>
      {errorMessage ? (
        <Alert data-testid="claude-mem-browser-error">
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}
      {browserLoading ? (
        <div className="py-6 text-center text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.memory.claudeMem.browser.loading" })}
        </div>
      ) : localObservations.length === 0 ? (
        <div className="py-6 text-center text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.memory.claudeMem.browser.empty" })}
        </div>
      ) : (
        <div className="grid min-h-0 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(260px,0.85fr)]">
          <div className="min-w-0 divide-y divide-border/60 overflow-hidden rounded-lg border border-border">
            {localObservations.map((observation) => (
              <div
                key={observation.id}
                data-testid={testId(TID_CLAUDE_MEM_OBSERVATION_ROW, observation.id)}
                className="flex min-w-0 items-start gap-2 px-3 py-2.5"
              >
                <button
                  type="button"
                  className="min-w-0 flex-1 text-left"
                  onClick={() => {
                    void handleSelectObservation(observation);
                  }}
                >
                  <div className="truncate text-ui-base font-medium text-foreground">
                    {observation.title?.trim() || claudeMemObservationPreview(observation) || observation.id}
                  </div>
                  <div className="mt-0.5 line-clamp-2 text-ui-sm text-foreground-subtle">
                    {claudeMemObservationPreview(observation)}
                  </div>
                  <div className="mt-0.5 flex min-w-0 flex-wrap gap-2 text-ui-xs text-foreground-subtlest">
                    {observation.project ? <span>{observation.project}</span> : null}
                    {observation.createdAt ? (
                      <span>{formatClaudeMemObservationTime(observation.createdAt)}</span>
                    ) : null}
                  </div>
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={readOnly || deletingId === observation.id}
                  aria-label={intl.formatMessage({
                    id: "settings.memory.claudeMem.browser.delete",
                  })}
                  data-testid={testId(TID_CLAUDE_MEM_DELETE_BUTTON, observation.id)}
                  onClick={() => {
                    void handleDeleteObservation(observation.id);
                  }}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            ))}
          </div>
          <div
            data-testid={TID_CLAUDE_MEM_OBSERVATION_DETAIL}
            className="min-h-32 min-w-0 rounded-lg border border-border bg-background/40 p-3"
          >
            {detailLoading ? (
              <div className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "settings.memory.claudeMem.browser.loading" })}
              </div>
            ) : detailObservation ? (
              <div className="space-y-2">
                <div className="text-ui-base font-semibold text-foreground">
                  {detailObservation.title?.trim() || detailObservation.id}
                </div>
                <div className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">
                  {detailObservation.text ||
                    detailObservation.content ||
                    detailObservation.subtitle ||
                    ""}
                </div>
              </div>
            ) : (
              <div className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "settings.memory.claudeMem.browser.selectDetail" })}
              </div>
            )}
          </div>
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
        <span>
          {intl.formatMessage(
            { id: "settings.memory.claudeMem.browser.count" },
            { total: totalObservations },
          )}
        </span>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={page <= 0}
            aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.browser.previous" })}
            onClick={() => setPage((current) => Math.max(0, current - 1))}
          >
            <ChevronLeft className="size-3.5" aria-hidden="true" />
          </Button>
          <span data-testid="claude-mem-page">
            {intl.formatMessage(
              { id: "settings.memory.claudeMem.browser.page" },
              { page: page + 1 },
            )}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={page + 1 >= pageCount}
            aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.browser.next" })}
            onClick={() => setPage((current) => Math.min(pageCount - 1, current + 1))}
          >
            <ChevronRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  );
}
