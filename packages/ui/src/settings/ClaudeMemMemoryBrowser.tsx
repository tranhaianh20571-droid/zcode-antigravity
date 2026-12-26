import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from "react";
import { ChevronLeft, ChevronRight, Loader2, RefreshCw, Search, Trash2 } from "lucide-react";
import type {
  ClaudeMemObservation,
  ClaudeMemObservationLookupOptions,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
} from "@zcode/shared";
import {
  TID_CLAUDE_MEM_BACK_TO_PROJECTS,
  TID_CLAUDE_MEM_BROWSER_VIEW,
  TID_CLAUDE_MEM_CLEAR_CURRENT_PROJECT,
  TID_CLAUDE_MEM_CLEAR_PROJECT_CONFIRM,
  TID_CLAUDE_MEM_CLEAR_PROJECT_CONFIRM_ACTION,
  TID_CLAUDE_MEM_CLEAR_PROJECT_CONFIRM_CANCEL,
  TID_CLAUDE_MEM_DELETE_BUTTON,
  TID_CLAUDE_MEM_MEMORY_BROWSER,
  TID_CLAUDE_MEM_OBSERVATION_ROW,
  TID_CLAUDE_MEM_SEARCH_INPUT,
  TID_CLAUDE_MEM_TYPE_FILTER,
  TID_SETTINGS_MEMORY_REFRESH,
  testId,
} from "@zcode/shared/test-ids";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Alert, AlertDescription } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  ClaudeMemObservationDetail,
  ClaudeMemProjectList,
  ClaudeMemTypeBadge,
} from "@/settings/ClaudeMemMemoryBrowserParts.js";
import {
  CLAUDE_MEM_MEMORY_PAGE_SIZE,
  buildClaudeMemTypeFilterOptions,
  claudeMemObservationPreview,
  formatClaudeMemObservationTime,
  readClaudeMemErrorMessage,
  readClaudeMemRecordKind,
  resolveClaudeMemObservationType,
  resolveClaudeMemTypeLabelKey,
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
  readonly clearingProject?: string | null;
  readonly onSearch?: (input: ClaudeMemSearchInput) => Promise<ClaudeMemSearchResult>;
  readonly onGetObservation?: (
    id: string,
    options?: ClaudeMemObservationLookupOptions,
  ) => Promise<ClaudeMemObservation | null>;
  readonly onDeleteObservation?: (
    id: string,
    options?: ClaudeMemObservationLookupOptions,
  ) => Promise<boolean | void>;
  readonly onClearProject?: (project: string) => Promise<void> | void;
  readonly onRefresh?: () => Promise<void> | void;
}

