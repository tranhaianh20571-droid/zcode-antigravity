import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_V4_COLLAPSED_INTERACTION_QUEUE,
  TID_V4_INTERACTION_QUEUE_BAR,
  TID_V4_INTERACTION_QUEUE_COUNTER,
  TID_V4_INTERACTION_QUEUE_MENU_TRIGGER,
} from "@zcode/shared/test-ids";
import { readAgentSessionEventCounts } from "#e2e/helpers/agent-session-events";
import { getLatestUpstreamToolResultByToolCallId } from "#e2e/helpers/conversation-session-network";
import { clearAppData } from "#e2e/helpers/desktop-app";
import { resolveE2ERuntimePath } from "#e2e/helpers/e2e-runtime-paths";
import {
  getV4ConfigProjection,
  hasV4PermissionDialog,
  prepareV4ConversationE2E,
  sendV4Prompt,
  setDefaultExecutionPolicyViaSettings,
  switchV4Mode,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4Pane,
  waitForV4PermissionDialog,
} from "#e2e/helpers/v4-conversation";

const CASE = "conversation-session-intent-strict-permission";
const DIRECT_WRITE_MARKER = "E2E_INTENT_DIRECT_WRITE";
const COMMAND_RUN_MARKER = "E2E_INTENT_COMMAND_RUN";
const COMMAND_RUN_NEXT_MARKER = "E2E_INTENT_COMMAND_RUN_NEXT";
const WORKER_DISPATCH_MARKER = "E2E_INTENT_WORKER_DISPATCH";
const WORKER_CHILD_A_MARKER = "E2E_INTENT_WORKER_CHILD_A";
const NATIVE_YOLO_MARKER = "E2E_NATIVE_YOLO_DANGER";
const NATIVE_GUARDED_MARKER = "E2E_NATIVE_GUARDED_DANGER";
const DIRECT_WRITE_TOOL_ID = "toolu_e2e_intent_direct_write";

const DISPATCH_TITLE_FRAGMENTS = ["确认派发执行子代理", "Confirm dispatching execution Worker"];
const COMMAND_RUN_TITLE_FRAGMENTS = ["允许本轮运行命令", "Allow commands for this turn"];
const DANGER_REASON_FRAGMENTS = [
  "危险命令需要单次确认",
  "Dangerous command requires a single confirmation",
];
const GENERIC_PERMISSION_TITLES = ["需要权限", "Permission required"];
const APPROVE_DISPATCH_FRAGMENTS = ["批准派发", "Approve dispatch"];
const WORKER_POLICY_FRAGMENTS = ["Build（修改前询问）", "Build (ask before changes)"];
const RAW_DIAGNOSTIC_FRAGMENTS = [
  "Intent mode requires",
  "Intent mode does not allow",
  "writable execution Worker",
  "Dangerous command requires your approval for this execution",
  "Tool has side effects and requires approval",
  "High risk tools require explicit approval",
  "mode.intent.",
  "intentWorkerDispatch",
  "intentCommandRun",
  "allow_intent",
  "allowIntent",
  "permissionSource",
  "effectivePermissionMode",
  "executionMode",
  "allow_once",
  "worker_dispatch",
  "source_files",
  "experiment_exec",
];

const caseRoot = () => resolveE2ERuntimePath(CASE);

interface PermissionDialogSnapshot {
  label: string;
  text: string;
  optionKinds: string[];
  optionTexts: string[];
  hasWorkerDispatchBlock: boolean;
  hasIntentCommandRunBlock: boolean;
}

function includesAny(text: string, fragments: readonly string[]): boolean {
  return fragments.some((fragment) => text.includes(fragment));
}

function expectNoRawDiagnostics(text: string) {
  for (const fragment of RAW_DIAGNOSTIC_FRAGMENTS) {
    expect(text).not.toContain(fragment);
  }
}

