import type { FileApplicationInfo, FileApplicationTarget } from "@zcode/shared";

/** 系统关联的真实身份不跨 IPC，只将其摘要给 renderer。 */
export interface NativeFileApplication {
  key: string;
  name: string;
  isDefault: boolean;
  iconPath?: string | null;
  /** Windows 原生资源已尝试提取；null 表示失败，不回退到普通 exe 文件图标。 */
  iconDataUrl?: string | null;
  iconIndex?: number;
  iconLocationHresult?: number;
  /** Windows 套件身份、格式 handler 身份与图标资源身份分别保留。 */
  appId?: string | null;
  progId?: string | null;
  iconIdentity?: string | null;
  suiteIconPath?: string | null;
  suiteIconDataUrl?: string | null;
  /** Windows 查询补充的只读可执行路径，仅用于排序匹配；不改变 key、identity 或启动方式。 */
  executablePath?: string | null;
  /** bundle/package/desktop 身份；同一应用的安装副本共享，不能用显示名替代。 */
  identity?: string;
  /** 系统提供的版本，仅用于同身份、非默认副本的确定性选择。 */
  version?: string;
  /** Linux 缺少 GIO 时，只保留能通过系统默认启动器确认打开的项。 */
  launchKind?: "system-default";
}

export interface FileApplicationQueryOptions {
  includeIcons?: boolean;
  /** Windows helper 跳过这些图标身份对应的 GDI+/PNG 解码；主进程会用图标缓存补齐。 */
  skipIconIdentities?: readonly string[];
}

export interface FileApplicationOpenResult {
  /** false 表示重新枚举后目标应用已不可用（application_not_available）。 */
  available: boolean;
  /** 目标应用稳定身份；用于打开成功后记录 MRU。 */
  identity?: string;
}

export interface FileApplicationNativeAdapter {
  query(path: string, options?: FileApplicationQueryOptions): Promise<NativeFileApplication[]>;
  open(application: NativeFileApplication, path: string): Promise<void>;
  /**
   * Windows 单进程打开：重新枚举关联并按与查询一致的稳定身份/去重/公开 ID 规则定位后启动。
   * 可选；macOS/Linux、注入的测试适配器与 helper 缺失时的 PowerShell 降级保持 query -> open。
   */
  openById?(applicationId: string, path: string): Promise<FileApplicationOpenResult>;
}

export interface FileOpenAppsContract {
  /**
   * 本机真实文件以外、系统失败均返回空数组。
   * Windows 使用有界扩展名/图标缓存与持久化 MRU 排序；其他平台每次查询。
   */
  getFileApplications(target: FileApplicationTarget): Promise<FileApplicationInfo[]>;
  /**
   * 重新验证目标与本机文件身份；不会执行 renderer 提供的路径/命令作为应用。
   * 会执行文件的组合先经用户确认；用户取消返回 `{ success: true, cancelled: true }`。
   */
  openFileWithApplication(
    applicationId: string,
    target: FileApplicationTarget,
  ): Promise<{ success: boolean; error?: string; cancelled?: boolean }>;
}
