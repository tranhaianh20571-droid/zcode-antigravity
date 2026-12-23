import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Copy,
  ExternalLink,
  FileIcon,
  FilePlus2,
  FolderIcon,
  RefreshCw,
  Save,
  Trash2,
} from "lucide-react";
import type {
  EditorInfo,
  FileEntry,
  FileMediaPreview,
  OpenInEditorRemoteTarget,
} from "@zcode/shared";
import {
  TID_WORKSPACE_EXPERIMENTS_BACK,
  TID_WORKSPACE_EXPERIMENTS_COPY_PATH,
  TID_WORKSPACE_EXPERIMENTS_DELETE,
  TID_WORKSPACE_EXPERIMENTS_EDITOR,
  TID_WORKSPACE_EXPERIMENTS_ITEM,
  TID_WORKSPACE_EXPERIMENTS_NEW,
  TID_WORKSPACE_EXPERIMENTS_NEW_INPUT,
  TID_WORKSPACE_EXPERIMENTS_NEW_SAVE,
  TID_WORKSPACE_EXPERIMENTS_OPEN_EXTERNAL,
  TID_WORKSPACE_EXPERIMENTS_PANEL,
  TID_WORKSPACE_EXPERIMENTS_REFRESH,
  TID_WORKSPACE_EXPERIMENTS_ROOT,
  TID_WORKSPACE_EXPERIMENTS_SAVE,
  testId,
} from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { resolveWorkspaceFileManagerEditor } from "@/lib/workspaceEditorSelection.js";
import { logger } from "@/logger.js";

export interface WorkspaceExperimentsPanelProps {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  remoteTarget?: OpenInEditorRemoteTarget;
  availableEditors: readonly EditorInfo[];
  isRemoteWorkspaceFileTree: boolean;
  canOpenLocalFileManager: boolean;
}

interface ExperimentPreviewState {
  relativePath: string;
  path: string;
  kind: "text" | "media";
  content: string;
  draft: string;
  media?: FileMediaPreview;
}

function joinRelative(directory: string, name: string): string {
  return directory ? `${directory}/${name}` : name;
}

function parentRelative(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index >= 0 ? relativePath.slice(0, index) : "";
}

/**
 * 右侧栏「实验区」面板：浏览/预览/编辑/删除独立固定实验目录（<dataBaseDir>/.zcode/experiments/<workspace-key>/）。
 * 路径解析与 realpath 防逃逸在 Host fileService 内完成，这里只消费相对路径与受限结果。
 */
