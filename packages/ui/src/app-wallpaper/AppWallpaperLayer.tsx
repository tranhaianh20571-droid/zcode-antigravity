/**
 * 桌面壁纸层。spec：docs/ui/desktop-wallpaper.md
 *
 * - 权威配置来自本机 Host 的 setting.json（useSettings）；设置读到之前用 Main 给的启动快照，只为首屏。
 * - 新图片先 decode 完成，再在同一次提交里切换 <img> 和 html[data-app-wallpaper]，
 *   不会出现「界面已半透明、壁纸还没出来」而透出系统材质的一帧。
 * - 动图在窗口失去系统焦点或系统要求减少动态效果时，换成当前帧的静态画布。
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import {
  desktopWallpaperSurfaceAlphas,
  type DesktopWallpaperFit,
  type DesktopWallpaperSettings,
} from "@zcode/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

const OBJECT_FIT: Record<DesktopWallpaperFit, CSSProperties["objectFit"]> = {
  cover: "cover",
  contain: "contain",
  fill: "fill",
  center: "none",
};

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

function useWindowFocused(): boolean {
  const platform = usePlatform();
  const [focused, setFocused] = useState(() =>
    typeof document === "undefined" ? true : document.hasFocus(),
  );
  useEffect(() => platform.onWindowFocusChanged?.(setFocused) ?? (() => {}), [platform]);
  return focused;
}

/** 权威设置读到之前沿用启动快照；读到之后（含 null）一律以设置为准。 */
function useEffectiveWallpaper(): DesktopWallpaperSettings | null {
  const platform = usePlatform();
  const baseServices = useBaseWorkspaceServices();
  // 壁纸是本机呈现偏好：固定读本机 Host 设置，激活远端 tab 时不能读到远端 setting。
  const { settings } = useSettings({ services: baseServices });
  if (settings) return settings.desktopWallpaper ?? null;
  return platform.desktopWallpaperBootstrap ?? null;
}

/** 返回已解码、可以立即显示的 fileId；新图解码期间继续显示旧图。 */
function useDecodedFileId(fileId: string | null, buildUrl: (id: string) => string): string | null {
  const [decoded, setDecoded] = useState<string | null>(null);
  useEffect(() => {
    if (!fileId) {
      setDecoded(null);
      return;
    }
    let cancelled = false;
    const image = new Image();
    image.src = buildUrl(fileId);
    image.decode().then(
      () => {
        if (!cancelled) setDecoded(fileId);
      },
      (error: unknown) => {
        if (cancelled) return;
        logger.warn("[wallpaper] 壁纸解码失败，保持默认外观", {
          fileId,
          error: error instanceof Error ? error.message : String(error),
        });
        setDecoded(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [buildUrl, fileId]);
  return decoded;
}

/** 动图暂停时把当前帧画进画布；画布与 <img> 使用同样的 object-fit，视觉一致。 */
function PausableWallpaperMedia(props: {
  src: string;
  animated: boolean;
  paused: boolean;
  style: CSSProperties;
}) {
  const imageRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [frozen, setFrozen] = useState(false);
  // 暂停条件先于图片加载完成出现时（例如窗口启动即失焦），加载完成后需要重新尝试截帧。
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const shouldFreeze = props.animated && props.paused;

  useLayoutEffect(() => {
    if (!shouldFreeze) {
      setFrozen(false);
      return;
    }
    const image = imageRef.current;
    const canvas = canvasRef.current;
    if (!image || !canvas || loadedSrc !== props.src || image.naturalWidth === 0) return;
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(image, 0, 0);
    setFrozen(true);
  }, [shouldFreeze, props.src, loadedSrc]);

  return (
    <>
      <img
        ref={imageRef}
        className="app-wallpaper-media"
        src={props.src}
        alt=""
        draggable={false}
        decoding="async"
        onLoad={() => setLoadedSrc(props.src)}
        // 隐藏后 Chromium 不再推进动图帧，等同暂停。
        style={{ ...props.style, display: frozen ? "none" : undefined }}
      />
      {props.animated ? (
        <canvas
          ref={canvasRef}
          className="app-wallpaper-media"
          aria-hidden
          style={{ ...props.style, display: frozen ? undefined : "none" }}
        />
      ) : null}
    </>
  );
}

export function AppWallpaperLayer() {
  const platform = usePlatform();
  const buildUrl = platform.desktopWallpaperUrl;
  if (!buildUrl) return null;
  return <DesktopWallpaperLayer buildUrl={buildUrl} />;
}

function DesktopWallpaperLayer({ buildUrl }: { buildUrl: (fileId: string) => string }) {
  const wallpaper = useEffectiveWallpaper();
  const decodedFileId = useDecodedFileId(wallpaper?.fileId ?? null, buildUrl);
  const focused = useWindowFocused();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const active = Boolean(wallpaper && decodedFileId);
  const surfaceOpacity = wallpaper?.surfaceOpacity ?? 1;

  // html 属性与透明度变量和 <img> 在同一次提交里生效，避免出现「已透明、未出图」的中间帧。
  useLayoutEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    const alphas = desktopWallpaperSurfaceAlphas(surfaceOpacity);
    root.setAttribute("data-app-wallpaper", "");
    root.style.setProperty(
      "--app-wallpaper-frame-alpha",
      `${Math.round(alphas.frame * 1000) / 10}%`,
    );
    root.style.setProperty("--app-wallpaper-main-alpha", `${Math.round(alphas.main * 1000) / 10}%`);
    return () => {
      root.removeAttribute("data-app-wallpaper");
      root.style.removeProperty("--app-wallpaper-frame-alpha");
      root.style.removeProperty("--app-wallpaper-main-alpha");
    };
  }, [active, surfaceOpacity]);

  if (!wallpaper) return null;

  const blur = wallpaper.blur;
  const layerStyle = {
    "--app-wallpaper-dim": String(wallpaper.dim),
    // 模糊会让边缘变透明，向外扩出两倍半径再裁掉。
    "--app-wallpaper-bleed": blur > 0 ? `${-blur * 2}px` : "0px",
    "--app-wallpaper-filter": blur > 0 ? `blur(${blur}px)` : "none",
  } as CSSProperties;

  return (
    <div
      className="app-wallpaper-layer"
      data-testid="app-wallpaper-layer"
      data-wallpaper-file-id={decodedFileId ?? undefined}
      aria-hidden
      style={layerStyle}
    >
      {decodedFileId ? (
        <PausableWallpaperMedia
          src={buildUrl(decodedFileId)}
          animated={decodedFileId === wallpaper.fileId ? wallpaper.animated : false}
          paused={!focused || reducedMotion}
          style={{ objectFit: OBJECT_FIT[wallpaper.fit] }}
        />
      ) : null}
      <div className="app-wallpaper-dim" />
    </div>
  );
}
