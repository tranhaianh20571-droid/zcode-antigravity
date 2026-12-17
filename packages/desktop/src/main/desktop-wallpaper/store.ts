/**
 * 桌面壁纸库与 zcode-wallpaper:// 协议。spec：docs/ui/desktop-wallpaper.md
 *
 * - Main 只负责「选择 → 校验 → 缩放 → 存库」，不写 setting.json；设置只有设置页一个写入者。
 * - 库内只有 `<内容哈希16位>.<ext>` 形态的平面文件，协议只按这一形态解析，渲染层无法借此读取任意文件。
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BrowserWindow, Dialog, NativeImage, Protocol, Screen } from "electron";
import type { DesktopWallpaperIpcOptions, DesktopWallpaperLogger } from "./contract.js";
import {
  DESKTOP_WALLPAPER_MAX_FILE_BYTES,
  DESKTOP_WALLPAPER_SCHEME,
  DESKTOP_WALLPAPER_URL_HOST,
  isDesktopWallpaperFileId,
  PlatformChannels,
  type DesktopWallpaperImportResponse,
} from "@zcode/shared";

type WallpaperFormat = "png" | "jpg" | "webp" | "avif" | "gif" | "svg";

const CONTENT_TYPES: Record<WallpaperFormat, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  svg: "image/svg+xml",
};

/** 缩放上限：再大的显示器也用不到更多像素，超出只会多占解码内存。 */
const MAX_DISPLAY_EDGE_PX = 5120;

export const DESKTOP_WALLPAPER_PRIVILEGED_SCHEME = {
  scheme: DESKTOP_WALLPAPER_SCHEME,
  privileges: { standard: true, secure: true },
};

type WallpaperLogger = DesktopWallpaperLogger;

function ascii(buffer: Buffer, start: number, end: number): string {
  return buffer.subarray(start, end).toString("latin1");
}

/** 按文件头识别格式，不信任扩展名；返回 null 表示不支持。 */
function sniffWallpaperFormat(
  buffer: Buffer,
): { format: WallpaperFormat; animated: boolean } | null {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { format: "png", animated: false };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { format: "jpg", animated: false };
  }
  if (
    buffer.length >= 6 &&
    (ascii(buffer, 0, 6) === "GIF87a" || ascii(buffer, 0, 6) === "GIF89a")
  ) {
    return { format: "gif", animated: true };
  }
  if (buffer.length >= 16 && ascii(buffer, 0, 4) === "RIFF" && ascii(buffer, 8, 12) === "WEBP") {
    // VP8X 扩展头第 1 位是动画标记；动图 webp 需要和 GIF 一样参与失焦暂停。
    const animated =
      ascii(buffer, 12, 16) === "VP8X" && buffer.length > 20 && (buffer[20]! & 0x02) !== 0;
    return { format: "webp", animated };
  }
  if (buffer.length >= 12 && ascii(buffer, 4, 8) === "ftyp") {
    const boxSize = Math.min(buffer.readUInt32BE(0), buffer.length, 64);
    const brands: string[] = [ascii(buffer, 8, 12)];
    for (let offset = 16; offset + 4 <= boxSize; offset += 4)
      brands.push(ascii(buffer, offset, offset + 4));
    if (brands.includes("avis")) return { format: "avif", animated: true };
    if (brands.includes("avif")) return { format: "avif", animated: false };
    return null;
  }
  // SVG 是文本：跳过 BOM、XML 声明、注释和 DOCTYPE 后必须以 <svg 开头。作为 <img> 加载时脚本不会执行。
  const head = buffer
    .subarray(0, 4096)
    .toString("utf8")
    .replace(/^\uFEFF/, "");
  const stripped = head.replace(
    /^(?:\s|<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[\s\S]*?>)*/i,
    "",
  );
  if (/^<svg[\s>]/i.test(stripped)) return { format: "svg", animated: false };
  return null;
}

export function getDesktopWallpaperStoreDir(appConfigDir: string): string {
  return join(appConfigDir, "wallpapers");
}

function maxDisplayEdge(screen: Pick<Screen, "getAllDisplays">): number {
  let edge = 0;
  for (const display of screen.getAllDisplays()) {
    const { width, height } = display.size;
    edge = Math.max(edge, Math.round(Math.max(width, height) * display.scaleFactor));
  }
  return Math.min(MAX_DISPLAY_EDGE_PX, edge > 0 ? edge : MAX_DISPLAY_EDGE_PX);
}

/**
 * 静态 png/jpeg 超出显示需要时缩小，避免每次启动都解码一张 8K 原图。
 * 其他格式或平台解码器读不了的文件原样保存。
 */
function downscaleIfNeeded(
  buffer: Buffer,
  format: WallpaperFormat,
  createFromBuffer: (buffer: Buffer) => NativeImage,
  maxEdge: number,
): Buffer {
  if (format !== "png" && format !== "jpg") return buffer;
  const image = createFromBuffer(buffer);
  if (image.isEmpty()) return buffer;
  const { width, height } = image.getSize();
  if (Math.max(width, height) <= maxEdge) return buffer;
  const resized =
    width >= height
      ? image.resize({ width: maxEdge, quality: "best" })
      : image.resize({ height: maxEdge, quality: "best" });
  return format === "jpg" ? resized.toJPEG(90) : resized.toPNG();
}

