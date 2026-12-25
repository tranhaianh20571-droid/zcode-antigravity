import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import {
  clipboard,
  ClipboardItem,
  ipcMain,
  webContents as electronWebContents,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { PlatformChannels } from "@zcode/shared";
import type { PluginSandboxHandle, PluginSandboxRegisterInput } from "@zcode/shared/mcp-apps";
import {
  GEN_UI_IFRAME_SCHEME,
  GEN_UI_STATIC_DOMAINS,
  type GenUiIframeBounds,
} from "@zcode/shared/gen-ui";
import { sandboxCaptureSchema } from "./capture.js";
import { createGenUiVendorResources, type GenUiVendorResources } from "./genUiVendor.js";

const GEN_UI_HOST_PATTERN = /^g-([0-9a-f]{32})$/u;
const GEN_UI_INSTANCE_PATTERN = /^\/instance\/([^/]+)(\/.*)?$/u;
const GEN_UI_SANDBOX_CSP_HOST_SAFE_ID = /^[A-Za-z0-9-]+$/u;
const GEN_UI_USER_GESTURE_TTL_MS = 5_000;
const GEN_UI_BOUNDS_SCHEMA_MAX = 16_384;

/** privileged scheme 与 zcode-media / zcode-sandbox 在同一次 registerSchemesAsPrivileged 调用里注册。 */
export const GEN_UI_IFRAME_PRIVILEGED_SCHEME = {
  scheme: GEN_UI_IFRAME_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
  },
} as const;

export interface GenUiIframeHost {
  registerFromHost(input: PluginSandboxRegisterInput): PluginSandboxHandle;
  /** 为离屏 Gen UI 预检器登记临时只读文档；复走同一份 visualize.css/离线 vendor 与严苛 CSP。 */
  registerInspectorDocument(input: {
    html: string;
    theme: "light" | "dark";
  }): { sandboxId: string; url: string; dispose(): void };
  getRecord(sandboxId: string): GenUiIframeRecord | null;
  disposeOwner(ownerWebContentsId: number): void;
}

interface GenUiIframeRecord {
  instance: PluginSandboxHandle["instance"];
  sandboxId: string;
  initId: number;
  ownerWebContentsId: number;
  processGroupKey: string;
  groupHash: string;
  html: string;
  cspHeader: string;
  frameAncestor: string;
  gestureAt: number | null;
  bounds: GenUiIframeBounds | null;
  focused: boolean;
}

interface GenUiBoundsReport {
  bounds: GenUiIframeBounds | null;
  focused: boolean;
}

const boundsSchema = (value: unknown): GenUiIframeBounds | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Gen UI bounds");
  const raw = value as Record<string, unknown>;
  const values = [raw.x, raw.y, raw.width, raw.height];
  if (values.some((item) => typeof item !== "number" || !Number.isFinite(item)))
    throw new Error("Invalid Gen UI bounds");
  const { x, y, width, height } = raw as {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  if (
    width <= 0 ||
    height <= 0 ||
    width > GEN_UI_BOUNDS_SCHEMA_MAX ||
    height > GEN_UI_BOUNDS_SCHEMA_MAX ||
    Math.abs(x) > GEN_UI_BOUNDS_SCHEMA_MAX ||
    Math.abs(y) > GEN_UI_BOUNDS_SCHEMA_MAX
  )
    throw new Error("Invalid Gen UI bounds");
  return { x, y, width, height };
};

function resolveFrameAncestor(owner: WebContents): string {
  const url = owner.getURL();
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") return "file:";
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : "*";
  } catch {
    return "*";
  }
}

function buildGenUiCsp(record: GenUiIframeRecord): string {
  const origin = `${GEN_UI_IFRAME_SCHEME}://g-${record.groupHash}`;
  const staticDomains = GEN_UI_STATIC_DOMAINS.map((host) => `https://${host}`).join(" ");
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${origin} ${staticDomains}`,
    `style-src 'unsafe-inline' ${staticDomains}`,
    `img-src data: blob: ${staticDomains}`,
    `font-src data: ${staticDomains}`,
    "connect-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${record.frameAncestor}`,
  ].join("; ");
}