export function WorkspaceExperimentsPanel({
  workspacePath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  remoteTarget,
  availableEditors,
  isRemoteWorkspaceFileTree,
  canOpenLocalFileManager,
}: WorkspaceExperimentsPanelProps) {
  const { intl } = useZCodeIntl();
  const platform = usePlatform();
  const services = useWorkspaceServices(
    workspacePath,
    workspaceRemoteSessionId,
    workspaceIdentity,
    remoteTarget,
  );
  const fileService = services.fileService;
  const [rootPath, setRootPath] = useState<string>("");
  const [relativePath, setRelativePath] = useState<string>("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState<ExperimentPreviewState | null>(null);
  const [saving, setSaving] = useState(false);
  const [newFileName, setNewFileName] = useState<string | null>(null);

  const wslFileManagerEditor = resolveWorkspaceFileManagerEditor(
    [...availableEditors],
    remoteTarget,
  );
  const canOpenExternal =
    Boolean(wslFileManagerEditor) ||
    (canOpenLocalFileManager && !isRemoteWorkspaceFileTree) ||
    (isRemoteWorkspaceFileTree && availableEditors.length > 0);

  const loadDirectory = useCallback(
    async (targetRelativePath: string) => {
      setLoading(true);
      setErrorMessage(null);
      try {
        // 打开实验区时按需新建/复用固定目录（存在复用，不存在创建）。
        const ensured = await fileService.ensureWorkspaceExperimentsDirectory({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        });
        setRootPath(ensured.path);
        const listing = await fileService.listWorkspaceExperimentsDirectory({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(targetRelativePath ? { relativePath: targetRelativePath } : {}),
        });
        setRelativePath(listing.relativePath);
        setEntries(listing.entries);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setErrorMessage(message);
        logger.warn("[WorkspaceExperimentsPanel] 读取实验目录失败", {
          errorMessage: message,
          workspacePath,
        });
      } finally {
        setLoading(false);
      }
    },
    [fileService, workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    setPreview(null);
    setNewFileName(null);
    setRelativePath("");
    void loadDirectory("");
  }, [loadDirectory]);

  const openFile = useCallback(
    async (entry: FileEntry) => {
      const entryRelativePath = joinRelative(relativePath, entry.name);
      setErrorMessage(null);
      try {
        const slice = await fileService.readWorkspaceExperimentsFile({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          relativePath: entryRelativePath,
        });
        if (!slice.isBinary) {
          setPreview({
            content: slice.content,
            draft: slice.content,
            kind: "text",
            path: slice.path,
            relativePath: entryRelativePath,
          });
          return;
        }
        const media = await fileService.readMediaPreview({ path: entry.path });
        setPreview({
          content: "",
          draft: "",
          kind: "media",
          media,
          path: entry.path,
          relativePath: entryRelativePath,
        });
      } catch (error) {
        // 二进制/媒体扩展名优先走媒体预览；仍失败时向用户明确报错。
        try {
          const media = await fileService.readMediaPreview({ path: entry.path });
          setPreview({
            content: "",
            draft: "",
            kind: "media",
            media,
            path: entry.path,
            relativePath: entryRelativePath,
          });
        } catch {
          const message = error instanceof Error ? error.message : String(error);
          setErrorMessage(message);
        }
      }
    },
    [fileService, relativePath, workspaceIdentity, workspacePath],
  );

  const saveDraft = useCallback(async () => {
    if (!preview || preview.kind !== "text" || saving) return;
    setSaving(true);
    try {
      await fileService.writeWorkspaceExperimentsFile({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        relativePath: preview.relativePath,
        content: preview.draft,
      });
      setPreview({ ...preview, content: preview.draft });
      toast(intl.formatMessage({ id: "workspaceExperiments.saved" }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setErrorMessage(message);
    } finally {
      setSaving(false);
    }
  }, [fileService, intl, preview, saving, workspaceIdentity, workspacePath]);

  const createFile = useCallback(async () => {
    const name = newFileName?.trim() ?? "";
    if (!name) return;
    try {
      const relative = joinRelative(relativePath, name);
      await fileService.writeWorkspaceExperimentsFile({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        relativePath: relative,
        content: "",
      });
      setNewFileName(null);
      await loadDirectory(relativePath);
      const entryPath = joinRelative(rootPath, relative).replace(/\\/gu, "/");
      void openFile({ name, path: entryPath, type: "file" });
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }, [
    fileService,
    loadDirectory,
    newFileName,
    openFile,
    relativePath,
    rootPath,
    workspaceIdentity,
    workspacePath,
  ]);

  const deleteEntry = useCallback(
    async (entry: FileEntry) => {
      const entryRelativePath = joinRelative(relativePath, entry.name);
      try {
        await fileService.deleteWorkspaceExperimentsPath({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          relativePath: entryRelativePath,
        });
        if (preview?.relativePath === entryRelativePath) setPreview(null);
        await loadDirectory(relativePath);
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    },
    [
      fileService,
      loadDirectory,
      preview?.relativePath,
      relativePath,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const copyPath = useCallback(
    async (path: string) => {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
      try {
        await navigator.clipboard.writeText(path);
        toast(intl.formatMessage({ id: "workspaceExperiments.copiedPath" }));
      } catch (error) {
        logger.warn("[WorkspaceExperimentsPanel] 复制实验路径失败", {
          errorMessage: error instanceof Error ? error.message : String(error),
          path,
        });
      }
    },
    [intl],
  );

  const openExternal = useCallback(
    async (path: string, pathKind: "file" | "directory") => {
      try {
        if (wslFileManagerEditor) {
          await platform.openInEditor(wslFileManagerEditor.id, path, {
            pathKind,
            ...(remoteTarget ? { remoteTarget } : {}),
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
          });
          return;
        }
        if (isRemoteWorkspaceFileTree && remoteTarget) {
          const editor = availableEditors[0];
          if (!editor) return;
          await platform.openInEditor(editor.id, path, {
            pathKind,
            remoteTarget,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
          });
          return;
        }
        await platform.openInFileManager(path);
      } catch (error) {
        logger.warn("[WorkspaceExperimentsPanel] 外部打开实验文件失败", {
          errorMessage: error instanceof Error ? error.message : String(error),
          path,
        });
      }
    },
    [
      availableEditors,
      isRemoteWorkspaceFileTree,
      platform,
      remoteTarget,
      wslFileManagerEditor,
      workspaceIdentity,
    ],
  );

  const sortedEntries = useMemo(
    () =>
      [...entries].sort((left, right) => {
        if (left.type !== right.type) return left.type === "directory" ? -1 : 1;
        return left.name.localeCompare(right.name);
      }),
    [entries],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid={TID_WORKSPACE_EXPERIMENTS_PANEL}>
      <div className="flex shrink-0 flex-wrap items-center gap-1 px-2 pb-2">
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          data-testid={TID_WORKSPACE_EXPERIMENTS_BACK}
          aria-label={intl.formatMessage({ id: "workspaceExperiments.back" })}
          disabled={!relativePath}
          onClick={() => {
            setPreview(null);
            void loadDirectory(parentRelative(relativePath));
          }}
        >
          <ArrowLeft className="size-3.5" />
        </Button>
        <span
          className="min-w-0 flex-1 truncate px-1 text-ui-sm font-medium text-foreground-subtle"
          title={rootPath}
          data-testid={TID_WORKSPACE_EXPERIMENTS_ROOT}
        >
          {relativePath ||
            rootPath ||
            intl.formatMessage({ id: "workspaceFileTree.experiments.title" })}
        </span>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          data-testid={TID_WORKSPACE_EXPERIMENTS_NEW}
          aria-label={intl.formatMessage({ id: "workspaceExperiments.newFile" })}
          title={intl.formatMessage({ id: "workspaceExperiments.newFile" })}
          onClick={() => setNewFileName("")}
        >
          <FilePlus2 className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          data-testid={TID_WORKSPACE_EXPERIMENTS_REFRESH}
          aria-label={intl.formatMessage({ id: "workspaceFileTree.refresh" })}
          disabled={loading}
          onClick={() => void loadDirectory(relativePath)}
        >
          <RefreshCw className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          data-testid={TID_WORKSPACE_EXPERIMENTS_COPY_PATH}
          aria-label={intl.formatMessage({ id: "workspaceExperiments.copyPath" })}
          disabled={!rootPath}
          onClick={() => void copyPath(rootPath)}
        >
          <Copy className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          data-testid={TID_WORKSPACE_EXPERIMENTS_OPEN_EXTERNAL}
          aria-label={intl.formatMessage({ id: "workspaceExperiments.openExternal" })}
          disabled={!rootPath || !canOpenExternal}
          onClick={() => void openExternal(rootPath, "directory")}
        >
          <ExternalLink className="size-3.5" />
        </Button>
      </div>
      {newFileName !== null ? (
        <div className="flex shrink-0 items-center gap-1 px-2 pb-2">
          <Input
            autoFocus
            value={newFileName}
            data-testid={TID_WORKSPACE_EXPERIMENTS_NEW_INPUT}
            placeholder={intl.formatMessage({ id: "workspaceExperiments.newFilePlaceholder" })}
            onChange={(event) => setNewFileName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void createFile();
              if (event.key === "Escape") setNewFileName(null);
            }}
            className="h-7"
          />
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid={TID_WORKSPACE_EXPERIMENTS_NEW_SAVE}
            onClick={() => void createFile()}
          >
            {intl.formatMessage({ id: "common.save" })}
          </Button>
        </div>
      ) : null}
      {errorMessage ? (
        <p role="alert" className="shrink-0 px-3 pb-2 text-ui-sm text-destructive">
          {errorMessage}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto px-1">
        {sortedEntries.length === 0 && !loading ? (
          <p className="px-2 py-4 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "workspaceExperiments.empty" })}
          </p>
        ) : null}
        {sortedEntries.map((entry) => {
          const entryRelative = joinRelative(relativePath, entry.name);
          return (
            <div
              key={entry.path}
              data-testid={testId(TID_WORKSPACE_EXPERIMENTS_ITEM, entryRelative)}
              className="flex items-center gap-1 rounded-lg px-1 hover:bg-hover"
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-ui-base text-foreground"
                onClick={() => {
                  if (entry.type === "directory") {
                    setPreview(null);
                    void loadDirectory(entryRelative);
                  } else {
                    void openFile(entry);
                  }
                }}
              >
                {entry.type === "directory" ? (
                  <FolderIcon className="size-3.5 shrink-0 text-foreground-subtle" />
                ) : (
                  <FileIcon className="size-3.5 shrink-0 text-foreground-subtle" />
                )}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              </button>
              {entry.type === "file" ? (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={intl.formatMessage({ id: "workspaceExperiments.openExternal" })}
                  disabled={!canOpenExternal}
                  onClick={() => void openExternal(entry.path, "file")}
                >
                  <ExternalLink className="size-3" />
                </Button>
              ) : null}
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                data-testid={testId(TID_WORKSPACE_EXPERIMENTS_DELETE, entryRelative)}
                aria-label={intl.formatMessage(
                  { id: "workspaceExperiments.deleteFile" },
                  { name: entry.name },
                )}
                onClick={() => void deleteEntry(entry)}
              >
                <Trash2 className="size-3" />
              </Button>
            </div>
          );
        })}
      </div>
      {preview ? (
        <div className="flex min-h-0 flex-1 shrink-0 flex-col gap-2 border-t border-border px-2 py-2">
          <div className="flex shrink-0 items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-ui-sm font-medium" title={preview.path}>
              {preview.relativePath}
            </span>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={intl.formatMessage({ id: "workspaceExperiments.openExternal" })}
              disabled={!canOpenExternal}
              onClick={() => void openExternal(preview.path, "file")}
            >
              <ExternalLink className="size-3" />
            </Button>
            {preview.kind === "text" ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid={TID_WORKSPACE_EXPERIMENTS_SAVE}
                disabled={saving || preview.draft === preview.content}
                onClick={() => void saveDraft()}
              >
                <Save className="mr-1 size-3" />
                {intl.formatMessage({ id: "common.save" })}
              </Button>
            ) : null}
          </div>
          {preview.kind === "text" ? (
            <>
              {/\.(?:html?|svg)$/iu.test(preview.relativePath) ? (
                <iframe
                  title={preview.relativePath}
                  sandbox=""
                  srcDoc={preview.draft}
                  className="h-32 w-full shrink-0 rounded-lg border border-border bg-white"
                />
              ) : null}
              <Textarea
                value={preview.draft}
                data-testid={TID_WORKSPACE_EXPERIMENTS_EDITOR}
                spellCheck={false}
                onChange={(event) => {
                  // 原因：事件回调结束后 React 才执行函数式 state updater，届时合成事件
                  // 的 currentTarget 已被置空；必须先同步取出输入值再更新草稿。
                  const nextDraft = event.currentTarget.value;
                  setPreview((current) => (current ? { ...current, draft: nextDraft } : current));
                }}
                className="min-h-24 flex-1 font-mono text-ui-sm"
              />
            </>
          ) : preview.media ? (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-lg border border-border bg-surface p-2">
              <img
                src={`data:${preview.media.mediaType};base64,${preview.media.dataBase64}`}
                alt={preview.relativePath}
                className="max-h-64 max-w-full object-contain"
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