function readPermissionDialog(): Promise<PermissionDialogSnapshot | null> {
  return browser.execute(() => {
    const normalize = (value: string | null | undefined) =>
      (value ?? "")
        .replace(/\u00a0/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const collectVisibleText = (root: ParentNode | null | undefined): string => {
      if (!root) return "";
      const parts = [root instanceof HTMLElement ? root.innerText || "" : ""];
      for (const element of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
        // CodeBlock / @pierre/diffs 在 Shadow DOM 内绘制代码正文；innerText 不含 Shadow 内容。
        if (element.shadowRoot) parts.push(element.shadowRoot.textContent || "");
      }
      return parts.join(" ");
    };
    const listbox =
      document.querySelector<HTMLElement>('[role="listbox"][data-permission-listbox="true"]') ??
      Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"]')).find((element) => {
        const label = normalize(element.getAttribute("aria-label"));
        return label === "Permission required" || label === "需要权限";
      });
    if (!listbox) return null;
    const dock =
      listbox.closest<HTMLElement>('[data-v4-composer-dock="true"]') ??
      listbox.closest<HTMLElement>('[data-testid="permission-dialog"]') ??
      listbox.parentElement;
    const options = Array.from(
      listbox.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
    );
    return {
      label: normalize(listbox.getAttribute("aria-label")),
      text: normalize(collectVisibleText(dock)),
      optionKinds: options.map((option) => option.dataset.permissionOptionKind ?? ""),
      optionTexts: options.map((option) => normalize(option.innerText)),
      hasWorkerDispatchBlock: Boolean(
        dock?.querySelector('[data-testid="permission-worker-dispatch-block"]'),
      ),
      hasIntentCommandRunBlock: Boolean(
        dock?.querySelector('[data-testid="permission-intent-command-run-block"]'),
      ),
    };
  });
}

function clickAllowOnce(): Promise<boolean> {
  return browser.execute(() => {
    const listbox = document.querySelector<HTMLElement>(
      '[role="listbox"][data-permission-listbox="true"]',
    );
    const button =
      listbox?.querySelector<HTMLButtonElement>(
        'button[role="option"][data-permission-option-kind="allowOnce"]',
      ) ?? listbox?.querySelector<HTMLButtonElement>('button[role="option"]');
    if (!button) return false;
    button.click();
    return true;
  });
}

function clickAllowTurn(): Promise<boolean> {
  return browser.execute(() => {
    const listbox = document.querySelector<HTMLElement>(
      '[role="listbox"][data-permission-listbox="true"]',
    );
    const button =
      listbox?.querySelector<HTMLButtonElement>(
        'button[role="option"][data-permission-option-kind="allowAlways"]',
      ) ?? listbox?.querySelector<HTMLButtonElement>('button[role="option"]');
    if (!button) return false;
    button.click();
    return true;
  });
}

async function waitForPermissionDialogClosed(timeout = 20_000) {
  await browser.waitUntil(async () => !(await hasV4PermissionDialog()), {
    timeout,
    timeoutMsg: "权限弹窗批准后没有关闭",
  });
}

async function waitForIdle(timeoutMsg: string) {
  await waitForV4ConversationState(
    (state) => state.state === "idle" && state.queueCount === 0,
    timeoutMsg,
  );
}

async function waitForCaseSession() {
  return waitForV4Pane(
    (snapshot) => Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
    "发送后没有绑定真实会话",
    60_000,
  );
}

