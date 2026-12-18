/**
 * 桌面壁纸的跨进程合同：设置结构、文件 id 规则、协议地址与透明度公式。
 * 不依赖 node 或 DOM，Main、preload、Renderer 共用。spec：docs/ui/desktop-wallpaper.md
 */
import { z } from "zod";

export const DESKTOP_WALLPAPER_SCHEME = "zcode-wallpaper";
export const DESKTOP_WALLPAPER_URL_HOST = "image";

/** 壁纸库里的平面文件名：16 位内容哈希 + 规范扩展名。协议与设置都只接受这一种形态。 */
const DESKTOP_WALLPAPER_FILE_ID_PATTERN = /^[0-9a-f]{16}\.(?:png|jpg|webp|avif|gif|svg)$/;

export const DESKTOP_WALLPAPER_FITS = ["cover", "contain", "fill", "center"] as const;
export type DesktopWallpaperFit = (typeof DESKTOP_WALLPAPER_FITS)[number];

/** 设置页只提供下列预设，schema 用同一组边界做二次校验。 */
export const DESKTOP_WALLPAPER_SURFACE_OPACITY_OPTIONS = [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4] as const;
export const DESKTOP_WALLPAPER_BLUR_OPTIONS = [0, 4, 8, 16, 24, 32] as const;
export const DESKTOP_WALLPAPER_DIM_OPTIONS = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6] as const;

export const DESKTOP_WALLPAPER_DEFAULTS = {
  fit: "cover",
  surfaceOpacity: 0.8,
  blur: 0,
  dim: 0,
} as const satisfies Pick<DesktopWallpaperSettings, "fit" | "surfaceOpacity" | "blur" | "dim">;

export const desktopWallpaperSettingsSchema = z.object({
  fileId: z.string().regex(DESKTOP_WALLPAPER_FILE_ID_PATTERN),
  /** 导入时的原始文件名，只用于展示。 */
  name: z.string().max(255),
  animated: z.boolean(),
  fit: z.enum(DESKTOP_WALLPAPER_FITS),
  /** 窗口外框与主区叠加后的不透明度。 */
  surfaceOpacity: z.number().min(0.4).max(1),
  /** 壁纸自身的模糊半径，px。 */
  blur: z.number().min(0).max(32),
  /** 压暗层不透明度；深色主题叠黑，浅色主题叠白。 */
  dim: z.number().min(0).max(0.6),
});

export type DesktopWallpaperSettings = z.infer<typeof desktopWallpaperSettingsSchema>;

/** Main 导入成功后返回给 Renderer 的结果；Renderer 再决定如何写入设置。 */
export interface DesktopWallpaperImportResult {
  fileId: string;
  name: string;
  animated: boolean;
}

/** 导入失败时 Main 抛出的错误码，Renderer 按码展示文案。 */
export type DesktopWallpaperImportErrorCode = "unsupported-format" | "too-large" | "read-failed";

/** 导入壁纸的 IPC 响应：错误按码返回，避免跨进程丢失 Error 类型。 */
export type DesktopWallpaperImportResponse =
  | { status: "imported"; result: DesktopWallpaperImportResult }
  | { status: "canceled" }
  | { status: "failed"; code: DesktopWallpaperImportErrorCode };

export const DESKTOP_WALLPAPER_MAX_FILE_BYTES = 64 * 1024 * 1024;

export function isDesktopWallpaperFileId(value: unknown): value is string {
  return typeof value === "string" && DESKTOP_WALLPAPER_FILE_ID_PATTERN.test(value);
}

export function buildDesktopWallpaperUrl(fileId: string): string {
  return `${DESKTOP_WALLPAPER_SCHEME}://${DESKTOP_WALLPAPER_URL_HOST}/${encodeURIComponent(fileId)}`;
}

/** Main 把启动快照放进窗口查询参数时使用的键。 */
export const DESKTOP_WALLPAPER_QUERY_KEY = "wallpaper";

export function serializeDesktopWallpaperBootstrap(
  settings: DesktopWallpaperSettings | null,
): string | undefined {
  return settings ? JSON.stringify(settings) : undefined;
}

/** 解析启动快照；坏值返回 null，由权威设置随后覆盖。 */
export function parseDesktopWallpaperBootstrap(
  raw: string | null | undefined,
): DesktopWallpaperSettings | null {
  if (!raw) return null;
  try {
    return parseDesktopWallpaperSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

function parseDesktopWallpaperSettings(value: unknown): DesktopWallpaperSettings | null {
  const parsed = desktopWallpaperSettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * 外框与主区各自的 alpha（0..1）。外框更通透（×0.7），主区按叠加反推，
 * 使两层叠加后的总不透明度正好等于 surfaceOpacity。公式参考 zcode-canvas 的 regionAlphas（MIT）。
 */
export function desktopWallpaperSurfaceAlphas(surfaceOpacity: number): {
  frame: number;
  main: number;
} {
  const opacity = Math.min(1, Math.max(0, surfaceOpacity));
  if (opacity >= 1) return { frame: 1, main: 1 };
  const frame = opacity * 0.7;
  const main = Math.max(0, 1 - (1 - opacity) / (1 - frame));
  return { frame, main };
}
