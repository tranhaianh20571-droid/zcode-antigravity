import { autoUpdate } from "@floating-ui/dom";
import {
  GEN_UI_HANDSHAKE_MESSAGE_TYPE,
  GEN_UI_HANDSHAKE_QUERY_KEY,
  GEN_UI_PORT_MESSAGE_TYPE,
  type GenUiIframeBounds,
} from "@zcode/shared/gen-ui";
import type { PluginSandboxTransportPort } from "@zcode/shared/mcp-apps";

function parkingRoot(): HTMLElement {
  const existing = document.querySelector<HTMLElement>("[data-gen-ui-page-parking]");
  if (existing) return existing;
  const root = document.createElement("div");
  root.dataset.genUiPageParking = "true";
  root.style.cssText = "position:fixed;inset:0;pointer-events:none;overflow:visible";
  document.body.append(root);
  return root;
}

export interface GenUiIframePlaneEvents {
  onVisibility(visible: boolean): void;
  onPort(port: PluginSandboxTransportPort): void;
  onBounds(bounds: GenUiIframeBounds | null, focused: boolean): void;
  onCrash(): void;
}

export interface GenUiIframeMount {
  sandboxId: string;
  initId: number;
  shellUrl: string;
  handshakeToken: string;
}

export function createGenUiIframePlane(events: GenUiIframePlaneEvents) {
  const anchors = new Map<symbol, { node: HTMLElement; visible: boolean }>();
  const root = document.createElement("div");
  root.dataset.genUiPageRoot = "true";
  root.style.display = "none";
  parkingRoot().append(root);
  let frame: HTMLIFrameElement | null = null;
  let mounted: GenUiIframeMount | null = null;
  let current: symbol | undefined;
  let stopLayout: (() => void) | undefined;
  let stopBounds: (() => void) | undefined;
  let stopPreview: (() => void) | undefined;
  let preview: HTMLElement | null = null;
  let handshakeListener: ((event: MessageEvent) => void) | undefined;
  let focused = false;
  let disposed = false,
    visible = false;

  const visibility = (next: boolean) => {
    if (next === visible) return;
    visible = next;
    events.onVisibility(next);
  };
  const reportBounds = () => {
    if (!frame || !visible || disposed) {
      events.onBounds(null, focused);
      return;
    }
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      events.onBounds(null, focused);
      return;
    }
    events.onBounds(
      { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      focused,
    );
  };
  const move = (parent: HTMLElement) => {
    if (root.parentElement === parent) return;
    if (!frame) parent.append(root);
    else {
      if (typeof parent.moveBefore !== "function") {
        parent.append(root);
        return;
      }
      // iframe 原生 moveBefore 保留文档与 JS 运行态，不触发重载。
      parent.moveBefore(root, null);
    }
    reportBounds();
  };
  const resetStyle = () => {
    root.style.cssText =
      "display:flow-root;position:relative;width:100%;height:100%;margin:0;border:0;padding:0;overflow:hidden;pointer-events:none";
  };
  const position = (node: HTMLElement, container: HTMLElement, fixed: boolean, layer: number) => {
    const rect = node.getBoundingClientRect();
    const parent = container.getBoundingClientRect();
    const zoom = (container as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
    Object.assign(root.style, {
      position: fixed ? "fixed" : "absolute",
      inset: "auto",
      zIndex: String(layer),
      top: `${fixed ? rect.top : (rect.top - parent.top) / zoom + container.scrollTop - container.clientTop}px`,
      left: `${fixed ? rect.left : (rect.left - parent.left) / zoom + container.scrollLeft - container.clientLeft}px`,
      width: `${rect.width / (fixed ? 1 : zoom)}px`,
      height: `${rect.height / (fixed ? 1 : zoom)}px`,
      borderRadius: getComputedStyle(node).borderRadius,
    });
    reportBounds();
  };
  const endPreview = () => {
    stopPreview?.();
    stopPreview = undefined;
    if (root.matches(":popover-open")) root.hidePopover();
    root.removeAttribute("popover");
    preview = null;
  };
  const track = (node: HTMLElement, update: () => void) => {
    const stop = autoUpdate(node, root, update, { elementResize: false });
    const resize = new ResizeObserver(update);
    resize.observe(node);
    return () => {
      resize.disconnect();
      stop();
    };
  };
  const hasVisibleBounds = (node: HTMLElement) => {
    const rect = node.getBoundingClientRect();
    return (
      node.isConnected &&
      node.checkVisibility({ visibilityProperty: true }) &&
      rect.width > 0 &&
      rect.height > 0
    );
  };
  const trackBounds = (node: HTMLElement) => {
    stopBounds?.();
    const update = () => reportBounds();
    const resize = new ResizeObserver(update);
    resize.observe(node);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    stopBounds = () => {
      resize.disconnect();
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  };
  const layout = () => {
    if (disposed) return;
    const candidates = [...anchors].filter(([, a]) => hasVisibleBounds(a.node));
    const chosen = candidates.at(-1);
    visibility(Boolean(chosen && (chosen[1].visible || preview)));
    if (chosen && chosen[0] === current) {
      if (stopBounds && !preview) reportBounds();
      else if (!preview) {
        stopBounds?.();
        stopBounds = undefined;
        trackBounds(chosen[1].node);
        reportBounds();
      }
      return;
    }
    current = chosen?.[0];
    stopLayout?.();
    stopLayout = undefined;
    stopBounds?.();
    stopBounds = undefined;
    endPreview();
    resetStyle();
    if (!chosen) {
      move(parkingRoot());
      root.style.display = "none";
      root.inert = true;
      reportBounds();
      return;
    }
    root.inert = false;
    const { node } = chosen[1];
    move(node);
    trackBounds(node);
    reportBounds();
  };
  const intersection = new IntersectionObserver((entries) => {
    for (const entry of entries)
      for (const a of anchors.values())
        if (a.node === entry.target) a.visible = entry.isIntersecting;
    layout();
  });
  const onFocus = () => {
    focused = true;
    reportBounds();
  };
  const onBlur = () => {
    focused = false;
    reportBounds();
  };
  const windowResize = () => reportBounds();

  const prepareUnmount = (expectedId?: string) => {
    if (expectedId && expectedId !== mounted?.sandboxId) return;
    if (handshakeListener) {
      window.removeEventListener("message", handshakeListener);
      handshakeListener = undefined;
    }
    frame?.removeEventListener("focus", onFocus);
    frame?.removeEventListener("blur", onBlur);
    frame?.removeEventListener("load", reportBounds);
    window.removeEventListener("resize", windowResize);
    focused = false;
  };
  const unmount = (expectedId?: string) => {
    if (expectedId && expectedId !== mounted?.sandboxId) return;
    prepareUnmount(expectedId);
    frame?.remove();
    frame = null;
    mounted = null;
    reportBounds();
  };

  return {
    hasVisibleAnchor() {
      return [...anchors.values()].some(({ node, visible }) => visible && hasVisibleBounds(node));
    },
    bind(node: HTMLElement) {
      const token = Symbol();
      anchors.set(token, { node, visible: true });
      intersection.observe(node);
      layout();
      return () => {
        anchors.delete(token);
        if (![...anchors.values()].some((a) => a.node === node)) intersection.unobserve(node);
        layout();
      };
    },
    preview(node: HTMLElement | null) {
      endPreview();
      resetStyle();
      if (!node) {
        current = undefined;
        layout();
        return;
      }
      preview = node;
      root.setAttribute("popover", "manual");
      root.showPopover();
      const update = () => position(node, document.documentElement, true, 45);
      stopPreview = track(node, update);
      visibility(true);
      update();
    },
    captureBounds(gutter = 0) {
      if (!frame || !visible) throw new Error("Sandbox is not visible");
      const rect = frame.getBoundingClientRect();
      const viewportSize = { width: window.innerWidth, height: window.innerHeight };
      const left = Math.max(0, rect.left + gutter);
      const top = Math.max(0, rect.top + gutter);
      const right = Math.min(viewportSize.width, rect.right - gutter);
      const bottom = Math.min(viewportSize.height, rect.bottom - gutter);
      const width = Math.floor(right - left);
      const height = Math.floor(bottom - top);
      if (width <= 0 || height <= 0) throw new Error("Sandbox is not visible");
      return {
        viewportSize,
        captureRect: { x: left, y: top, width, height },
      };
    },
    focus() {
      frame?.focus();
    },
    mount(mount: GenUiIframeMount) {
      if (mounted?.sandboxId === mount.sandboxId && frame) return;
      unmount();
      mounted = mount;
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.setAttribute("title", "Gen UI");
      iframe.setAttribute("data-testid", "gen-ui-iframe");
      iframe.style.cssText =
        "display:block;width:100%;height:100%;border:0;background:transparent;pointer-events:auto";
      const url = new URL(mount.shellUrl);
      url.searchParams.set(GEN_UI_HANDSHAKE_QUERY_KEY, mount.handshakeToken);
      handshakeListener = (event: MessageEvent) => {
        if (event.source !== iframe.contentWindow) return;
        const data = event.data as { type?: unknown; handshakeToken?: unknown } | null;
        if (
          typeof data !== "object" ||
          data === null ||
          data.type !== GEN_UI_HANDSHAKE_MESSAGE_TYPE ||
          data.handshakeToken !== mount.handshakeToken
        )
          return;
        if (handshakeListener) {
          window.removeEventListener("message", handshakeListener);
          handshakeListener = undefined;
        }
        const channel = new MessageChannel();
        iframe.contentWindow?.postMessage(
          { type: GEN_UI_PORT_MESSAGE_TYPE, handshakeToken: mount.handshakeToken },
          "*",
          [channel.port2],
        );
        events.onPort(channel.port1 as unknown as PluginSandboxTransportPort);
      };
      window.addEventListener("message", handshakeListener);
      iframe.addEventListener("focus", onFocus);
      iframe.addEventListener("blur", onBlur);
      iframe.addEventListener("load", reportBounds);
      window.addEventListener("resize", windowResize);
      iframe.src = url.toString();
      frame = iframe;
      root.append(iframe);
      layout();
    },
    prepareUnmount,
    unmount,
    dispose() {
      disposed = true;
      endPreview();
      stopLayout?.();
      stopLayout = undefined;
      stopBounds?.();
      stopBounds = undefined;
      unmount();
      intersection.disconnect();
      anchors.clear();
      root.remove();
    },
  };
}
