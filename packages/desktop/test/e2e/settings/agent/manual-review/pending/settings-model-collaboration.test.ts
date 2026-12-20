import { join } from "node:path";
import {
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL_ITEM,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER_ITEM,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SAVE,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT,
  TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT_ERROR,
  TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  clickTestIdByWebDriver,
  pinE2ELocale,
  readSettings,
  setInputValueByTestIdDom,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import {
  getUpstreamApiKey,
  UPSTREAM_MODEL,
  UPSTREAM_PROVIDER_ID,
} from "#e2e/helpers/upstream-provider";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

// 用例定义见 docs/testing/model-collaboration-settings-e2e-coverage-matrix.md（SMC01–SMC05）。
const nav = testId(TID_SETTINGS_SECTION_NAV, "modelCollaboration");
const page = () => $(`[data-testid="${TID_SETTINGS_PAGE}"]`);
const deciderSwitch = () => $(`[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH}"]`);
const cancellationSwitch = () =>
  $(`[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH}"]`);
const providerTrigger = () =>
  $(`[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER}"]`);
const modelTrigger = () => $(`[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL}"]`);
const endpointInput = () =>
  $(`[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT}"]`);
const timeoutInput = () => $(`[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT}"]`);
const confidenceInput = () =>
  $(`[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE}"]`);
const saveButton = () => $(`[data-testid="${TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SAVE}"]`);
const VALID_ENDPOINT = "/api/v1/custom-decisions";
const VALID_TIMEOUT = "2300";
const VALID_CONFIDENCE = "0.82";

describe("模型与协作设置：入口 Decider 与精准取消开关", () => {
  before(async () => {
    await prepareV4ConversationE2E();
    await pinE2ELocale("zh-CN");
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
      timeout: 15_000,
      timeoutMsg: "没有找到设置入口按钮",
    });
    await page().waitForDisplayed({ timeout: 15_000 });
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("SMC01：模型与协作位于 Agent 能力分组，Decider 与精准取消默认关闭且互不联动", async () => {
    await clickTestIdByDom(nav, {
      timeout: 15_000,
      timeoutMsg: "设置页没有出现模型与协作分区入口",
    });
    expect(await $(`[data-testid="${nav}"][aria-current="page"]`).isExisting()).toBe(true);
    expect(
      await $(`[data-testid="${nav}"]`)
        .$('./ancestor::*[@role="group"][1]')
        .getAttribute("aria-labelledby"),
    ).toBe("settings-sidebar-group-agentCapabilities");
    expect(await page().getText()).toContain("模型与协作");
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH, {
      timeout: 30_000,
      timeoutMsg: "模型与协作页没有渲染入口 Decider 开关",
    });
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH);

    expect(await deciderSwitch().getAttribute("aria-checked")).toBe("false");
    expect(await cancellationSwitch().getAttribute("aria-checked")).toBe("false");
    const initial = await readSettings();
    expect(initial.entryDecider?.enabled).not.toBe(true);
    expect(initial.workerToolCancellationEnabled).not.toBe(true);

    await cancellationSwitch().click();
    await waitForSettings(
      (settings) => settings.workerToolCancellationEnabled === true,
      "workerToolCancellationEnabled 没有写入 setting.json",
    );
    expect(await cancellationSwitch().getAttribute("aria-checked")).toBe("true");
    expect(await deciderSwitch().getAttribute("aria-checked")).toBe("false");
    const afterToggle = await readSettings();
    expect(afterToggle.entryDecider?.enabled).not.toBe(true);
  });

  it("SMC02：Decider 表单安全校验阻止非法保存，有效配置精确落盘且不暴露凭据", async () => {
    await clickTestIdByDom(nav);
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH);

    // 缺省关闭 → 启用但未配置供应商/模型：拦截保存。
    await deciderSwitch().click();
    expect(await deciderSwitch().getAttribute("aria-checked")).toBe("true");
    await saveButton().click();
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER_ERROR);
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL_ERROR);
    expect((await readSettings()).entryDecider?.enabled).not.toBe(true);

    // 选择已配置的本地 E2E 供应商与模型。
    await selectByTestId(
      TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER,
      testId(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER_ITEM, UPSTREAM_PROVIDER_ID),
    );
    await browser.waitUntil(
      async () =>
        (await providerTrigger().getAttribute("data-current-value")) === UPSTREAM_PROVIDER_ID,
      { timeout: 15_000, timeoutMsg: "入口 Decider 供应商没有切换" },
    );
    await selectByTestId(
      TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL,
      testId(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL_ITEM, UPSTREAM_MODEL),
    );
    await browser.waitUntil(
      async () => (await modelTrigger().getAttribute("data-current-value")) === UPSTREAM_MODEL,
      { timeout: 15_000, timeoutMsg: "入口 Decider 模型没有切换" },
    );

    // 非法同源路径：绝对地址、协议相对地址与反斜杠。
    for (const invalidEndpoint of [
      "https://evil.example/api/v1/decisions",
      "//evil.example/api/v1/decisions",
      "/api\\decisions",
    ]) {
      await setInputValueByTestIdDom(
        TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT,
        invalidEndpoint,
      );
      await saveButton().click();
      await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT_ERROR);
      expect((await readSettings()).entryDecider?.enabled).not.toBe(true);
    }

    // 越界/非整数超时与越界阈值：继续拦截保存。
    await setInputValueByTestIdDom(
      TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT,
      VALID_ENDPOINT,
    );
    for (const invalidTimeout of ["99", "30001", "1500.5", "abc"]) {
      await setInputValueByTestIdDom(
        TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT,
        invalidTimeout,
      );
      await saveButton().click();
      await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT_ERROR);
      expect((await readSettings()).entryDecider?.enabled).not.toBe(true);
    }
    await setInputValueByTestIdDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT, VALID_TIMEOUT);
    for (const invalidConfidence of ["-0.1", "1.1", "abc"]) {
      await setInputValueByTestIdDom(
        TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE,
        invalidConfidence,
      );
      await saveButton().click();
      await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE_ERROR);
      expect((await readSettings()).entryDecider?.enabled).not.toBe(true);
    }

    // 有效配置（带首尾空格检查归一化）保存并精确落盘。
    await setInputValueByTestIdDom(
      TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT,
      `  ${VALID_ENDPOINT}  `,
    );
    await setInputValueByTestIdDom(
      TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE,
      VALID_CONFIDENCE,
    );
    await saveButton().click();
    await waitForSettings(
      (settings) =>
        settings.entryDecider?.enabled === true &&
        settings.entryDecider?.providerId === UPSTREAM_PROVIDER_ID &&
        settings.entryDecider?.model === UPSTREAM_MODEL &&
        settings.entryDecider?.endpointPath === VALID_ENDPOINT &&
        settings.entryDecider?.timeoutMs === Number(VALID_TIMEOUT) &&
        settings.entryDecider?.confidenceThreshold === Number(VALID_CONFIDENCE),
      "入口 Decider 有效配置没有精确写入 setting.json",
    );
    const saved = await readSettings();
    expect(saved.entryDecider).toEqual({
      enabled: true,
      providerId: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      endpointPath: VALID_ENDPOINT,
      timeoutMs: Number(VALID_TIMEOUT),
      confidenceThreshold: Number(VALID_CONFIDENCE),
    });
    // 入口 Decider 保存不联动精准取消开关。
    expect(saved.workerToolCancellationEnabled).toBe(true);
    expect(JSON.stringify(saved.entryDecider)).not.toMatch(/apiKey|authorization|secret|key"/iu);
    expect(await page().getText()).not.toContain(getUpstreamApiKey());
  });

  it("SMC03：保存后离开重开与刷新均恢复配置，精准取消开关可独立关闭并持久化", async () => {
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, { timeout: 15_000 });
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 15_000 });
    await $(`[data-testid="${nav}"][aria-current="page"]`).waitForExist({ timeout: 15_000 });
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH);
    await assertDeciderUiRestored();

    await browser.refresh();
    await waitForTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 30_000 });
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, { timeout: 15_000 });
    await waitForTestIdByDom(TID_SETTINGS_PAGE, { timeout: 15_000 });
    await clickTestIdByDom(nav, { timeout: 15_000 });
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH);
    await assertDeciderUiRestored();

    // 精准取消独立关闭：只改自身布尔值，不改入口 Decider。
    const beforeCancellation = (await readSettings()).entryDecider;
    await cancellationSwitch().click();
    await waitForSettings(
      (settings) => settings.workerToolCancellationEnabled === false,
      "workerToolCancellationEnabled 关闭没有写入 setting.json",
    );
    const afterCancellation = await readSettings();
    expect(afterCancellation.entryDecider).toEqual(beforeCancellation);
    expect(await deciderSwitch().getAttribute("aria-checked")).toBe("true");
    expect(await cancellationSwitch().getAttribute("aria-checked")).toBe("false");
  });

  it("SMC04：关闭 Decider 并清空可选路径后字段移除，其他设置保持不变", async () => {
    await clickTestIdByDom(nav);
    await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH);
    await deciderSwitch().click();
    expect(await deciderSwitch().getAttribute("aria-checked")).toBe("false");
    await setInputValueByTestIdDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT, "");
    await saveButton().click();
    await waitForSettings(
      (settings) =>
        settings.entryDecider?.enabled === false &&
        !Object.hasOwn(settings.entryDecider ?? {}, "endpointPath"),
      "关闭 Decider 并清空路径后 setting.json 没有清理 endpointPath",
    );
    const saved = await readSettings();
    expect(saved.entryDecider).toEqual({
      enabled: false,
      providerId: UPSTREAM_PROVIDER_ID,
      model: UPSTREAM_MODEL,
      timeoutMs: Number(VALID_TIMEOUT),
      confidenceThreshold: Number(VALID_CONFIDENCE),
    });
    expect(saved.workerToolCancellationEnabled).toBe(false);
  });

  it("SMC05：宽窄屏、深浅主题与中英文下可读且不横向溢出", async function () {
    this.timeout(240_000);
    const classes = await browser.execute(() =>
      [...document.documentElement.classList].filter((value) => value.startsWith("platform-")),
    );
    try {
      for (const width of [1200, 390]) {
        await browser.electron.execute(async (electron, width) => {
          const window = electron.BrowserWindow.getAllWindows().find((candidate) =>
            candidate.isVisible(),
          );
          if (!window) throw new Error("No visible renderer");
          if (!window.webContents.debugger.isAttached()) window.webContents.debugger.attach("1.3");
          await window.webContents.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
            width,
            height: 844,
            deviceScaleFactor: 1,
            mobile: false,
          });
        }, width);
        await browser.execute(
          (width, classes) => {
            for (const value of classes)
              document.documentElement.classList.toggle(value, width !== 390);
          },
          width,
          classes,
        );
        for (const theme of ["zai-light", "zai-dark"]) {
          for (const locale of ["zh-CN", "en-US"]) {
            await browser.execute(
              (theme, locale) => {
                const actions = (
                  window as typeof window & {
                    __testActions?: {
                      setTheme(value: string): void;
                      setLocale(value: string): void;
                    };
                  }
                ).__testActions;
                if (!actions) throw new Error("Missing UI test actions");
                actions.setTheme(theme);
                actions.setLocale(locale);
              },
              theme,
              locale,
            );
            await browser.waitUntil(() =>
              browser.execute(
                (theme, locale) =>
                  document.documentElement.classList.contains(`theme-${theme}`) &&
                  document.documentElement.lang === locale,
                theme,
                locale,
              ),
            );
            await clickTestIdByDom(nav);
            await waitForTestIdByDom(TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH);
            const pageText = await page().getText();
            if (locale === "zh-CN") {
              expect(pageText).toContain("模型与协作");
              expect(pageText).toContain("入口 Decider");
              expect(pageText).toContain("长耗时工具精准取消");
            } else {
              expect(pageText).toContain("Models & collaboration");
              expect(pageText).toContain("Entry Decider");
              expect(pageText).toContain("Precise cancellation for long-running tools");
            }
            for (const target of [
              TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH,
              TID_SETTINGS_MODEL_COLLABORATION_DECIDER_PROVIDER,
              TID_SETTINGS_MODEL_COLLABORATION_DECIDER_MODEL,
              TID_SETTINGS_MODEL_COLLABORATION_DECIDER_ENDPOINT,
              TID_SETTINGS_MODEL_COLLABORATION_DECIDER_TIMEOUT,
              TID_SETTINGS_MODEL_COLLABORATION_DECIDER_CONFIDENCE,
              TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SAVE,
              TID_SETTINGS_MODEL_COLLABORATION_TOOL_CANCELLATION_SWITCH,
            ]) {
              await $(`[data-testid="${target}"]`).scrollIntoView();
              const bounds = await browser.execute((target) => {
                const element = document.querySelector(`[data-testid="${target}"]`);
                if (!element) return null;
                const rect = element.getBoundingClientRect();
                return {
                  left: rect.left,
                  right: rect.right,
                  width: window.innerWidth,
                  scrollWidth: document.documentElement.scrollWidth,
                };
              }, target);
              if (!bounds) throw new Error(`Missing control ${target}`);
              expect(bounds.left).toBeGreaterThanOrEqual(0);
              expect(bounds.right).toBeLessThanOrEqual(bounds.width + 1);
              expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.width + 1);
            }
            await browser.execute((target) => {
              document
                .querySelector<HTMLElement>(`[data-testid="${target}"]`)
                ?.scrollIntoView({ block: "center" });
            }, TID_SETTINGS_MODEL_COLLABORATION_DECIDER_SWITCH);
            await browser.saveScreenshot(
              join(
                process.env.ZCODE_E2E_ARTIFACT_DIR!,
                `model-collaboration-${width}-${theme}-${locale}.png`,
              ),
            );
          }
        }
      }
    } finally {
      await browser.execute(
        (classes) => document.documentElement.classList.add(...classes),
        classes,
      );
      await browser.electron.execute(async (electron) => {
        const window = electron.BrowserWindow.getAllWindows().find((candidate) =>
          candidate.isVisible(),
        );
        if (window?.webContents.debugger.isAttached())
          await window.webContents.debugger.sendCommand("Emulation.clearDeviceMetricsOverride");
      });
    }
  });
});

