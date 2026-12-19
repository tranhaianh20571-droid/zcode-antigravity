import { stat } from "node:fs/promises";
import { isAbsolute, win32 } from "node:path";
import type { FileApplicationInfo, FileApplicationTarget } from "@zcode/shared";
import type {
  FileApplicationNativeAdapter,
  FileOpenAppsContract,
  NativeFileApplication,
} from "./contract.js";
import { applicationId, applicationIdentity, deduplicateApplications } from "./applications.js";
import {
  isExecutableFilePath,
  isScriptRunnerApplication,
  type ConfirmExecutableFileOpen,
} from "./executableOpenGuard.js";
import { createNativeApplicationAdapter } from "./native.js";
import {
  normalizeWindowsMatchPath,
  orderWindowsApplications,
  WindowsApplicationCache,
  WindowsMruStore,
  windowsExtensionKey,
} from "./windows-cache.js";

export {
  createExecutableFileOpenConfirmer,
  isExecutableFilePath,
  type ConfirmExecutableFileOpen,
} from "./executableOpenGuard.js";

interface Options {
  /** 启动会执行文件的组合（可执行类后缀或脚本类应用）前的用户确认。 */
  confirmExecutableOpen: ConfirmExecutableFileOpen;
  adapter?: FileApplicationNativeAdapter;
  getIcon?: (id: string, path: string) => Promise<string | null>;
  logger?: { warn: (...args: unknown[]) => void };
  /** Windows：由组合根注入的当前进程规范可执行路径（过滤 ZCode 自身候选）。 */
  currentExecutablePath?: string;
  /** Windows：由组合根注入的本机已安装代码编辑器规范可执行路径集合。 */
  editorExecutablePaths?: readonly string[];
  /** Windows：MRU 持久化文件路径（ZCode 数据目录下）。 */
  mruFilePath?: string;
}

export function createFileApplicationService(options: Options): FileOpenAppsContract {
  const platform = process.platform;
  const isWindows = platform === "win32";
  const adapter = options.adapter ?? createNativeApplicationAdapter();
  const windowsMru = isWindows ? new WindowsMruStore(options.mruFilePath) : undefined;
  const windowsCache = isWindows
    ? new WindowsApplicationCache((path, skipIconIdentities) =>
        adapter.query(path, { includeIcons: true, skipIconIdentities }),
      )
    : undefined;
  const currentExecutablePath = isWindows
    ? normalizeWindowsMatchPath(options.currentExecutablePath ?? process.execPath)
    : "";
  const editorExecutablePaths = new Set(
    (options.editorExecutablePaths ?? [])
      .map(normalizeWindowsMatchPath)
      .filter((path) => path.length > 0),
  );

  async function validTarget(target: FileApplicationTarget): Promise<boolean> {
    // 同名远端路径即便恰好在本机存在，也不属于本机文件。IPC 入口不信任 renderer 的 pathKind。
    if (
      !target ||
      typeof target.path !== "string" ||
      target.path.includes("\0") ||
      target.pathKind !== "file" ||
      target.remoteTarget ||
      target.workspaceIdentity?.trim() ||
      !(platform === "win32" ? win32.isAbsolute(target.path) : isAbsolute(target.path))
    )
      return false;
    return (await stat(target.path).catch(() => null))?.isFile() === true;
  }

  async function query(
    target: FileApplicationTarget,
    includeIcons = true,
  ): Promise<NativeFileApplication[]> {
    return deduplicateApplications(await adapter.query(target.path, { includeIcons }));
  }

  async function queryWindows(target: FileApplicationTarget): Promise<NativeFileApplication[]> {
    const applications = await windowsCache!.query(target.path);
    const mruIdentity = await windowsMru!.get(windowsExtensionKey(target.path));
    return orderWindowsApplications(applications, {
      mruIdentity,
      currentExecutablePath,
      editorExecutablePaths,
    });
  }

  function invalidateWindowsExtension(path: string) {
    if (isWindows) windowsCache?.invalidate(path);
  }

  async function recordWindowsMru(path: string, identity: string | undefined) {
    if (!isWindows || !windowsMru || !identity) return;
    await windowsMru.record(windowsExtensionKey(path), identity).catch(() => {});
  }

  return {
    async getFileApplications(target) {
      try {
        if (!(await validTarget(target))) return [];
        const applications = isWindows ? await queryWindows(target) : await query(target);
        return Promise.all(
          applications.map(async (application): Promise<FileApplicationInfo> => {
            const id = applicationId(application);
            const iconDataUrl =
              application.iconDataUrl !== undefined
                ? application.iconDataUrl
                : application.iconPath
                  ? await options.getIcon?.(id, application.iconPath).catch(() => null)
                  : null;
            return {
              id,
              name: application.name,
              isDefault: application.isDefault === true,
              ...(iconDataUrl ? { iconDataUrl } : {}),
            };
          }),
        );
      } catch (error) {
        options.logger?.warn("[file-apps] 查询系统关联失败", { error: String(error) });
        return [];
      }
    },
    async openFileWithApplication(id, target) {
      try {
        if (typeof id !== "string" || !(await validTarget(target)))
          return { success: false, error: "unsupported_file_target" };
        if (isWindows && adapter.openById) {
          // Windows 单进程打开：main 先完成纯 Node 目标/可执行类后缀确认，再只启动 1 次 helper。
          if (
            (await isExecutableFilePath(target.path)) &&
            !(await options.confirmExecutableOpen(target.path))
          )
            return { success: true, cancelled: true };
          const result = await adapter.openById(id, target.path);
          if (!result.available) {
            invalidateWindowsExtension(target.path);
            return { success: false, error: "application_not_available" };
          }
          await recordWindowsMru(target.path, result.identity);
          return { success: true };
        }
        // 打开只需重查身份；不要把图标解码的耗时和失败引入实际启动链路。
        const application = (await query(target, false)).find((item) => applicationId(item) === id);
        if (!application) {
          invalidateWindowsExtension(target.path);
          return { success: false, error: "application_not_available" };
        }
        // 「在 终端 中打开」会执行文件内容，与后缀无关；可执行类后缀交给任何应用都需确认。取消不是失败。
        if (
          (isScriptRunnerApplication(application.identity) ||
            (await isExecutableFilePath(target.path))) &&
          !(await options.confirmExecutableOpen(target.path))
        )
          return { success: true, cancelled: true };
        await adapter.open(application, target.path);
        if (isWindows) await recordWindowsMru(target.path, applicationIdentity(application));
        return { success: true };
      } catch (error) {
        options.logger?.warn("[file-apps] 系统应用打开失败", { error: String(error) });
        return { success: false, error: "application_open_failed" };
      }
    },
  };
}