function parseGenUiIframeUrl(
  rawUrl: string,
): { groupHash: string; sandboxId: string; pathname: string } | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== `${GEN_UI_IFRAME_SCHEME}:` ||
    url.port ||
    url.username ||
    url.password
  )
    return null;
  const hostMatch = GEN_UI_HOST_PATTERN.exec(url.hostname);
  const instanceMatch = GEN_UI_INSTANCE_PATTERN.exec(url.pathname);
  if (!hostMatch || !instanceMatch) return null;
  let sandboxId: string;
  try {
    sandboxId = decodeURIComponent(instanceMatch[1]!);
  } catch {
    return null;
  }
  if (!GEN_UI_SANDBOX_CSP_HOST_SAFE_ID.test(sandboxId)) return null;
  return {
    groupHash: hostMatch[1]!,
    sandboxId,
    pathname: instanceMatch[2] ?? "/",
  };
}

function isGenUiFrame(frame: WebFrameMain | null | undefined): boolean {
  let current: WebFrameMain | null | undefined = frame;
  while (current) {
    try {
      if (current.url.startsWith(`${GEN_UI_IFRAME_SCHEME}://`)) return true;
    } catch {
      // frame 已销毁时 url 访问可能抛错；按非 Gen UI frame 处理由 URL 校验兜底。
    }
    current = current.parent;
  }
  return false;
}