async function selectByTestId(triggerId: string, itemId: string) {
  await waitForTestIdByDom(triggerId, {
    timeout: 15_000,
    timeoutMsg: `没有找到下拉触发器 ${triggerId}`,
  });
  await clickTestIdByWebDriver(triggerId, {
    timeout: 15_000,
    timeoutMsg: `下拉触发器不可点击 ${triggerId}`,
  });
  await waitForTestIdByDom(itemId, {
    timeout: 15_000,
    timeoutMsg: `下拉菜单没有出现选项 ${itemId}`,
  });
  await clickTestIdByWebDriver(itemId, {
    timeout: 15_000,
    timeoutMsg: `下拉选项不可点击 ${itemId}`,
  });
}

async function waitForSettings(
  predicate: (settings: Awaited<ReturnType<typeof readSettings>>) => boolean,
  timeoutMsg: string,
) {
  await browser.waitUntil(async () => predicate(await readSettings()), {
    timeout: 15_000,
    timeoutMsg,
  });
}

async function assertDeciderUiRestored() {
  expect(await deciderSwitch().getAttribute("aria-checked")).toBe("true");
  expect(await cancellationSwitch().getAttribute("aria-checked")).toBe("true");
  expect(await providerTrigger().getAttribute("data-current-value")).toBe(UPSTREAM_PROVIDER_ID);
  expect(await modelTrigger().getAttribute("data-current-value")).toBe(UPSTREAM_MODEL);
  expect(await endpointInput().getValue()).toBe(VALID_ENDPOINT);
  expect(await timeoutInput().getValue()).toBe(VALID_TIMEOUT);
  expect(await confidenceInput().getValue()).toBe(VALID_CONFIDENCE);
}
