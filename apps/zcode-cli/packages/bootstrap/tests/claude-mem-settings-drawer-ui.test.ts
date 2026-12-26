// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaudeMemObservation, ClaudeMemStatus } from "@zcode/shared";
import { ClaudeMemSettingsView } from "../../../../../packages/ui/src/settings/ClaudeMemSettingsView.tsx";
import { ClaudeMemMemoryBrowser } from "../../../../../packages/ui/src/settings/ClaudeMemMemoryBrowser.tsx";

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
  onDiagnose?: () => Promise<import("@zcode/shared").ClaudeMemDiagnosticsResult | null> | import("@zcode/shared").ClaudeMemDiagnosticsResult | null;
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

  it("renders always-visible diagnose button and expands structured 4-step E2E diagnostic results", async () => {
    const onDiagnose = vi.fn(async () => ({
      ok: false,
      checkedAt: "2026-12-26T04:30:00.000Z",
      durationMs: 420,
      checks: [
        { id: "config" as const, status: "pass" as const, durationMs: 8, detail: "Z.ai / GLM-5" },
        { id: "worker" as const, status: "pass" as const, durationMs: 12, detail: "127.0.0.1:37877 · v17.20.5" },
        { id: "storage_roundtrip" as const, status: "pass" as const, durationMs: 35, detail: "write → read → delete OK (0)" },
        { id: "observer_model" as const, status: "fail" as const, durationMs: 365, detail: "Z.ai / GLM-5", error: "HTTP 401: invalid api key" },
      ],
    }));
    mountView({
      onToggleSearchByMeaning: vi.fn(),
      onToggleRedact: vi.fn(),
      onToggleRulesInject: vi.fn(),
      onDiagnose,
    });

    const diagnoseButton = container?.querySelector<HTMLElement>(
      '[data-testid="claude-mem-diagnose"]',
    );
    expect(diagnoseButton).toBeTruthy();
    await act(async () => {
      diagnoseButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onDiagnose).toHaveBeenCalledTimes(1);

    const panel = container?.querySelector('[data-testid="claude-mem-diagnostics-panel"]');
    expect(panel).toBeTruthy();
    expect(panel?.getAttribute("data-diagnostics-ok")).toBe("false");
    expect(
      panel?.querySelector('[data-testid="claude-mem-diagnostic-storage_roundtrip"]')?.getAttribute("data-status"),
    ).toBe("pass");
    expect(
      panel?.querySelector('[data-testid="claude-mem-diagnostic-observer_model"]')?.textContent,
    ).toContain("HTTP 401: invalid api key");
  });
});