async function writeAtomically(path: string, data: Buffer): Promise<void> {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temp, data);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** 删除库中既不是 keep 里的文件、也不是壁纸文件形态的残留（含中断写入的临时文件）。 */
async function pruneStore(storeDir: string, keep: ReadonlySet<string>, logger: WallpaperLogger) {
  let entries: string[];
  try {
    entries = await readdir(storeDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => !keep.has(entry))
      .map((entry) =>
        rm(join(storeDir, entry), { force: true, recursive: true }).catch((error: unknown) => {
          logger.warn("[wallpaper] 清理壁纸库文件失败", { entry, error: String(error) });
        }),
      ),
  );
}

async function importDesktopWallpaper(options: {
  dialog: Pick<Dialog, "showOpenDialog">;
  parentWindow: BrowserWindow | null;
  screen: Pick<Screen, "getAllDisplays">;
  createImageFromBuffer: (buffer: Buffer) => NativeImage;
  storeDir: string;
  /** 当前设置引用的 fileId；清理时保留，避免设置写入前就把正在显示的壁纸删掉。 */
  getReferencedFileId: () => Promise<string | null>;
  logger: WallpaperLogger;
}): Promise<DesktopWallpaperImportResponse> {
  const dialogOptions: Electron.OpenDialogOptions = {
    properties: ["openFile"],
    filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "avif", "gif", "svg"] }],
  };
  const picked = options.parentWindow
    ? await options.dialog.showOpenDialog(options.parentWindow, dialogOptions)
    : await options.dialog.showOpenDialog(dialogOptions);
  const source = picked.canceled ? undefined : picked.filePaths[0];
  if (!source) return { status: "canceled" };

  let buffer: Buffer;
  try {
    const info = await stat(source);
    if (!info.isFile()) return { status: "failed", code: "read-failed" };
    if (info.size > DESKTOP_WALLPAPER_MAX_FILE_BYTES)
      return { status: "failed", code: "too-large" };
    buffer = await readFile(source);
  } catch (error) {
    options.logger.warn("[wallpaper] 读取所选图片失败", { error: String(error) });
    return { status: "failed", code: "read-failed" };
  }

  const sniffed = sniffWallpaperFormat(buffer);
  if (!sniffed) return { status: "failed", code: "unsupported-format" };

  const fileId = `${createHash("sha256").update(buffer).digest("hex").slice(0, 16)}.${sniffed.format}`;
  const target = join(options.storeDir, fileId);
  try {
    await mkdir(options.storeDir, { recursive: true });
    const existing = await lstat(target).catch(() => null);
    if (!existing?.isFile()) {
      if (existing) await rm(target, { force: true, recursive: true });
      const output = downscaleIfNeeded(
        buffer,
        sniffed.format,
        options.createImageFromBuffer,
        maxDisplayEdge(options.screen),
      );
      await writeAtomically(target, output);
    }
  } catch (error) {
    options.logger.warn("[wallpaper] 写入壁纸库失败", { error: String(error) });
    return { status: "failed", code: "read-failed" };
  }

  const referenced = await options.getReferencedFileId().catch(() => null);
  await pruneStore(
    options.storeDir,
    new Set([fileId, ...(referenced ? [referenced] : [])]),
    options.logger,
  );
  options.logger.info("[wallpaper] 已导入壁纸", { fileId, animated: sniffed.animated });
  return {
    status: "imported",
    result: { fileId, name: basename(source).slice(0, 255), animated: sniffed.animated },
  };
}

const notFound = () => new Response(null, { status: 404 });

export function installDesktopWallpaperProtocol(
  protocol: Pick<Protocol, "handle">,
  getStoreDir: () => string,
): void {
  protocol.handle(DESKTOP_WALLPAPER_SCHEME, async (request) => {
    let fileId: string;
    try {
      const url = new URL(request.url);
      if (url.hostname !== DESKTOP_WALLPAPER_URL_HOST) return notFound();
      fileId = decodeURIComponent(url.pathname.replace(/^\//, ""));
    } catch {
      return notFound();
    }
    if (!isDesktopWallpaperFileId(fileId)) return notFound();
    const path = join(getStoreDir(), fileId);
    try {
      // lstat 拒绝库内被替换成符号链接的条目，只读真实的平面文件。
      const info = await lstat(path);
      if (!info.isFile()) return notFound();
      const body = await readFile(path);
      const format = fileId.slice(fileId.lastIndexOf(".") + 1) as WallpaperFormat;
      return new Response(body, {
        headers: {
          "content-type": CONTENT_TYPES[format],
          // 文件名带内容哈希，内容不会变化。
          "cache-control": "max-age=31536000, immutable",
        },
      });
    } catch {
      return notFound();
    }
  });
}

/** 注册导入 IPC。只接受主窗口主 frame 的调用，选择器以发起窗口为父窗口。 */
export function registerDesktopWallpaperIpc(options: DesktopWallpaperIpcOptions): void {
  options.ipcMain.handle(PlatformChannels.ImportDesktopWallpaper, (event) => {
    const win = options.fromWebContents(event.sender);
    if (!win || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("Wallpaper import requires a desktop window");
    }
    return importDesktopWallpaper({
      dialog: options.dialog,
      parentWindow: win,
      screen: options.screen,
      createImageFromBuffer: options.createImageFromBuffer,
      storeDir: options.getStoreDir(),
      getReferencedFileId: options.getReferencedFileId,
      logger: options.logger,
    });
  });
}

/** 把窗口的系统焦点变化转发给 renderer，只用于暂停动图。 */
export function forwardWindowFocusToRenderer(win: BrowserWindow): void {
  const send = (focused: boolean) => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(PlatformChannels.WindowFocusChanged, focused);
    }
  };
  win.on("focus", () => send(true));
  win.on("blur", () => send(false));
}