function pointInBounds(x: number, y: number, bounds: GenUiIframeBounds): boolean {
  return x >= bounds.x && y >= bounds.y && x <= bounds.x + bounds.width && y <= bounds.y + bounds.height;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

let installedHost: GenUiIframeHost | null = null;

export function getGenUiIframeHost(): GenUiIframeHost | null {
  return installedHost;
}

export function installGenUiIframeHost(input: {
  aliasDir: string;
  protocol: {
    handle(scheme: string, handler: (request: Request) => Promise<Response> | Response): void;
    isProtocolHandled?(scheme: string): boolean;
  };
  readAsset?: (absolutePath: string) => Promise<Uint8Array>;
  logger?: { warn: (...args: unknown[]) => void; info?: (...args: unknown[]) => void };
  now?: () => number;
}): GenUiIframeHost {
  if (installedHost) return installedHost;
  const readAsset = input.readAsset ?? ((path: string) => readFile(path));
  const now = input.now ?? Date.now;
  const records = new Map<string, GenUiIframeRecord>();
  const boundsBySandbox = new Map<string, GenUiBoundsReport>();
  const watchedOwners = new Set<number>();
  const vendorResources: GenUiVendorResources = createGenUiVendorResources(
    input.aliasDir,
    readAsset,
  );
  const notFound = () => new Response(null, { status: 404 });

  const recordsByOwner = (ownerId: number) =>
    [...records.values()].filter((record) => record.ownerWebContentsId === ownerId);

  const disposeRecord = (sandboxId: string, initId?: number) => {
    const record = records.get(sandboxId);
    if (!record) return;
    if (initId !== undefined && record.initId !== initId) return;
    records.delete(sandboxId);
    boundsBySandbox.delete(sandboxId);
  };
  const disposeOwner = (ownerWebContentsId: number) => {
    for (const record of recordsByOwner(ownerWebContentsId)) disposeRecord(record.sandboxId);
  };
  const watchOwner = (owner: WebContents) => {
    if (watchedOwners.has(owner.id)) return;
    watchedOwners.add(owner.id);
    owner.once("destroyed", () => {
      watchedOwners.delete(owner.id);
      disposeOwner(owner.id);
    });
    // 沙箱渲染进程崩溃时 no-store iframe 无法继续，先清掉旧登记，重试即可重新 prepare。
    // 用 on 而非 once：窗口重载后仍需继续拦截后续崩溃。
    owner.on("render-process-gone", () => disposeOwner(owner.id));
    // 修复原因：sandbox iframe 内的跨文档导航与弹窗不得跳出 zcode-gen-ui 源；
    // 只拦截来自 Gen UI 子 frame 的导航，保持宿主页面自身导航不受影响。
    owner.on("will-frame-navigate", (event) => {
      if (!event.frame || event.frame === owner.mainFrame) return;
      const navigatingInsideGenUi =
        isGenUiFrame(event.frame) || event.url.startsWith(`${GEN_UI_IFRAME_SCHEME}://`);
      if (!navigatingInsideGenUi) return;
      const target = parseGenUiIframeUrl(event.url);
      const record = target ? records.get(target.sandboxId) : undefined;
      if (
        !target ||
        !record ||
        record.ownerWebContentsId !== owner.id ||
        target.groupHash !== record.groupHash
      ) {
        event.preventDefault();
        input.logger?.warn(`[gen-ui] blocked navigation ${event.url}`);
      }
    });
    owner.on("input-event", (_event, inputEvent) => {
      const owned = recordsByOwner(owner.id);
      if (owned.length === 0) return;
      if (inputEvent.type === "mouseDown") {
        const mouse = inputEvent as { x?: number; y?: number };
        if (typeof mouse.x !== "number" || typeof mouse.y !== "number") return;
        const zoom = owner.getZoomFactor?.() || 1;
        for (const record of owned) {
          const report = boundsBySandbox.get(record.sandboxId);
          const bounds = report?.bounds ?? record.bounds;
          // Renderer getBoundingClientRect 为 CSS 像素，input-event 为 DIP；按缩放因子换算后命中检测。
          const hit = Boolean(
            bounds &&
              pointInBounds(mouse.x, mouse.y, {
                x: bounds.x * zoom,
                y: bounds.y * zoom,
                width: bounds.width * zoom,
                height: bounds.height * zoom,
              }),
          );
          record.focused = hit;
          if (report) report.focused = hit;
          if (hit) record.gestureAt = now();
        }
        return;
      }
      if (inputEvent.type === "keyDown" || inputEvent.type === "rawKeyDown") {
        for (const record of owned) {
          if (!record.focused) continue;
          record.gestureAt = now();
        }
      }
    });
  };

  const serveAsset = async (
    baseDir: string,
    relativePath: string,
    headers: Record<string, string>,
  ) => {
    const absolute = normalize(join(baseDir, relativePath));
    const root = normalize(baseDir + sep);
    if (!absolute.startsWith(root)) return notFound();
    try {
      const body = await readAsset(absolute);
      return new Response(new Uint8Array(body), {
        status: 200,
        headers: {
          "Content-Type": MIME_BY_EXTENSION[extname(absolute)] ?? "application/octet-stream",
          "X-Content-Type-Options": "nosniff",
          "Access-Control-Allow-Origin": "*",
          ...headers,
        },
      });
    } catch {
      return notFound();
    }
  };

  const buildDocument = async (record: GenUiIframeRecord): Promise<string> => {
    let html = record.html.replace(
      "__ZCODE_GEN_UI_RUNTIME__",
      `/instance/${record.sandboxId}/__zcode__/gen-ui.js`,
    );
    const decode = (value: Uint8Array) => new TextDecoder().decode(value);
    const [styles, kit] = await Promise.all([
      readAsset(join(input.aliasDir, "visualize.css")),
      readAsset(join(input.aliasDir, "visualize.html")),
    ]);
    html = html.replace(
      "<!--__ZCODE_GEN_UI_STYLES__-->",
      `<style>${decode(styles)}\n:root { --visualize-paint-gutter: 5px; --viz-fg: var(--foreground); }</style>`,
    );
    if (/\bviz-calendar\b/i.test(record.html)) {
      const calendar = decode(await readAsset(join(input.aliasDir, "calendar.js")));
      html = html.replace(
        "</head>",
        `<script>${calendar.replaceAll("</script", "<\\/script")}</script></head>`,
      );
    }
    const marker = "<!--__ZCODE_GEN_UI_INNER_KIT__-->";
    const index = html.lastIndexOf(marker);
    if (index < 0) throw new Error("Gen UI document is missing its runtime slot");
    html =
      html.slice(0, index) +
      decode(kit).replace("<!--__INLINE_VISUALIZATION_FRAGMENT__-->", "") +
      '<style id="zcode-gen-ui-document-scrollbar">html,body{scrollbar-width:none!important}html::-webkit-scrollbar,body::-webkit-scrollbar{display:none!important}</style>' +
      html.slice(index + marker.length);
    // 离线 vendor：精确改写固定 CDN script URL 为同源本地路径，保持顺序不变。
    const resources = await vendorResources.resources();
    for (const resource of resources) {
      const local = `${GEN_UI_IFRAME_SCHEME}://g-${record.groupHash}/instance/${record.sandboxId}/__zcode__/vendor/${resource.file}`;
      html = html
        .replaceAll(`src="${resource.url}"`, `src="${local}"`)
        .replaceAll(`src='${resource.url}'`, `src='${local}'`);
    }
    return html;
  };

  const handleRequest = async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const target = parseGenUiIframeUrl(request.url);
    if (!target) return notFound();
    const record = records.get(target.sandboxId);
    if (
      !record ||
      record.ownerWebContentsId === undefined ||
      record.groupHash !== target.groupHash
    )
      return notFound();
    const responseHeaders: Record<string, string> = {
      "Content-Security-Policy": record.cspHeader,
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    };
    if (target.pathname === "/" || target.pathname === "/index.html") {
      try {
        const html = await buildDocument(record);
        return new Response(html, {
          status: 200,
          headers: {
            ...responseHeaders,
            "Content-Type": "text/html; charset=utf-8",
            "Permissions-Policy":
              "camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), clipboard-read=()",
          },
        });
      } catch {
        input.logger?.warn("[gen-ui] runtime resources unavailable");
        return new Response(null, { status: 500 });
      }
    }
    if (target.pathname === "/__zcode__/gen-ui.js") {
      return serveAsset(input.aliasDir, "gen-ui.js", responseHeaders);
    }
    if (target.pathname.startsWith("/__zcode__/vendor/")) {
      const file = target.pathname.slice("/__zcode__/vendor/".length);
      try {
        if (!(await vendorResources.hasFile(file))) return notFound();
        return serveAsset(join(input.aliasDir, "vendor"), file, responseHeaders);
      } catch {
        return new Response(null, { status: 500 });
      }
    }
    return notFound();
  };

  input.protocol.handle(GEN_UI_IFRAME_SCHEME, async (request) => handleRequest(request));

  const host: GenUiIframeHost = {
    getRecord: (sandboxId) => records.get(sandboxId) ?? null,
    disposeOwner,
    registerInspectorDocument(registerInput) {
      const groupHash = createHash("sha256").update("gen-ui-inspector").digest("hex").slice(0, 32);
      const sandboxId = `i-${randomUUID().replaceAll("-", "")}`;
      if (!GEN_UI_SANDBOX_CSP_HOST_SAFE_ID.test(sandboxId))
        throw new Error("Invalid Gen UI sandbox id");
      const record: GenUiIframeRecord = {
        instance: {
          runtimeId: sandboxId,
          generation: 1,
          appIdentity: "gen-ui-inspector",
          token: sandboxId,
        },
        sandboxId,
        initId: 1,
        ownerWebContentsId: -1,
        processGroupKey: "gen-ui-inspector",
        groupHash,
        html: registerInput.html,
        cspHeader: "",
        frameAncestor: "'none'",
        gestureAt: null,
        bounds: null,
        focused: false,
      };
      record.cspHeader = buildGenUiCsp(record);
      records.set(sandboxId, record);
      return {
        sandboxId,
        url: `${GEN_UI_IFRAME_SCHEME}://g-${groupHash}/instance/${sandboxId}/index.html`,
        dispose: () => disposeRecord(sandboxId),
      };
    },
    registerFromHost(registerInput) {
      if (registerInput.contentKind !== "gen-ui")
        throw new Error("Gen UI iframe host requires gen-ui provenance");
      if (registerInput.processGroupKey !== undefined && !registerInput.processGroupKey.trim())
        throw new Error("Invalid Gen UI process group");
      const owner = electronWebContents.fromId(registerInput.ownerWebContentsId);
      if (!owner || owner.isDestroyed()) throw new Error("Gen UI window is no longer available");
      watchOwner(owner);
      const processGroupKey =
        registerInput.processGroupKey?.trim() ||
        `workspace:${registerInput.workspaceIdentity?.trim() || registerInput.workspacePath || "unknown"}`;
      const groupHash = createHash("sha256").update(processGroupKey).digest("hex").slice(0, 32);
      const sandboxId = `g-${randomUUID().replaceAll("-", "")}`;
      const record: GenUiIframeRecord = {
        instance: registerInput.instance,
        sandboxId,
        initId: 1,
        ownerWebContentsId: registerInput.ownerWebContentsId,
        processGroupKey,
        groupHash,
        html: registerInput.html,
        cspHeader: "",
        frameAncestor: resolveFrameAncestor(owner),
        gestureAt: null,
        bounds: null,
        focused: false,
      };
      if (!GEN_UI_SANDBOX_CSP_HOST_SAFE_ID.test(sandboxId))
        throw new Error("Invalid Gen UI sandbox id");
      record.cspHeader = buildGenUiCsp(record);
      records.set(sandboxId, record);
      input.logger?.info?.("[gen-ui] registered", {
        sandboxId,
        groupHash,
        ownerWebContentsId: registerInput.ownerWebContentsId,
      });
      return {
        instance: registerInput.instance,
        sandboxId,
        initId: record.initId,
        shellUrl: `${GEN_UI_IFRAME_SCHEME}://g-${groupHash}/instance/${sandboxId}/index.html`,
        partition: "gen-ui-iframe",
      };
    },
  };

  ipcMain.handle(PlatformChannels.GenUiIframeOwnerWebContentsId, (event) => event.sender.id);
  ipcMain.handle(
    PlatformChannels.GenUiIframeDispose,
    (event, sandboxId: unknown, initId: unknown) => {
      if (typeof sandboxId !== "string") return;
      const record = records.get(sandboxId);
      if (!record || record.ownerWebContentsId !== event.sender.id) return;
      // 过期 initId 的 dispose 不能误删重建后的同 id/新实例注册。
      if (typeof initId === "number" && record.initId !== initId) return;
      disposeRecord(sandboxId);
    },
  );
  ipcMain.handle(
    PlatformChannels.GenUiIframeReportBounds,
    (event, value: unknown) => {
      if (typeof value !== "object" || value === null)
        throw new Error("Invalid Gen UI bounds report");
      const inputValue = value as {
        sandboxId?: unknown;
        initId?: unknown;
        bounds?: unknown;
        focused?: unknown;
      };
      if (typeof inputValue.sandboxId !== "string" || typeof inputValue.initId !== "number")
        throw new Error("Invalid Gen UI bounds report");
      const record = records.get(inputValue.sandboxId);
      if (
        !record ||
        record.ownerWebContentsId !== event.sender.id ||
        record.initId !== inputValue.initId
      )
        return;
      const bounds = boundsSchema(inputValue.bounds);
      const focused = inputValue.focused === true;
      boundsBySandbox.set(record.sandboxId, { bounds, focused });
      record.bounds = bounds;
      record.focused = focused;
    },
  );
  ipcMain.handle(PlatformChannels.GenUiIframeConsumeUserGesture, (event, sandboxId: unknown) => {
    if (typeof sandboxId !== "string") return false;
    const record = records.get(sandboxId);
    if (!record || record.ownerWebContentsId !== event.sender.id) return false;
    if (record.gestureAt === null) return false;
    const fresh = now() - record.gestureAt <= GEN_UI_USER_GESTURE_TTL_MS;
    record.gestureAt = null;
    return fresh;
  });
  ipcMain.handle(PlatformChannels.GenUiIframeCopyImage, async (event, value: unknown) => {
    const request = sandboxCaptureSchema.parse(value);
    const record = records.get(request.sandboxId);
    const owner = electronWebContents.fromId(event.sender.id);
    const current = () =>
      record &&
      records.get(request.sandboxId) === record &&
      record.ownerWebContentsId === event.sender.id &&
      record.initId === request.initId &&
      owner &&
      !owner.isDestroyed();
    if (!current() || !owner) throw new Error("Gen UI capture is no longer available");
    const zoom = owner.getZoomFactor?.() || 1;
    const captureRect = {
      x: Math.round(request.captureRect.x * zoom),
      y: Math.round(request.captureRect.y * zoom),
      width: Math.max(1, Math.round(request.captureRect.width * zoom)),
      height: Math.max(1, Math.round(request.captureRect.height * zoom)),
    };
    // 截图边界必须落在当前可见 iframe 上报的区域内（渲染舍入留 2px 容差），
    // 防止失效/失焦页面把宿主其他区域写进剪贴板。
    const visibleBounds = record?.bounds;
    if (
      visibleBounds &&
      (captureRect.x < Math.floor(visibleBounds.x * zoom) - 2 ||
        captureRect.y < Math.floor(visibleBounds.y * zoom) - 2 ||
        captureRect.x + captureRect.width >
          Math.ceil((visibleBounds.x + visibleBounds.width) * zoom) + 2 ||
        captureRect.y + captureRect.height >
          Math.ceil((visibleBounds.y + visibleBounds.height) * zoom) + 2)
    )
      throw new Error("Gen UI capture is outside the visible iframe");
    // Chromium 新建表面时 CopyFromSurface 可能瞬态抛 UnknownVizError；有界退避重试，
    // 截图前每次重试都重新校验实例，避免旧页面/已销毁实例写入剪贴板。
    const captureStartedAt = Date.now();
    let captured: Electron.NativeImage;
    while (true) {
      if (!current() || !owner) throw new Error("Gen UI capture is no longer available");
      try {
        captured = await owner.capturePage(captureRect);
        break;
      } catch (error) {
        const transient = String(error).includes("UnknownVizError");
        if (!transient || Date.now() - captureStartedAt >= 2_000) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!current()) throw new Error("Gen UI capture is no longer available");
    // Electron 44 移除同步 writeImage；保持原行为等待原生剪贴板写入成功。
    await clipboard.write([
      new ClipboardItem({
        "image/png": new Blob([Uint8Array.from(captured.toPNG())], { type: "image/png" }),
      }),
    ]);
  });

  // 当前进程仅单次安装；app 退出时协议随进程释放。
  installedHost = host;
  return host;
}
