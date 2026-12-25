import type {
  GenUiIframeBounds,
  GenUiSandboxCaptureRequest,
  GenUiSandboxPlatformPort,
} from "@zcode/shared/gen-ui";

/** 桌面 renderer 的 Gen UI 轻量 iframe 沙箱端口；旧 preload 缺失时为 undefined。 */
export function createDesktopGenUiSandboxPlatform(): GenUiSandboxPlatformPort | undefined {
  const bridge = window.zcodeGenUiSandbox;
  if (!bridge) return undefined;
  return {
    ...(bridge.copyImage
      ? {
          copyImage: (input: GenUiSandboxCaptureRequest) => bridge.copyImage!(input),
        }
      : {}),
    getOwnerWebContentsId: () => bridge.getOwnerWebContentsId(),
    disposeSandbox: (sandboxId, initId) => bridge.disposeSandbox(sandboxId, initId),
    consumeUserGesture: (sandboxId) => bridge.consumeUserGesture(sandboxId),
    ...(bridge.reportBounds
      ? {
          reportBounds: (input: {
            sandboxId: string;
            initId: number;
            bounds: GenUiIframeBounds | null;
            focused?: boolean;
          }) => bridge.reportBounds!(input),
        }
      : {}),
  };
}
