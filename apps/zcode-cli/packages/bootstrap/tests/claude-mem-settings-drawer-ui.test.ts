// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaudeMemStatus } from "@zcode/shared";
import { ClaudeMemSettingsView } from "../../../../../packages/ui/src/settings/ClaudeMemSettingsView.tsx";

const readyStatus: Partial<ClaudeMemStatus> = {
  bunInstalled: true,
  pluginInstalled: true,
  configured: true,
  workerRunning: true,
  workerHealthy: true,
  workerPort: 37877,
  viewState: "ready",
  enabled: true,
  observerProviderId: "zai-provider",
  observerModelId: "glm-5",
  observerModelLabel: "Z.ai / GLM-5",
  pluginVersion: "17.20.1",
  latestPluginVersion: "17.20.5",
  pluginUpdateAvailable: true,
  searchByMeaning: true,
  autoUpdateEnabled: true,
  redactEnabled: false,
  rulesInjectMode: "file",
};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

function mountView(handlers: {
  onToggleSearchByMeaning: (enabled: boolean) => void;
  onToggleRedact: (enabled: boolean) => void;
  onToggleRulesInject: (enabled: boolean) => void;
  onToggleAutoUpdate?: (enabled: boolean) => void;
  onCheckPluginUpdate?: () => void;
  onUpgradePlugin?: () => void;
  onUninstall?: (options?: { readonly deleteData?: boolean }) => void;
}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: readyStatus,
        modelOptions: [
          {
            providerId: "zai-provider",
            modelId: "glm-5",
            providerLabel: "Z.ai",
            modelLabel: "GLM-5",
          },
        ],
        defaultDrawerOpen: true,
        ...handlers,
      }),
    );
  });
}

async function clickSwitch(testId: string) {
  const switchElement = container?.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  expect(switchElement).toBeTruthy();
  await act(async () => {
    switchElement?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("claude-mem settings drawer toggles", () => {
  it("renders default-on semantic search & auto-update, default-off redact/rules, and fires matching callbacks", async () => {
    const onToggleSearchByMeaning = vi.fn();
    const onToggleRedact = vi.fn();
    const onToggleRulesInject = vi.fn();
    const onToggleAutoUpdate = vi.fn();
    const onCheckPluginUpdate = vi.fn();
    const onUpgradePlugin = vi.fn();
    mountView({
      onToggleSearchByMeaning,
      onToggleRedact,
      onToggleRulesInject,
      onToggleAutoUpdate,
      onCheckPluginUpdate,
      onUpgradePlugin,
    });

    expect(
      container
        ?.querySelector('[data-testid="claude-mem-search-by-meaning-switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      container
        ?.querySelector('[data-testid="claude-mem-auto-update-switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    for (const testId of ["claude-mem-redact-switch", "claude-mem-rules-inject-switch"]) {
      const element = container?.querySelector(`[data-testid="${testId}"]`);
      expect(element?.getAttribute("aria-checked")).toBe("false");
    }

    await clickSwitch("claude-mem-search-by-meaning-switch");
    expect(onToggleSearchByMeaning).toHaveBeenCalledWith(false);
    await clickSwitch("claude-mem-auto-update-switch");
    expect(onToggleAutoUpdate).toHaveBeenCalledWith(false);
    await clickSwitch("claude-mem-redact-switch");
    expect(onToggleRedact).toHaveBeenCalledWith(true);
    await clickSwitch("claude-mem-rules-inject-switch");
    expect(onToggleRulesInject).toHaveBeenCalledWith(true);

    await clickSwitch("claude-mem-check-plugin-update");
    expect(onCheckPluginUpdate).toHaveBeenCalledTimes(1);
    await clickSwitch("claude-mem-upgrade-plugin");
    expect(onUpgradePlugin).toHaveBeenCalledTimes(1);
  });

  it("exposes separate uninstall actions that keep or delete memory data", async () => {
    const onUninstall = vi.fn();
    mountView({
      onToggleSearchByMeaning: vi.fn(),
      onToggleRedact: vi.fn(),
      onToggleRulesInject: vi.fn(),
      onUninstall,
    });

    const clickButton = async (testId: string) => {
      const button = container?.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      expect(button).toBeTruthy();
      await act(async () => {
        button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    };

    await clickButton("claude-mem-uninstall-keep-data");
    expect(onUninstall).toHaveBeenNthCalledWith(1, { deleteData: false });
    await clickButton("claude-mem-uninstall-delete-data");
    expect(onUninstall).toHaveBeenNthCalledWith(2, { deleteData: true });
  });
});
