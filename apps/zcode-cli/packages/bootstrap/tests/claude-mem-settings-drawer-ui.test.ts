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
  databaseSizeBytes: 14_889_779,
  observationRetentionDays: 90,
  maxObservationsPerProject: 1500,
  toolUsesRetentionDays: 7,
  searchByMeaning: true,
  autoUpdateEnabled: true,
  toolUsesSearchEnabled: false,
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
  statusOverride?: Partial<ClaudeMemStatus>;
  onToggleSearchByMeaning: (enabled: boolean) => void;
  onToggleRedact: (enabled: boolean) => void;
  onToggleRulesInject: (enabled: boolean) => void;
  onToggleAutoUpdate?: (enabled: boolean) => void;
  onToggleToolUsesSearch?: (enabled: boolean) => void;
  onPruneStorage?: () => void;
  onClearProject?: (project: string) => void;
  onUpgradeBun?: () => Promise<void> | void;
  onCheckPluginUpdate?: () => void;
  onUpgradePlugin?: () => void;
  onUninstall?: (options?: { readonly deleteData?: boolean }) => void;
}) {
  const { statusOverride, ...rest } = handlers;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      createElement(ClaudeMemSettingsView, {
        isDesktop: true,
        status: statusOverride ? { ...readyStatus, ...statusOverride } : readyStatus,
        projects: [{ project: "demo-repo", observationCount: 12 }],
        modelOptions: [
          {
            providerId: "zai-provider",
            modelId: "glm-5",
            providerLabel: "Z.ai",
            modelLabel: "GLM-5",
          },
        ],
        defaultDrawerOpen: true,
        ...rest,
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
    const onToggleToolUsesSearch = vi.fn();
    const onPruneStorage = vi.fn();
    const onClearProject = vi.fn();
    const onCheckPluginUpdate = vi.fn();
    const onUpgradePlugin = vi.fn();
    mountView({
      onToggleSearchByMeaning,
      onToggleRedact,
      onToggleRulesInject,
      onToggleAutoUpdate,
      onToggleToolUsesSearch,
      onPruneStorage,
      onClearProject,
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
    for (const testId of [
      "claude-mem-tool-uses-search-switch",
      "claude-mem-redact-switch",
      "claude-mem-rules-inject-switch",
    ]) {
      const element = container?.querySelector(`[data-testid="${testId}"]`);
      expect(element?.getAttribute("aria-checked")).toBe("false");
    }
    expect(container?.querySelector('[data-testid="claude-mem-db-size"]')?.textContent).toContain(
      "14.2 MB",
    );

    await clickSwitch("claude-mem-search-by-meaning-switch");
    expect(onToggleSearchByMeaning).toHaveBeenCalledWith(false);
    await clickSwitch("claude-mem-auto-update-switch");
    expect(onToggleAutoUpdate).toHaveBeenCalledWith(false);
    await clickSwitch("claude-mem-tool-uses-search-switch");
    expect(onToggleToolUsesSearch).toHaveBeenCalledWith(true);
    await clickSwitch("claude-mem-redact-switch");
    expect(onToggleRedact).toHaveBeenCalledWith(true);
    await clickSwitch("claude-mem-rules-inject-switch");
    expect(onToggleRulesInject).toHaveBeenCalledWith(true);

    await clickSwitch("claude-mem-prune-storage");
    expect(onPruneStorage).toHaveBeenCalledTimes(1);
    await clickSwitch("claude-mem-clear-project");
    expect(onClearProject).toHaveBeenCalledWith("demo-repo");
    await clickSwitch("claude-mem-check-plugin-update");
    expect(onCheckPluginUpdate).toHaveBeenCalledTimes(1);
    await clickSwitch("claude-mem-upgrade-plugin");
    expect(onUpgradePlugin).toHaveBeenCalledTimes(1);
  });

  it("shows Bun upgrade failure inline inside the Windows Bun warning banner", async () => {
    mountView({
      statusOverride: { bunVersion: "1.3.12", bunLeakWarning: true },
      onToggleSearchByMeaning: vi.fn(),
      onToggleRedact: vi.fn(),
      onToggleRulesInject: vi.fn(),
      onUpgradeBun: async () => {
        throw new Error("proxy download failed");
      },
    });
    await clickSwitch("claude-mem-upgrade-bun");
    const errEl = container?.querySelector(
      '[data-testid="claude-mem-bun-leak-warning"] [data-testid="claude-mem-bun-upgrade-error"]',
    );
    expect(errEl?.textContent).toContain("proxy download failed");
  });

  it("confirms uninstall actions after click and keeps or deletes memory data per user choice", async () => {
    const onUninstall = vi.fn();
    mountView({
      onToggleSearchByMeaning: vi.fn(),
      onToggleRedact: vi.fn(),
      onToggleRulesInject: vi.fn(),
      onUninstall,
    });

    const findButton = (testId: string) =>
      document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    const clickButton = async (testId: string) => {
      const button = findButton(testId);
      expect(button).toBeTruthy();
      await act(async () => {
        button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    };

    // 点击卸载入口只弹确认面板，不能立即执行卸载。
    await clickButton("claude-mem-uninstall-keep-data");
    expect(onUninstall).not.toHaveBeenCalled();
    expect(
      document
        .querySelector('[data-testid="claude-mem-uninstall-confirm"]')
        ?.getAttribute("data-delete-data"),
    ).toBe("false");

    // 取消后不卸载，确认面板关闭。
    await clickButton("claude-mem-uninstall-confirm-cancel");
    expect(onUninstall).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="claude-mem-uninstall-confirm"]')).toBeNull();

    // 删除数据入口确认后带 deleteData: true 执行。
    await clickButton("claude-mem-uninstall-delete-data");
    expect(onUninstall).not.toHaveBeenCalled();
    expect(
      document
        .querySelector('[data-testid="claude-mem-uninstall-confirm"]')
        ?.getAttribute("data-delete-data"),
    ).toBe("true");
    await clickButton("claude-mem-uninstall-confirm-action");
    expect(onUninstall).toHaveBeenNthCalledWith(1, { deleteData: true });

    // 保留数据入口确认后带 deleteData: false 执行。
    await clickButton("claude-mem-uninstall-keep-data");
    expect(onUninstall).toHaveBeenCalledTimes(1);
    await clickButton("claude-mem-uninstall-confirm-action");
    expect(onUninstall).toHaveBeenNthCalledWith(2, { deleteData: false });
    expect(onUninstall).toHaveBeenCalledTimes(2);
  });
});