const ALL_TYPES_VALUE = "all";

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
  clearingProject,
  onSearch,
  onGetObservation,
  onDeleteObservation,
  onClearProject,
  onRefresh,
}: ClaudeMemMemoryBrowserProps) {
  const { intl } = useOptionalZCodeIntl();
  const [query, setQuery] = useState(defaultQuery ?? initialQuery ?? "");
  const [selectedProject, setSelectedProject] = useState(defaultProject ?? "");
  const [selectedType, setSelectedType] = useState<string>(ALL_TYPES_VALUE);
  const [page, setPage] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [localObservations, setLocalObservations] = useState<readonly ClaudeMemObservation[]>(
    () => observations ?? initialObservations ?? [],
  );
  const [totalObservations, setTotalObservations] = useState(
    () => initialTotalObservations ?? (observations ?? initialObservations ?? []).length,
  );
  const [typeCounts, setTypeCounts] = useState<Readonly<Record<string, number>> | undefined>(
    undefined,
  );
  const [allTypesTotal, setAllTypesTotal] = useState<number | undefined>(undefined);
  const [browserLoading, setBrowserLoading] = useState(false);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [localClearingProject, setLocalClearingProject] = useState<string | null>(null);
  const [pendingClearProject, setPendingClearProject] = useState<string | null>(null);
  const [detailObservation, setDetailObservation] = useState<ClaudeMemObservation | null>(
    selectedObservation ?? observationDetail ?? null,
  );
  const [detailLoading, setDetailLoading] = useState(false);

  // 修复根因（spec §2.11）：旧实现用 useState(() => projects ?? []) 冻结了父组件挂载时的空数组，
  // 异步加载完成的 projects 永远不会进入浏览器。直接派生消费受控 props（兼容 initialProjects 测试桩）。
  const projectList = useMemo(
    () => projects ?? initialProjects ?? [],
    [initialProjects, projects],
  );
  const isSearching = query.trim().length > 0;
  const showProjectOverview = selectedProject === "" && !isSearching;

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
    if (!onSearch || readOnly || showProjectOverview) return;
    let cancelled = false;
    setBrowserLoading(true);
    setBrowserError(null);
    const searchInput: ClaudeMemSearchInput = {
      limit: CLAUDE_MEM_MEMORY_PAGE_SIZE,
      offset: page * CLAUDE_MEM_MEMORY_PAGE_SIZE,
      ...(query.trim() ? { query: query.trim() } : {}),
      ...(selectedProject ? { project: selectedProject } : {}),
      ...(selectedType !== ALL_TYPES_VALUE ? { type: selectedType } : {}),
    };
    void Promise.resolve(onSearch(searchInput))
      .then((result) => {
        if (cancelled) return;
        setLocalObservations([...result.observations]);
        setTotalObservations(result.total);
        setTypeCounts(result.typeCounts);
        setAllTypesTotal(result.allTypesTotal);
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
  }, [onSearch, page, query, readOnly, refreshNonce, selectedProject, selectedType, showProjectOverview]);

  const pageCount = useMemo(
    () => Math.max(1, Math.ceil(totalObservations / CLAUDE_MEM_MEMORY_PAGE_SIZE)),
    [totalObservations],
  );

  const typeFilterOptions = useMemo(() => {
    const base = buildClaudeMemTypeFilterOptions(typeCounts, allTypesTotal);
    if (
      selectedType === ALL_TYPES_VALUE ||
      base.some((option) => option.value.toLowerCase() === selectedType.toLowerCase())
    ) {
      return base;
    }
    return [...base, { value: selectedType, count: 0 }];
  }, [allTypesTotal, selectedType, typeCounts]);

  const handleQueryChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setQuery(event.target.value);
    setPage(0);
    setDetailObservation(null);
  }, []);
  const handleTypeChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    setSelectedType(event.target.value || ALL_TYPES_VALUE);
    setPage(0);
    setDetailObservation(null);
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

  const openProject = useCallback((project: string) => {
    setSelectedProject(project);
    setSelectedType(ALL_TYPES_VALUE);
    setPage(0);
    setDetailObservation(null);
    setActionError(null);
  }, []);

  const backToProjects = useCallback(() => {
    setSelectedProject("");
    setQuery("");
    setSelectedType(ALL_TYPES_VALUE);
    setPage(0);
    setDetailObservation(null);
    setActionError(null);
  }, []);

  const requestClearProject = useCallback((project: string) => {
    setActionError(null);
    setPendingClearProject(project);
  }, []);

  const confirmClearProject = useCallback(async () => {
    const project = pendingClearProject;
    setPendingClearProject(null);
    if (!project || !onClearProject) return;
    setLocalClearingProject(project);
    try {
      await onClearProject(project);
      if (selectedProject === project) {
        setSelectedProject("");
        setSelectedType(ALL_TYPES_VALUE);
        setPage(0);
        setDetailObservation(null);
      }
      setRefreshNonce((value) => value + 1);
    } catch (error) {
      const message = readClaudeMemErrorMessage(error);
      setActionError(message);
      logger.warn("[claude-mem-settings] 清理项目记忆失败", { error: message, project });
    } finally {
      setLocalClearingProject(null);
    }
  }, [onClearProject, pendingClearProject, selectedProject]);

  const handleSelectObservation = useCallback(
    async (observation: ClaudeMemObservation) => {
      setDetailObservation(observation);
      if (!onGetObservation) return;
      setDetailLoading(true);
      try {
        const detail = await onGetObservation(observation.id, {
          recordKind: readClaudeMemRecordKind(observation),
        });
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
    async (observation: ClaudeMemObservation) => {
      if (deletingKey !== null) return;
      const key = `${readClaudeMemRecordKind(observation)}:${observation.id}`;
      setActionError(null);
      setDeletingKey(key);
      try {
        const result = await onDeleteObservation?.(observation.id, {
          recordKind: readClaudeMemRecordKind(observation),
        });
        if (result === false) return;
        setLocalObservations((current) =>
          current.filter(
            (item) =>
              !(
                item.id === observation.id &&
                readClaudeMemRecordKind(item) === readClaudeMemRecordKind(observation)
              ),
          ),
        );
        setTotalObservations((current) => Math.max(0, current - 1));
        setAllTypesTotal((current) => Math.max(0, (current ?? totalObservations) - 1));
        const typeKey =
          observation.recordKind === "prompt"
            ? "prompt"
            : observation.recordKind === "summary"
              ? "summary"
              : (observation.type?.trim() || "observation");
        setTypeCounts((current) => {
          if (!current) return current;
          const next: Record<string, number> = { ...current };
          for (const candidate of Object.keys(next)) {
            if (candidate.toLowerCase() === typeKey.toLowerCase()) {
              next[candidate] = Math.max(0, (next[candidate] ?? 0) - 1);
            }
          }
          return next;
        });
        setDetailObservation((current) =>
          current &&
          current.id === observation.id &&
          readClaudeMemRecordKind(current) === readClaudeMemRecordKind(observation)
            ? null
            : current,
        );
      } catch (error) {
        const message = readClaudeMemErrorMessage(error);
        setActionError(message);
        logger.warn("[claude-mem-settings] 删除记忆失败", { error: message });
      } finally {
        setDeletingKey(null);
      }
    },
    [deletingKey, onDeleteObservation, totalObservations],
  );

  const errorMessage = actionError ?? browserError;
  const typeLabel = useCallback(
    (type: string | undefined): string => {
      const key = resolveClaudeMemTypeLabelKey(type);
      return key
        ? intl.formatMessage({ id: key })
        : (type?.trim() || intl.formatMessage({ id: "settings.memory.claudeMem.browser.type.observation" }));
    },
    [intl],
  );

  const searchInput = (
    <div className="relative min-w-40 flex-1 sm:max-w-72">
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-subtle"
        aria-hidden="true"
      />
      <Input
        type="search"
        value={query}
        onChange={handleQueryChange}
        placeholder={intl.formatMessage({ id: "settings.memory.claudeMem.browser.searchPlaceholder" })}
        className="h-8 rounded-lg pl-8"
        data-testid={TID_CLAUDE_MEM_SEARCH_INPUT}
      />
    </div>
  );
  const refreshButton = (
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
  );

  return (
    <div
      data-testid={TID_CLAUDE_MEM_MEMORY_BROWSER}
      className="space-y-3 rounded-xl border border-border bg-card p-4"
    >
      {showProjectOverview ? (
        <div data-testid={testId(TID_CLAUDE_MEM_BROWSER_VIEW, "projects")} className="space-y-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <h3 className="min-w-0 text-ui-base font-semibold text-foreground">
              {intl.formatMessage({ id: "settings.memory.claudeMem.browser.title" })}
            </h3>
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
              {searchInput}
              {refreshButton}
            </div>
          </div>
          {errorMessage ? (
            <Alert data-testid="claude-mem-browser-error">
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          ) : null}
          {projectList.length === 0 ? (
            <div className="py-6 text-center text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "settings.memory.claudeMem.browser.projectEmpty" })}
            </div>
          ) : (
            <ClaudeMemProjectList
              projects={projectList}
              clearingProject={clearingProject ?? localClearingProject}
              canClear={Boolean(onClearProject) && !readOnly}
              onOpen={openProject}
              onRequestClear={requestClearProject}
            />
          )}
        </div>
      ) : (
        <div data-testid={testId(TID_CLAUDE_MEM_BROWSER_VIEW, "detail")} className="space-y-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid={TID_CLAUDE_MEM_BACK_TO_PROJECTS}
                onClick={backToProjects}
              >
                <ChevronLeft className="size-3.5" aria-hidden="true" />
                {intl.formatMessage({ id: "settings.memory.claudeMem.browser.allProjects" })}
              </Button>
              <h3 className="min-w-0 truncate text-ui-base font-semibold text-foreground">
                {selectedProject
                  ? (projectList.find((item) => item.project === selectedProject)?.name ?? selectedProject)
                  : intl.formatMessage({ id: "settings.memory.claudeMem.browser.globalSearchTitle" })}
              </h3>
            </div>
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
              <select
                aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.browser.typeFilter" })}
                data-testid={TID_CLAUDE_MEM_TYPE_FILTER}
                value={selectedType}
                onChange={handleTypeChange}
                className="h-8 max-w-44 rounded-lg border border-input-border bg-input px-2.5 text-ui-sm text-foreground outline-none focus-visible:border-input-border-focused"
              >
                {typeFilterOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.value === ALL_TYPES_VALUE
                      ? `${intl.formatMessage({ id: "settings.memory.claudeMem.browser.allTypes" })} (${option.count})`
                      : `${typeLabel(option.value)} (${option.count})`}
                  </option>
                ))}
              </select>
              {searchInput}
              {selectedProject && onClearProject && !readOnly ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={
                    localClearingProject === selectedProject || clearingProject === selectedProject
                  }
                  data-testid={TID_CLAUDE_MEM_CLEAR_CURRENT_PROJECT}
                  onClick={() => requestClearProject(selectedProject)}
                >
                  <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />
                  {intl.formatMessage({ id: "settings.memory.claudeMem.browser.clearCurrentProject" })}
                </Button>
              ) : null}
              {refreshButton}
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
                {localObservations.map((observation) => {
                  const recordKind = readClaudeMemRecordKind(observation);
                  const rowKey = `${recordKind}:${observation.id}`;
                  const key = `${recordKind}:${observation.id}`;
                  const isDeleting = deletingKey === key;
                  return (
                    <div
                      key={rowKey}
                      data-testid={testId(TID_CLAUDE_MEM_OBSERVATION_ROW, observation.id)}
                      data-record-kind={recordKind}
                      className="flex min-w-0 items-start gap-2 px-3 py-2.5"
                    >
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        onClick={() => {
                          void handleSelectObservation(observation);
                        }}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <ClaudeMemTypeBadge observation={observation} label={typeLabel(resolveClaudeMemObservationType(observation))} />
                          <span className="min-w-0 truncate text-ui-base font-medium text-foreground">
                            {observation.title?.trim() ||
                              claudeMemObservationPreview(observation) ||
                              observation.id}
                          </span>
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
                        disabled={readOnly || deletingKey !== null}
                        aria-label={intl.formatMessage({ id: "settings.memory.claudeMem.browser.delete" })}
                        data-testid={testId(TID_CLAUDE_MEM_DELETE_BUTTON, observation.id)}
                        onClick={() => {
                          void handleDeleteObservation(observation);
                        }}
                      >
                        {isDeleting ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        )}
                      </Button>
                    </div>
                  );
                })}
              </div>
              <ClaudeMemObservationDetail
                observation={detailObservation}
                loading={detailLoading}
                typeLabel={typeLabel}
              />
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
      )}
      <AlertDialog
        open={pendingClearProject !== null}
        onOpenChange={(open) => {
          if (!open) setPendingClearProject(null);
        }}
      >
        <AlertDialogContent data-testid={TID_CLAUDE_MEM_CLEAR_PROJECT_CONFIRM}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {intl.formatMessage(
                { id: "settings.memory.claudeMem.browser.clearProjectConfirmTitle" },
                { project: pendingClearProject ?? "" },
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {intl.formatMessage({
                id: "settings.memory.claudeMem.browser.clearProjectConfirmDescription",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid={TID_CLAUDE_MEM_CLEAR_PROJECT_CONFIRM_CANCEL}>
              {intl.formatMessage({ id: "common.cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid={TID_CLAUDE_MEM_CLEAR_PROJECT_CONFIRM_ACTION}
              onClick={() => {
                void confirmClearProject();
              }}
            >
              {intl.formatMessage({ id: "settings.memory.claudeMem.browser.clearProjectConfirmAction" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
