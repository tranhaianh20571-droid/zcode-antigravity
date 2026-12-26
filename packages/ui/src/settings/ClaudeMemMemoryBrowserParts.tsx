import { Loader2, Trash2 } from "lucide-react";
import type { ClaudeMemObservation, ClaudeMemProjectSummary } from "@zcode/shared";
import {
  TID_CLAUDE_MEM_OBSERVATION_DETAIL,
  TID_CLAUDE_MEM_PROJECT_CLEAR_BUTTON,
  TID_CLAUDE_MEM_PROJECT_ROW,
  TID_CLAUDE_MEM_TYPE_BADGE,
  testId,
} from "@zcode/shared/test-ids";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  formatClaudeMemObservationTime,
  formatClaudeMemUpdatedAt,
  isClaudeMemDraftProject,
  readClaudeMemRecordKind,
  resolveClaudeMemObservationType,
  resolveClaudeMemProjectTotal,
  resolveClaudeMemTypeBadgeTone,
  type ClaudeMemTypeBadgeTone,
} from "@/settings/claudeMemSettingsTypes.js";

export const TYPE_BADGE_CLASS: Record<ClaudeMemTypeBadgeTone, string> = {
  prompt: "border-border bg-accent text-foreground",
  summary: "border-transparent bg-idle-task-surface text-idle-task",
  discovery: "border-border bg-surface text-foreground-subtle",
  bugfix: "border-transparent bg-destructive-surface text-destructive-surface-foreground",
  change: "border-transparent bg-warning-surface text-warning-surface-foreground",
  feature: "border-transparent bg-success-surface text-success-surface-foreground",
  decision: "border-border bg-secondary/60 text-foreground",
  refactor: "border-border bg-surface text-foreground-subtle",
  neutral: "border-border bg-surface text-foreground-subtle",
};

export function ClaudeMemTypeBadge({
  observation,
  label,
}: {
  readonly observation: ClaudeMemObservation;
  readonly label: string;
}) {
  const type = resolveClaudeMemObservationType(observation);
  return (
    <Badge
      variant="outline"
      data-testid={testId(
        TID_CLAUDE_MEM_TYPE_BADGE,
        `${readClaudeMemRecordKind(observation)}-${observation.id}`,
      )}
      className={`${TYPE_BADGE_CLASS[resolveClaudeMemTypeBadgeTone(type)]} border text-ui-xs`}
    >
      {label}
    </Badge>
  );
}

export function ClaudeMemProjectList({
  projects,
  clearingProject,
  canClear,
  onOpen,
  onRequestClear,
}: {
  readonly projects: readonly ClaudeMemProjectSummary[];
  readonly clearingProject: string | null;
  readonly canClear: boolean;
  readonly onOpen: (project: string) => void;
  readonly onRequestClear: (project: string) => void;
}) {
  const { intl } = useOptionalZCodeIntl();
  return (
    <div className="min-w-0 divide-y divide-border/60 overflow-hidden rounded-lg border border-border">
      {projects.map((project) => {
        const total = resolveClaudeMemProjectTotal(project);
        const isClearing = clearingProject === project.project;
        const updatedAtText = formatClaudeMemUpdatedAt(project.updatedAt);
        return (
          <div
            key={project.project}
            data-testid={testId(TID_CLAUDE_MEM_PROJECT_ROW, project.project)}
            className="flex min-w-0 items-center gap-3 px-3 py-2.5 transition-colors hover:bg-surface-hover"
          >
            <button
              type="button"
              className="min-w-0 flex-1 text-left"
              onClick={() => onOpen(project.project)}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="min-w-0 truncate text-ui-base font-medium text-foreground">
                  {project.name ?? project.project}
                </span>
                {isClaudeMemDraftProject(project.project) ? (
                  <Badge
                    variant="outline"
                    className="border-border bg-surface text-ui-xs text-foreground-subtle"
                  >
                    {intl.formatMessage({ id: "settings.memory.claudeMem.browser.draftBadge" })}
                  </Badge>
                ) : null}
              </div>
              <div className="mt-0.5 flex min-w-0 flex-wrap gap-2 text-ui-xs text-foreground-subtlest">
                <span>
                  {intl.formatMessage(
                    { id: "settings.memory.claudeMem.browser.projectBreakdown" },
                    {
                      total,
                      observations: project.observationCount,
                      summaries: project.summaryCount ?? 0,
                      prompts: project.promptCount ?? 0,
                    },
                  )}
                </span>
                {updatedAtText ? (
                  <span>
                    {intl.formatMessage(
                      { id: "settings.memory.claudeMem.browser.updatedAt" },
                      { time: updatedAtText },
                    )}
                  </span>
                ) : null}
              </div>
            </button>
            {canClear ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isClearing}
                data-testid={testId(TID_CLAUDE_MEM_PROJECT_CLEAR_BUTTON, project.project)}
                onClick={(event) => {
                  event.stopPropagation();
                  onRequestClear(project.project);
                }}
              >
                {isClearing ? (
                  <>
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                    {intl.formatMessage({ id: "settings.memory.claudeMem.browser.clearingProject" })}
                  </>
                ) : (
                  <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />
                )}
                {!isClearing
                  ? intl.formatMessage({ id: "settings.memory.claudeMem.browser.clearProject" })
                  : null}
              </Button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function ClaudeMemObservationDetail({
  observation,
  loading,
  typeLabel,
}: {
  readonly observation: ClaudeMemObservation | null;
  readonly loading: boolean;
  readonly typeLabel: (type: string | undefined) => string;
}) {
  const { intl } = useOptionalZCodeIntl();
  return (
    <div
      data-testid={TID_CLAUDE_MEM_OBSERVATION_DETAIL}
      className="min-h-32 min-w-0 rounded-lg border border-border bg-background/40 p-3"
    >
      {loading ? (
        <div className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.memory.claudeMem.browser.loading" })}
        </div>
      ) : observation ? (
        <div className="space-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <ClaudeMemTypeBadge
              observation={observation}
              label={typeLabel(resolveClaudeMemObservationType(observation))}
            />
            {observation.createdAt ? (
              <span className="text-ui-xs text-foreground-subtlest">
                {formatClaudeMemObservationTime(observation.createdAt)}
              </span>
            ) : null}
          </div>
          <div className="break-words text-ui-base font-semibold text-foreground">
            {observation.title?.trim() || observation.id}
          </div>
          <div className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">
            {observation.text || observation.content || observation.subtitle || ""}
          </div>
          {observation.facts ? (
            <div className="space-y-0.5">
              <div className="text-ui-xs font-medium text-foreground-subtlest">
                {intl.formatMessage({ id: "settings.memory.claudeMem.browser.facts" })}
              </div>
              <div className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">
                {observation.facts}
              </div>
            </div>
          ) : null}
          {observation.filesRead?.length ? (
            <div className="space-y-0.5">
              <div className="text-ui-xs font-medium text-foreground-subtlest">
                {intl.formatMessage({ id: "settings.memory.claudeMem.browser.filesRead" })}
              </div>
              <div className="break-words font-mono text-ui-xs text-foreground-subtle">
                {observation.filesRead.join(", ")}
              </div>
            </div>
          ) : null}
          {observation.filesModified?.length ? (
            <div className="space-y-0.5">
              <div className="text-ui-xs font-medium text-foreground-subtlest">
                {intl.formatMessage({ id: "settings.memory.claudeMem.browser.filesModified" })}
              </div>
              <div className="break-words font-mono text-ui-xs text-foreground-subtle">
                {observation.filesModified.join(", ")}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.memory.claudeMem.browser.selectDetail" })}
        </div>
      )}
    </div>
  );
}