describe("claude-mem memory browser project drilldown and type filter", () => {
  async function mountBrowser(props: Record<string, unknown>) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(ClaudeMemMemoryBrowser, {
          projects: [
            {
              project: "demo-repo",
              observationCount: 2,
              promptCount: 1,
              summaryCount: 1,
              totalCount: 4,
              updatedAt: 1_700_000_000_000,
            },
            {
              project: "draft-123",
              observationCount: 1,
              promptCount: 0,
              summaryCount: 0,
              totalCount: 1,
            },
          ],
          ...props,
        }),
      );
    });
  }

  async function clickElement(element: Element | null) {
    expect(element).toBeTruthy();
    await act(async () => {
      element?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("renders async project list with draft badge, clear confirmation and never freezes initial projects", async () => {
    const onClearProject = vi.fn(async () => undefined);
    const onRefresh = vi.fn();
    const onSearch = vi.fn(async () => ({
      observations: [],
      total: 0,
      limit: 20,
      offset: 0,
      typeCounts: {},
      allTypesTotal: 0,
    }));
    await mountBrowser({ projects: [], onClearProject, onRefresh, onSearch });
    expect(container?.textContent).toContain("还没有记录任何项目记忆。");

    // 异步到达的 projects 必须立即渲染（修复旧 useState 冻结空数组 Bug）。
    await act(async () => {
      root?.render(
        createElement(ClaudeMemMemoryBrowser, {
          projects: [
            {
              project: "demo-repo",
              observationCount: 2,
              promptCount: 1,
              summaryCount: 1,
              totalCount: 4,
              updatedAt: 1_700_000_000_000,
            },
            {
              project: "draft-123",
              observationCount: 1,
              promptCount: 0,
              summaryCount: 0,
              totalCount: 1,
            },
          ],
          onClearProject,
          onRefresh,
          onSearch,
        }),
      );
    });
    expect(container?.querySelector('[data-testid="claude-mem-project-row-demo-repo"]')).toBeTruthy();
    expect(container?.querySelector('[data-testid="claude-mem-project-row-draft-123"]')).toBeTruthy();
    expect(container?.textContent).toContain("草稿会话");
    expect(container?.textContent).toContain("共 4 条");

    // 点击一级清理按钮：先弹二次确认，不立即回调。
    await clickElement(
      container?.querySelector('[data-testid="claude-mem-project-clear-button-demo-repo"]') ?? null,
    );
    expect(onClearProject).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="claude-mem-clear-project-confirm"]'),
    ).toBeTruthy();
    await clickElement(
      document.querySelector('[data-testid="claude-mem-clear-project-confirm-action"]'),
    );
    expect(onClearProject).toHaveBeenCalledWith("demo-repo");
  });

  it("drills into a project, renders type filter counts, badges and deletes with recordKind", async () => {
    const observations: ClaudeMemObservation[] = [
      {
        id: "1",
        project: "demo-repo",
        recordKind: "prompt",
        type: "prompt",
        title: "Prompt title",
        text: "Prompt body",
        createdAt: 1_700_000_000_000,
      },
      {
        id: "1",
        project: "demo-repo",
        recordKind: "observation",
        type: "bugfix",
        title: "Bugfix title",
        text: "Fix details",
        createdAt: 1_700_000_000_100,
      },
    ];
    const searchCalls: Array<Record<string, unknown>> = [];
    const onSearch = vi.fn(async (input: Record<string, unknown>) => {
      searchCalls.push(input);
      return {
        observations,
        total: 2,
        limit: 20,
        offset: 0,
        typeCounts: { bugfix: 1, feature: 1, prompt: 1, summary: 1 },
        allTypesTotal: 4,
      };
    });
    const onDeleteObservation = vi.fn(async () => true);
    const onGetObservation = vi.fn(async (id: string) => observations.find((item) => item.id === id) ?? null);
    await mountBrowser({ onSearch, onDeleteObservation, onGetObservation });

    await clickElement(
      container?.querySelector('[data-testid="claude-mem-project-row-demo-repo"] button'),
    );
    expect(container?.querySelector('[data-testid="claude-mem-back-to-projects"]')).toBeTruthy();
    const typeSelect = container?.querySelector<HTMLSelectElement>(
      '[data-testid="claude-mem-type-filter"]',
    );
    expect(typeSelect).toBeTruthy();
    const optionLabels = [...(typeSelect?.options ?? [])].map((option) => option.textContent);
    expect(optionLabels).toEqual(
      expect.arrayContaining(["所有类型 (4)", "提示词 (1)", "摘要 (1)", "错误修复 (1)", "功能 (1)"]),
    );

    // 切换类型后请求透传 type，且返回的 typeCounts 其余类型计数保持不归零。
    await act(async () => {
      if (typeSelect) {
        typeSelect.value = "bugfix";
        typeSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    expect(searchCalls.some((call) => call.type === "bugfix" && call.project === "demo-repo")).toBe(
      true,
    );
    expect([...(typeSelect?.options ?? [])].map((option) => option.textContent)).toEqual(
      expect.arrayContaining(["提示词 (1)", "摘要 (1)", "错误修复 (1)", "功能 (1)"]),
    );

    // 类型徽章渲染（中文语义名）。
    const badges = [...(container?.querySelectorAll('[data-testid^="claude-mem-type-badge-"]') ?? [])].map(
      (el) => el.textContent,
    );
    expect(badges).toEqual(expect.arrayContaining(["提示词", "错误修复"]));

    // 删除 prompt 记录传入 recordKind: "prompt"。
    const promptDelete = container?.querySelector(
      '[data-testid="claude-mem-observation-row-1"][data-record-kind="prompt"] [data-testid="claude-mem-delete-button-1"]',
    );
    await clickElement(promptDelete ?? null);
    expect(onDeleteObservation).toHaveBeenCalledWith("1", { recordKind: "prompt" });
  });
});
