/**
 * Ticket 05c：ExitPlanMode 非阻塞方案/产物展示卡片的 E2E 读取与断言辅助。
 * 卡片是消息流内单源渲染：默认完整展开、单一自由 label、无审批按钮/反馈框/任务票正则拆分。
 */

export interface PlanCardSnapshot {
  label: string;
  bodyText: string;
  collapsed: boolean;
  hasToggle: boolean;
  hasOpenSidePane: boolean;
  hasCopy: boolean;
  artifacts: string[];
  approvalActionCount: number;
  hasFeedbackInput: boolean;
  ticketCount: number;
  hasCollapsedCapsule: boolean;
  hasElicitationDialog: boolean;
}

export async function getPlanCards(): Promise<PlanCardSnapshot[]> {
  return browser.execute(() => {
    const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="plan-card"]'));
    return cards.map((card) => ({
      label: (
        card.querySelector<HTMLElement>('[data-testid="plan-card-label"]')?.innerText ?? ""
      ).trim(),
      bodyText: card.querySelector<HTMLElement>('[data-testid="plan-card-body"]')?.innerText ?? "",
      collapsed: card.getAttribute("data-plan-card-collapsed") === "true",
      hasToggle: Boolean(card.querySelector('[data-testid="plan-card-toggle"]')),
      hasOpenSidePane: Boolean(card.querySelector('[data-testid="plan-card-open-side-pane"]')),
      hasCopy: Boolean(card.querySelector('[data-testid="plan-card-copy"]')),
      artifacts: Array.from(
        card.querySelectorAll<HTMLElement>('[data-testid="plan-card-artifact"]'),
      ).map((element) => element.innerText.trim()),
      approvalActionCount: document.querySelectorAll('[data-testid^="plan-review-action-"]').length,
      hasFeedbackInput: Boolean(document.querySelector('[data-testid="plan-review-feedback"]')),
      ticketCount: document.querySelectorAll('[data-testid="plan-review-ticket"]').length,
      hasCollapsedCapsule: Boolean(
        document.querySelector('[data-testid="v4-collapsed-interaction-capsule"]'),
      ),
      hasElicitationDialog: Boolean(
        document.querySelector(
          '[data-testid="elicitation-dialog-card"], [data-testid="elicitation-dialog-body"]',
        ),
      ),
    }));
  });
}

export async function waitForPlanCard(
  input: { label?: string; bodyIncludes?: string; timeout?: number } = {},
): Promise<PlanCardSnapshot> {
  const timeout = input.timeout ?? 60_000;
  const startedAt = Date.now();
  let latest: PlanCardSnapshot | null = null;
  await browser.waitUntil(
    async () => {
      const cards = await getPlanCards();
      latest =
        [...cards]
          .reverse()
          .find(
            (card) =>
              (!input.label || card.label === input.label) &&
              (!input.bodyIncludes || card.bodyText.includes(input.bodyIncludes)),
          ) ?? null;
      return latest !== null;
    },
    {
      timeout,
      timeoutMsg: `方案展示卡片未出现（label=${input.label ?? "*"}, bodyIncludes=${
        input.bodyIncludes ?? "*"
      }, elapsed=${Date.now() - startedAt}ms, latest=${JSON.stringify(latest)}）`,
    },
  );
  return latest!;
}

export async function waitForPlanCardCount(expected: number, timeout = 60_000) {
  await browser.waitUntil(async () => (await getPlanCards()).length >= expected, {
    timeout,
    timeoutMsg: `方案展示卡片数量未达到 ${expected}`,
  });
  return getPlanCards();
}

export async function clickPlanCardControl(
  testId: "plan-card-toggle" | "plan-card-open-side-pane" | "plan-card-copy",
  index = 0,
) {
  const buttons = await $$(`[data-testid="${testId}"]`);
  const button = buttons[index];
  await button?.waitForClickable({
    timeout: 10_000,
    timeoutMsg: `方案卡片控件不可点击: ${testId}[${index}]`,
  });
  await button?.click();
}

export async function waitForPlanCardCollapsed(collapsed: boolean, timeout = 10_000) {
  await browser.waitUntil(
    async () => {
      const cards = await getPlanCards();
      return cards.some((card) => card.collapsed === collapsed);
    },
    { timeout, timeoutMsg: `方案卡片折叠态未切换为 ${collapsed}` },
  );
}

/** 断言卡片无审批按钮/反馈输入/任务票正则拆分/收起的待审批胶囊或弹窗。 */
export function assertNonBlockingPlanCard(card: PlanCardSnapshot) {
  if (card.approvalActionCount !== 0) {
    throw new Error(`方案卡片不应有审批动作按钮: ${card.approvalActionCount}`);
  }
  if (card.hasFeedbackInput) throw new Error("方案卡片不应有审批反馈输入框");
  if (card.ticketCount !== 0) throw new Error("方案卡片不应按正则拆分任务票");
  if (card.hasCollapsedCapsule) throw new Error("方案展示不应生成收起胶囊");
  if (card.hasElicitationDialog) throw new Error("方案展示不应弹出问答/审批弹窗");
}

export async function waitForPlanDetailSidePane(
  toolCallId: string,
  expectedText: string,
  timeout = 30_000,
) {
  let latestText = "";
  await browser.waitUntil(
    async () => {
      latestText = await browser.execute(
        (id) =>
          document.querySelector<HTMLElement>(`[data-plan-detail-tool-call-id="${id}"]`)
            ?.innerText ?? "",
        toolCallId,
      );
      return latestText.includes(expectedText);
    },
    { timeout, timeoutMsg: `侧边栏方案详情未显示预期正文 ${expectedText}; latest=${latestText}` },
  );
}

export async function waitForArtifactPreview(expectedText: string, timeout = 30_000) {
  let latestText = "";
  await browser.waitUntil(
    async () => {
      latestText = await browser.execute(() => {
        const preview = document.querySelector<HTMLElement>('[data-testid="preview-pane"]');
        return preview?.innerText ?? "";
      });
      return latestText.includes(expectedText);
    },
    { timeout, timeoutMsg: `关联产物预览未显示预期内容 ${expectedText}; latest=${latestText}` },
  );
}