function joinLines(content: string): string[] {
  return content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

describe("Intent 严格物理分层、同轮命令授权、Worker 派发与 Native 危险命令 E2E", () => {
  before(async () => {
    await mkdir(caseRoot(), { recursive: true });
  });

  afterEach(async () => {
    await rm(join(caseRoot(), "commands.log"), { force: true });
    await rm(join(caseRoot(), "direct-write.txt"), { force: true });
    await rm(join(caseRoot(), "yolo-danger-target"), { force: true, recursive: true });
    await rm(join(caseRoot(), "guard-danger-target"), { force: true, recursive: true });
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
    await rm(caseRoot(), { force: true, recursive: true });
  });

  it("Intent 主 Agent 直接写项目文件被权限层 deny 且不弹审批浮层", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    await switchV4Mode("intent");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).planEnabled === true, {
      timeout: 15_000,
      timeoutMsg: "切换 Intent 模式失败",
    });
    await rm(join(caseRoot(), "direct-write.txt"), { force: true });

    await sendV4Prompt(
      `${DIRECT_WRITE_MARKER}: write the project file directly without delegating.`,
    );
    const session = await waitForCaseSession();
    await waitForV4AssistantMessageContaining(`${DIRECT_WRITE_MARKER}_DONE`, 60_000);
    await waitForIdle("Intent 直改项目拒绝用例没有回到 idle");

    expect(await hasV4PermissionDialog()).toBe(false);
    const result = await getLatestUpstreamToolResultByToolCallId(DIRECT_WRITE_TOOL_ID);
    expect(result?.isError).toBe(true);
    expect(result?.content).toContain("execution Worker");
    await expect(readFile(join(caseRoot(), "direct-write.txt"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    const counts = await readAgentSessionEventCounts(session.sessionId!);
    expect(counts.permission_requested ?? 0).toBe(0);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
  });

  it("Intent + YOLO 命令三选项：allowOnce 仅放行单条、allowTurn 放行本轮、下一轮重新确认", async function () {
    this.timeout(240_000);
    await prepareV4ConversationE2E();
    await setDefaultExecutionPolicyViaSettings("yolo");
    await switchV4Mode("intent");
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "yolo" && projection.planEnabled === true;
      },
      { timeout: 15_000, timeoutMsg: "Intent + YOLO 组合没有生效" },
    );
    await rm(join(caseRoot(), "commands.log"), { force: true });

    await sendV4Prompt(`${COMMAND_RUN_MARKER}: run three experiment commands in this turn.`);
    const session = await waitForCaseSession();
    await waitForV4PermissionDialog(60_000);
    const firstDialog = await readPermissionDialog();
    expect(firstDialog).not.toBeNull();
    expect(COMMAND_RUN_TITLE_FRAGMENTS).toContain(firstDialog!.label);
    expect(firstDialog!.hasIntentCommandRunBlock).toBe(true);
    expect(firstDialog!.text).toContain("echo one");
    expect(firstDialog!.text).toContain("commands.log");
    // 三选项固定为 allowOnce（首项默认选中，wire kind allowOnce）/ allowTurn（wire kind allowAlways 占位排序，optionId=allowTurn）/ deny。
    expect(firstDialog!.optionKinds).toEqual(["allowOnce", "allowAlways", "deny"]);
    expect(firstDialog!.optionTexts).toHaveLength(3);
    expect(firstDialog!.optionTexts[0]).toMatch(/只允许这一条|Allow only this command/u);
    expect(firstDialog!.optionTexts[1]).toMatch(/允许本轮运行命令|Allow commands for this turn/u);
    expect(includesAny(firstDialog!.text, COMMAND_RUN_TITLE_FRAGMENTS)).toBe(true);
    expect(
      firstDialog!.optionTexts.some((text) =>
        /批准本次意图|Approve this intent|Always allow|始终允许/iu.test(text),
      ),
    ).toBe(false);
    expectNoRawDiagnostics(firstDialog!.text);
    expectNoRawDiagnostics(firstDialog!.optionTexts.join(" "));

    // 标题旁单个 ? 浮层集中展示策略效果（effect.*）与工作目录，Escape 只关浮层不关闭权限卡。
    const infoTrigger = await $('[data-testid="permission-intent-command-info-trigger"]');
    await infoTrigger.click();
    await browser.waitUntil(
      async () => {
        const pop = await $('[data-testid="permission-intent-command-info-popover"]');
        return (await pop.isExisting()) && (await pop.isDisplayed());
      },
      { timeout: 5_000, timeoutMsg: "标题旁 ? 补充说明浮层没有打开" },
    );
    const popInfo = await browser.execute(() => {
      const pop = document.querySelector('[data-testid="permission-intent-command-info-popover"]');
      const effect =
        pop?.querySelector('[data-testid="permission-intent-command-effect"]')?.textContent ?? "";
      const hasCwd = Boolean(pop?.querySelector('[data-testid="permission-intent-command-cwd"]'));
      return { effect, hasCwd };
    });
    expect(popInfo.effect).toMatch(/YOLO/u);
    expect(popInfo.hasCwd).toBe(true);
    await browser.keys("Escape");
    await browser.waitUntil(
      async () => {
        const pop = await $('[data-testid="permission-intent-command-info-popover"]');
        return !(await pop.isExisting()) || !(await pop.isDisplayed());
      },
      { timeout: 5_000, timeoutMsg: "Escape 没有关闭 ? 补充说明浮层" },
    );
    expect(await hasV4PermissionDialog()).toBe(true);

    // ① 点「只允许这一条」（allowOnce）：只执行 echo one，第二条非只读命令 echo two 重新弹窗。
    expect(await clickAllowOnce()).toBe(true);
    await waitForPermissionDialogClosed();
    await waitForV4PermissionDialog(60_000);
    const secondDialog = await readPermissionDialog();
    expect(secondDialog).not.toBeNull();
    expect(secondDialog!.hasIntentCommandRunBlock).toBe(true);
    expect(secondDialog!.text).toContain("echo two");
    expect(secondDialog!.optionKinds).toEqual(["allowOnce", "allowAlways", "deny"]);

    // ② 在第 2 张卡点「允许本轮运行命令」（allowTurn，第二项）：放行 echo two 且本轮 echo three 免重弹。
    expect(await clickAllowTurn()).toBe(true);
    await waitForPermissionDialogClosed();
    await waitForV4AssistantMessageContaining(`${COMMAND_RUN_MARKER}_DONE`, 60_000);
    await waitForIdle("Intent + YOLO 同轮命令用例没有回到 idle");

    expect(joinLines(await readFile(join(caseRoot(), "commands.log"), "utf8"))).toEqual([
      "one",
      "two",
      "three",
    ]);
    const firstCounts = await readAgentSessionEventCounts(session.sessionId!);
    expect(firstCounts.permission_requested ?? 0).toBe(2);
    expect(firstCounts.permission_resolved ?? 0).toBe(2);

    // ③ 下一轮（整轮授权已在轮末收回）：echo four 重新弹窗；选 allowTurn 放行后本轮结束仍只有 1 次新增询问。
    await sendV4Prompt(`${COMMAND_RUN_NEXT_MARKER}: run one more command on the next turn.`);
    await waitForV4PermissionDialog(60_000);
    const nextDialog = await readPermissionDialog();
    expect(nextDialog).not.toBeNull();
    expect(COMMAND_RUN_TITLE_FRAGMENTS).toContain(nextDialog!.label);
    expect(nextDialog!.hasIntentCommandRunBlock).toBe(true);
    expect(nextDialog!.text).toContain("echo four");
    expectNoRawDiagnostics(nextDialog!.text);
    expect(await clickAllowTurn()).toBe(true);
    await waitForPermissionDialogClosed();
    await waitForV4AssistantMessageContaining(`${COMMAND_RUN_NEXT_MARKER}_DONE`, 60_000);
    await waitForIdle("Intent 下一轮命令用例没有回到 idle");

    expect(joinLines(await readFile(join(caseRoot(), "commands.log"), "utf8"))).toEqual([
      "one",
      "two",
      "three",
      "four",
    ]);
    const totalCounts = await readAgentSessionEventCounts(session.sessionId!);
    expect(totalCounts.permission_requested ?? 0).toBe(3);
    expect(totalCounts.permission_resolved ?? 0).toBe(3);
  });

  it("Intent 派发可写 Worker 使用全本地化专用确认视图、收起胶囊与 T4 1 / 2 队列", async function () {
    this.timeout(240_000);
    await prepareV4ConversationE2E();
    await setDefaultExecutionPolicyViaSettings("build");
    await switchV4Mode("intent");
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "build" && projection.planEnabled === true;
      },
      { timeout: 15_000, timeoutMsg: "Intent + Build 组合没有生效" },
    );

    await sendV4Prompt(`${WORKER_DISPATCH_MARKER}: dispatch two workers in parallel.`);
    const session = await waitForCaseSession();
    await waitForV4PermissionDialog(60_000);
    const queueBar = $(`[data-testid="${TID_V4_INTERACTION_QUEUE_BAR}"]`);
    await queueBar.waitForDisplayed({ timeout: 30_000 });
    await browser.waitUntil(
      async () =>
        (await $(`[data-testid="${TID_V4_INTERACTION_QUEUE_COUNTER}"]`).getText()).trim() ===
        "1 / 2",
      { timeout: 15_000, timeoutMsg: "并行派发 Worker 没有形成 1 / 2 审批队列" },
    );
    const queueBarText = (await queueBar.getText()).replace(/\s+/g, " ").trim();
    expect(includesAny(queueBarText, DISPATCH_TITLE_FRAGMENTS)).toBe(true);
    expectNoRawDiagnostics(queueBarText);

    const dialog = await readPermissionDialog();
    expect(dialog).not.toBeNull();
    expect(DISPATCH_TITLE_FRAGMENTS).toContain(dialog!.label);
    expect(dialog!.hasWorkerDispatchBlock).toBe(true);
    expect(dialog!.text).toContain("builder-a");
    expect(dialog!.text).toContain("general-purpose");
    expect(dialog!.text).toContain("Prepare controller A");
    expect(dialog!.text).not.toContain("E2E_INTENT_WORKER_CHILD_A");
    expect(dialog!.text).toMatch(/Show full instructions|展开完整指令/u);
    expect(dialog!.text).toMatch(/current execution policy|当前执行策略/u);
    expect(includesAny(dialog!.text, WORKER_POLICY_FRAGMENTS)).toBe(true);
    // allowTurn 单轮派发授权以 wire kind allowAlways 排在 allowOnce 与 deny 之间（不渲染项目规则 badge），allowOnce 仍为首项。
    expect(dialog!.optionKinds).toEqual(["allowOnce", "allowAlways", "deny"]);
    expect(includesAny(dialog!.optionTexts.join(" "), APPROVE_DISPATCH_FRAGMENTS)).toBe(true);
    expect(dialog!.optionTexts.join(" ")).toMatch(
      /批准并允许本轮后续派发|Approve and allow dispatches this turn/u,
    );
    expect(dialog!.optionTexts.some((text) => /Always allow|始终允许/iu.test(text))).toBe(false);
    expect(
      dialog!.optionTexts.some((text) => /批准本次意图|Approve this intent/iu.test(text)),
    ).toBe(false);
    expectNoRawDiagnostics(dialog!.text);
    expectNoRawDiagnostics(dialog!.optionTexts.join(" "));

    // 展开完整指令后可见完整任务说明，但不直接泄露原始诊断句。
    const promptToggle = await $('[data-testid="permission-worker-dispatch-prompt-toggle"]');
    await promptToggle.click();
    const fullTask = await $('[data-testid="permission-worker-dispatch-full-task"]');
    await fullTask.waitForDisplayed({ timeout: 10_000 });
    expect(await fullTask.getText()).toContain(WORKER_CHILD_A_MARKER);

    // 收起胶囊标题与排队计数同样本地化。
    await $('[data-testid="permission-collapse-button"]').click();
    const capsule = $('[data-testid="v4-collapsed-interaction-capsule"]');
    await capsule.waitForDisplayed({ timeout: 15_000 });
    await $(`[data-testid="${TID_V4_COLLAPSED_INTERACTION_QUEUE}"]`).waitForDisplayed({
      timeout: 15_000,
    });
    const capsuleTitle = (await $('[data-testid="v4-collapsed-interaction-title"]').getText())
      .replace(/\s+/g, " ")
      .trim();
    expect(DISPATCH_TITLE_FRAGMENTS).toContain(capsuleTitle);
    const capsuleText = (await capsule.getText()).replace(/\s+/g, " ").trim();
    expect(capsuleText).toContain("1 / 2");
    expectNoRawDiagnostics(capsuleText);

    // T4 下拉直选列表的摘要同样本地化。
    const queueItemSelector =
      '[data-testid^="v4-interaction-queue-item-"]:not([data-testid$="-collapsed"]):not([data-testid$="-draft"])';
    await $(`[data-testid="${TID_V4_INTERACTION_QUEUE_MENU_TRIGGER}"]`).click();
    await browser.waitUntil(
      async () =>
        browser.execute(
          (selector) => document.querySelectorAll(selector).length >= 2,
          queueItemSelector,
        ),
      { timeout: 15_000, timeoutMsg: "T4 队列下拉没有列出两条 Worker 审批" },
    );
    const queueItemTexts = await browser.execute(
      (selector) =>
        Array.from(document.querySelectorAll<HTMLElement>(selector)).map((element) =>
          (element.innerText || "").replace(/\s+/g, " ").trim(),
        ),
      queueItemSelector,
    );
    expect(queueItemTexts).toHaveLength(2);
    for (const itemText of queueItemTexts) {
      expect(includesAny(itemText, DISPATCH_TITLE_FRAGMENTS)).toBe(true);
      expectNoRawDiagnostics(itemText);
    }
    await browser.keys("Escape");

    // 展开恢复派发弹窗并逐个批准并行 Worker。
    await $('[data-testid="v4-collapsed-interaction-expand"]').click();
    await waitForV4PermissionDialog(30_000);
    await queueBar.waitForDisplayed({ timeout: 15_000 });
    expect(await clickAllowOnce()).toBe(true);
    await queueBar.waitForExist({ reverse: true, timeout: 20_000 });
    await waitForV4PermissionDialog(30_000);
    const secondDialog = await readPermissionDialog();
    expect(secondDialog).not.toBeNull();
    expect(DISPATCH_TITLE_FRAGMENTS).toContain(secondDialog!.label);
    expect(secondDialog!.text).toContain("builder-b");
    expect(secondDialog!.text).toContain("Prepare controller B");
    expectNoRawDiagnostics(secondDialog!.text);
    expect(await clickAllowOnce()).toBe(true);
    await waitForPermissionDialogClosed();
    await waitForV4AssistantMessageContaining(`${WORKER_DISPATCH_MARKER}_DONE`, 90_000);
    await waitForIdle("Worker 派发用例没有回到 idle");

    const counts = await readAgentSessionEventCounts(session.sessionId!);
    expect(counts.permission_requested ?? 0).toBe(2);
    expect(counts.permission_resolved ?? 0).toBe(2);
    expect((await getV4ConfigProjection()).planEnabled).toBe(true);
  });

  it("Native + YOLO 自动放行危险命令，Native + Guarded 弹本地化单次确认且无始终允许", async function () {
    this.timeout(240_000);
    await prepareV4ConversationE2E();
    await setDefaultExecutionPolicyViaSettings("yolo");
    await switchV4Mode("native");
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "yolo" && projection.planEnabled === false;
      },
      { timeout: 15_000, timeoutMsg: "Native + YOLO 组合没有生效" },
    );

    const yoloTarget = join(caseRoot(), "yolo-danger-target");
    await mkdir(yoloTarget, { recursive: true });
    await writeFile(join(yoloTarget, "keep.txt"), "case-owned");
    await sendV4Prompt(`${NATIVE_YOLO_MARKER}: run the dangerous cleanup command under YOLO.`);
    const session = await waitForCaseSession();
    await waitForV4AssistantMessageContaining(`${NATIVE_YOLO_MARKER}_DONE`, 60_000);
    await waitForIdle("Native YOLO 危险命令用例没有回到 idle");
    expect(await hasV4PermissionDialog()).toBe(false);
    const yoloResult = await getLatestUpstreamToolResultByToolCallId(
      "toolu_e2e_native_yolo_danger",
    );
    expect(yoloResult?.isError).toBe(false);
    await expect(access(yoloTarget)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readAgentSessionEventCounts(session.sessionId!)).permission_requested ?? 0).toBe(
      0,
    );

    await setDefaultExecutionPolicyViaSettings("guarded");
    await switchV4Mode("native");
    await browser.waitUntil(
      async () => {
        const projection = await getV4ConfigProjection();
        return projection.mode === "guarded" && projection.planEnabled === false;
      },
      { timeout: 15_000, timeoutMsg: "Native + Guarded 组合没有生效" },
    );
    const guardedTarget = join(caseRoot(), "guard-danger-target");
    await mkdir(guardedTarget, { recursive: true });
    await writeFile(join(guardedTarget, "keep.txt"), "case-owned");
    await sendV4Prompt(
      `${NATIVE_GUARDED_MARKER}: run the dangerous cleanup command under Guarded.`,
    );
    await waitForV4PermissionDialog(60_000);
    const dialog = await readPermissionDialog();
    expect(dialog).not.toBeNull();
    expect(GENERIC_PERMISSION_TITLES).toContain(dialog!.label);
    expect(includesAny(dialog!.text, DANGER_REASON_FRAGMENTS)).toBe(true);
    expect(dialog!.text).not.toContain("Dangerous command requires your approval");
    expect(dialog!.text).not.toContain("safety.bash.");
    expect(dialog!.optionKinds).not.toContain("allowAlways");
    expect(
      dialog!.optionTexts.some((text) =>
        /Always allow|始终允许|批准本次意图|Approve this intent/iu.test(text),
      ),
    ).toBe(false);
    expectNoRawDiagnostics(dialog!.text);
    expectNoRawDiagnostics(dialog!.optionTexts.join(" "));

    expect(await clickAllowOnce()).toBe(true);
    await waitForPermissionDialogClosed();
    await waitForV4AssistantMessageContaining(`${NATIVE_GUARDED_MARKER}_DONE`, 60_000);
    await waitForIdle("Native Guarded 危险命令用例没有回到 idle");
    const guardedResult = await getLatestUpstreamToolResultByToolCallId(
      "toolu_e2e_native_guarded_danger",
    );
    expect(guardedResult?.isError).toBe(false);
    await expect(access(guardedTarget)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readAgentSessionEventCounts(session.sessionId!)).permission_requested ?? 0).toBe(
      1,
    );
  });
});
