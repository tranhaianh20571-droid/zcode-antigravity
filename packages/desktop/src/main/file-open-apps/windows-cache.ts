import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, win32 } from "node:path";
import type { NativeFileApplication } from "./contract.js";
import { applicationIdentity, deduplicateApplications } from "./applications.js";

export const WINDOWS_QUERY_HARD_TTL_MS = 5 * 60 * 1000;
export const WINDOWS_QUERY_SOFT_TTL_MS = 30 * 1000;
export const WINDOWS_EXTENSION_CACHE_MAX_ENTRIES = 128;
export const WINDOWS_ICON_CACHE_MAX_ENTRIES = 256;
export const WINDOWS_MRU_MAX_EXTENSIONS = 64;

/** Windows 关联按扩展名查询；无后缀文件按文件名区分。 */
export function windowsExtensionKey(path: string): string {
  const name = win32.basename(win32.normalize(path)).normalize("NFKC").trim().toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : `name:${name}`;
}

const iconCacheKey = (identity: string) => identity.trim().toLowerCase();

/** 跨扩展名共享已校验 PNG 图标；有界 LRU。 */
export class WindowsIconCache {
  private entries = new Map<string, string>();

  get(identity: string): string | undefined {
    const key = iconCacheKey(identity);
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(identity: string, iconDataUrl: string): void {
    const key = iconCacheKey(identity);
    this.entries.delete(key);
    this.entries.set(key, iconDataUrl);
    while (this.entries.size > WINDOWS_ICON_CACHE_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  clear(): void {
    this.entries.clear();
  }
}

export type WindowsApplicationLoader = (
  path: string,
  skipIconIdentities: readonly string[],
) => Promise<NativeFileApplication[]>;

interface ExtensionCacheEntry {
  applications: NativeFileApplication[];
  at: number;
}

/**
 * 扩展名级缓存：硬 TTL 5 分钟、软阈值 30 秒后台静默 SWR、空结果不缓存、
 * 128 项 LRU 与按扩展名单飞并发合并。图标身份缓存跨扩展名共享。
 */
export class WindowsApplicationCache {
  private entries = new Map<string, ExtensionCacheEntry>();
  private inFlight = new Map<string, Promise<NativeFileApplication[]>>();
  readonly icons = new WindowsIconCache();

  constructor(
    private readonly load: WindowsApplicationLoader,
    private readonly now: () => number = Date.now,
  ) {}

  async query(path: string): Promise<NativeFileApplication[]> {
    const key = windowsExtensionKey(path);
    const entry = this.entries.get(key);
    if (entry) {
      const age = this.now() - entry.at;
      if (age <= WINDOWS_QUERY_HARD_TTL_MS) {
        // 触摸 LRU 顺序，但保留原始时间戳用于 SWR 判定。
        this.entries.delete(key);
        this.entries.set(key, entry);
        if (age >= WINDOWS_QUERY_SOFT_TTL_MS) void this.refresh(key, path);
        return entry.applications;
      }
      this.entries.delete(key);
    }
    return this.fetchAndStore(key, path);
  }

  invalidate(path: string): void {
    this.entries.delete(windowsExtensionKey(path));
  }

  private refresh(key: string, path: string): void {
    void this.fetchAndStore(key, path).catch(() => {
      // 后台静默刷新失败保留旧缓存，不阻断当前菜单。
    });
  }

  private fetchAndStore(key: string, path: string): Promise<NativeFileApplication[]> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const pending = (async () => {
      const applications = await this.loadWithIcons(path);
      if (applications.length === 0) {
        this.entries.delete(key);
        return applications;
      }
      this.entries.delete(key);
      this.entries.set(key, { applications, at: this.now() });
      while (this.entries.size > WINDOWS_EXTENSION_CACHE_MAX_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
      return applications;
    })();
    this.inFlight.set(key, pending);
    const clear = () => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    };
    pending.then(clear, clear);
    return pending;
  }

  private async loadWithIcons(path: string): Promise<NativeFileApplication[]> {
    const raw = await this.load(path, this.icons.keys());
    const withIcons = raw.map((application) => {
      const identity = application.iconIdentity;
      if (!identity) return application;
      if (application.iconDataUrl) {
        this.icons.set(identity, application.iconDataUrl);
        return application;
      }
      const cached = this.icons.get(identity);
      return cached ? { ...application, iconDataUrl: cached } : application;
    });
    return deduplicateApplications(withIcons);
  }
}

interface PersistedMruEntry {
  extension?: unknown;
  application?: unknown;
}

/** 按扩展名持久化最近使用应用；异步读取、原子写入、损坏静默容错。 */
export class WindowsMruStore {
  private entries = new Map<string, string>();
  private loaded: Promise<void> | undefined;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath?: string) {}

  ensureLoaded(): Promise<void> {
    this.loaded ??= this.load();
    return this.loaded;
  }

  async get(extensionKey: string): Promise<string | undefined> {
    await this.ensureLoaded();
    return this.entries.get(extensionKey);
  }

  async record(extensionKey: string, identity: string): Promise<void> {
    if (!extensionKey || !identity) return;
    await this.ensureLoaded();
    this.entries.delete(extensionKey);
    this.entries.set(extensionKey, identity);
    while (this.entries.size > WINDOWS_MRU_MAX_EXTENSIONS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    await this.scheduleWrite();
  }

  private async load(): Promise<void> {
    if (!this.filePath) return;
    try {
      const text = await readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const entries = (parsed as { entries?: unknown }).entries;
      if (!Array.isArray(entries)) return;
      // 文件按最近使用在前保存；转成 Map 的旧到新插入顺序。
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const item = entries[index] as PersistedMruEntry | null;
        const extension = typeof item?.extension === "string" ? item.extension.trim() : "";
        const application = typeof item?.application === "string" ? item.application.trim() : "";
        if (!extension || !application) continue;
        this.entries.delete(extension);
        this.entries.set(extension, application);
      }
      while (this.entries.size > WINDOWS_MRU_MAX_EXTENSIONS) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    } catch {
      // 文件不存在、损坏或无权限都退回空 MRU，不阻断菜单。
    }
  }

  private scheduleWrite(): Promise<void> {
    if (!this.filePath) return Promise.resolve();
    const filePath = this.filePath;
    const run = this.writeChain.then(() => this.writeSnapshot(filePath));
    this.writeChain = run.catch(() => {
      // 原子写入失败静默，内存 MRU 仍然立即生效且不阻断打开流程。
    });
    return this.writeChain;
  }

  private async writeSnapshot(filePath: string): Promise<void> {
    const entries = [...this.entries.entries()]
      .reverse()
      .map(([extension, application]) => ({ extension, application }));
    const payload = JSON.stringify({ version: 1, entries });
    const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(temporary, payload, "utf8");
      await rename(temporary, filePath);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
}

/** 仅匹配规范化 Windows 绝对路径；裸名称或非路径资源不参与匹配。 */
export function normalizeWindowsMatchPath(value: string | null | undefined): string {
  const trimmed = value?.trim().replace(/^"(.*)"$/, "$1") ?? "";
  if (!trimmed || !/^[A-Za-z]:[\\/]|^\\\\/.test(trimmed)) return "";
  return win32.normalize(trimmed).toLowerCase();
}

function matchPathsOf(application: NativeFileApplication): string[] {
  const paths = [
    normalizeWindowsMatchPath(application.key),
    normalizeWindowsMatchPath(application.executablePath),
    normalizeWindowsMatchPath(application.iconPath),
  ];
  return paths.filter((path): path is string => path.length > 0);
}

export interface WindowsApplicationOrdering {
  mruIdentity?: string;
  currentExecutablePath?: string;
  editorExecutablePaths?: ReadonlySet<string>;
}

/**
 * 最终顺序：isDefault > 本扩展名 MRU（非默认）> 命中的已装代码编辑器 > 原始枚举顺序。
 * 命中当前进程路径的候选会被过滤，避免 ZCode 中右键再出现自己。
 */
export function orderWindowsApplications(
  applications: readonly NativeFileApplication[],
  ordering: WindowsApplicationOrdering,
): NativeFileApplication[] {
  const currentExecutable = normalizeWindowsMatchPath(ordering.currentExecutablePath);
  const editorPaths = ordering.editorExecutablePaths ?? new Set<string>();
  const decorated = applications
    .filter((application) => {
      if (!currentExecutable) return true;
      return !matchPathsOf(application).includes(currentExecutable);
    })
    .map((application, index) => ({
      application,
      index,
      isMru:
        Boolean(ordering.mruIdentity) &&
        !application.isDefault &&
        applicationIdentity(application) === ordering.mruIdentity,
      isEditor: matchPathsOf(application).some((path) => editorPaths.has(path)),
    }));
  decorated.sort(
    (left, right) =>
      Number(right.application.isDefault) - Number(left.application.isDefault) ||
      Number(right.isMru) - Number(left.isMru) ||
      Number(right.isEditor) - Number(left.isEditor) ||
      left.index - right.index,
  );
  return decorated.map((entry) => entry.application);
}
