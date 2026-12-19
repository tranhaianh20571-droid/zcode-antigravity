/**
 * AX Fast Path batch：同一 CDP 会话内按序执行多步 click/type，变化即安全中断。
 *
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md §2 规则 17–24、§5。
 *
 * 安全边界：
 * - 每步复用 `executeAxStep`（与 clickAx / typeAx 相同的滚动/命中/遮挡/输入/settle 语义）；
 * - 步骤出错（AxActionError）、出现 JS 弹窗（tab 所有者注入的 readDialog）、页面导航/URL 变化、
 *   新 tab（Target.getTargets 对比基线）时立即停止，绝不执行剩余步骤、绝不复用可能失效的节点标识；
 * - 步骤失败不让整条命令失败：已完成步骤已产生副作用，摘要进 `action.error` 并返回最新状态；
 * - 状态回显只在批次结束做一次；弹窗阻塞求值时返回诚实的部分状态（顶部 `[dialog ...]`）。
 */
import {
  AxActionError,
  type AxActionOutcome,
  type AxBatchResult,
  type AxCdpSender,
  type AxDialog,
  type AxState,
  type BatchAxInput,
} from "./contract.js";
import type {
  AxBatchAbortReason,
  AxBatchError,
  AxBatchOutcome,
  AxBatchStepOutcome,
  AxNewTab,
} from "./batchContract.js";
import { executeAxStep } from "./actions.js";
import { asString, throwIfAborted } from "./cdp.js";
import { isAxDialogDetectedError, createAxDialogWatch } from "./dialogWatch.js";
import { readAxState } from "./readAxState.js";
import { captureAxTargetBaseline, detectAxNewTab, type AxTargetBaseline } from "./targets.js";

/** 弹窗阻塞时尝试读取完整状态的等待上限；超时后用 Page.getNavigationHistory 构造部分状态。 */
const AX_DIALOG_STATE_READ_TIMEOUT_MS = 250;
/** 部分状态取 url/title 的等待上限（实测弹窗期间 Page.getNavigationHistory 立即可用）。 */
const AX_PARTIAL_IDENTITY_TIMEOUT_MS = 250;
const AX_DIALOG_STATE_UNAVAILABLE_NOTE =
  "… AX state is unavailable while a JavaScript dialog is open; handle the dialog with tab.handleDialog() and re-read state …";

interface PageIdentity {
  url: string;
  title: string;
}

/** 给无法取消的 CDP 调用加有界等待；底层 promise 最终落定时由已挂的 then 吸收。 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`AX batch ${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function safeReadDialog(readDialog: () => AxDialog | null): AxDialog | null {
  try {
    return readDialog();
  } catch {
    return null;
  }
}

/** 读取当前 URL；失败返回空串（由调用方决定是否视为变化）。弹窗中止信号原样向上抛。 */
async function readLocationHref(cdp: AxCdpSender, signal?: AbortSignal): Promise<string> {
  try {
    const response = (await cdp.send("Runtime.evaluate", {
      expression: "location.href",
      returnByValue: true,
    })) as { result?: { value?: unknown } };
    return asString(response?.result?.value);
  } catch (error) {
    if (isAxDialogDetectedError(error)) throw error;
    if (signal?.aborted) throw error;
    return "";
  }
}

/** 弹窗阻塞时 `Page.getNavigationHistory` 仍可用：用它给出部分状态的 url/title。 */
async function readPageIdentity(cdp: AxCdpSender, fallbackUrl: string): Promise<PageIdentity> {
  try {
    const response = (await withTimeout(
      cdp.send("Page.getNavigationHistory"),
      AX_PARTIAL_IDENTITY_TIMEOUT_MS,
      "navigation history",
    )) as { currentIndex?: unknown; entries?: Array<{ url?: unknown; title?: unknown }> };
    const entries = Array.isArray(response?.entries) ? response.entries : [];
    const index =
      typeof response?.currentIndex === "number" ? response.currentIndex : entries.length - 1;
    const current = entries[index];
    return {
      url: asString(current?.url) || fallbackUrl,
      title: asString(current?.title),
    };
  } catch {
    return { url: fallbackUrl, title: "" };
  }
}

function buildPartialDialogState(identity: PageIdentity, dialog: AxDialog): AxState {
  // 与 readAxState 的头部格式保持一致：弹窗行在状态顶部，随后一行明确说明当前状态不可用。
  const header = [
    `url: ${identity.url}`,
    `title: ${identity.title}`,
    "loading: false",
    `[dialog ${dialog.type}: ${JSON.stringify(dialog.message)}]`,
  ];
  return {
    url: identity.url,
    title: identity.title,
    loading: false,
    text: [...header, AX_DIALOG_STATE_UNAVAILABLE_NOTE].join("\n"),
    // 节点可能已失效：不返回任何节点标识，tab 所有者写回空记忆后下次状态会保守地重标新增。
    nodeIds: [],
    omitted: 0,
    unverified: 0,
  };
}

async function readBatchState(
  input: BatchAxInput,
  dialog: AxDialog | null,
  abortReason: AxBatchAbortReason | undefined,
  fallbackUrl: string,
): Promise<AxState | null> {
  if (input.returnState === false) return null;
  const { cdp, signal } = input;
  const readInput = {
    cdp,
    ...(input.previousNodeIds ? { previousNodeIds: input.previousNodeIds } : {}),
    ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
    dialog,
    ...(signal ? { signal } : {}),
  };
  if (abortReason === "dialog" && dialog) {
    try {
      return await withTimeout(
        readAxState(readInput),
        AX_DIALOG_STATE_READ_TIMEOUT_MS,
        "dialog state read",
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      // 弹窗阻塞了 Runtime.evaluate / Page.getFrameTree：返回部分状态而不是挂到命令预算耗尽。
      const identity = await readPageIdentity(cdp, fallbackUrl);
      return buildPartialDialogState(identity, dialog);
    }
  }
  try {
    return await readAxState(readInput);
  } catch (error) {
    if (signal?.aborted) throw error;
    // 与 clickAx/typeAx 一致：状态回显失败不把已发生的动作谎报为失败，返回 action-only。
    return null;
  }
}

function newTabOptions(signal?: AbortSignal): { signal?: AbortSignal } {
  return signal ? { signal } : {};
}

/**
 * 在同一 CDP 会话内按序执行多步 click/type。任一步触发导航/URL 变化、新 tab、JS 弹窗或步骤报错时
 * 立即安全中断；返回已完成步骤摘要、中止原因与中止后的最新状态。
 */
export async function batchAx(input: BatchAxInput): Promise<AxBatchResult> {
  const { cdp: rawCdp, signal } = input;
  const startedAt = Date.now();
  const steps = input.steps;
  const outcomes: AxBatchStepOutcome[] = [];
  let abortReason: AxBatchAbortReason | undefined;
  let abortStepIndex: number | undefined;
  let batchError: AxBatchError | undefined;
  let newTab: AxNewTab | undefined;
  let dialog: AxDialog | null = null;
  let navigated = false;
  let settled = true;
  let batchUrl = "";

  throwIfAborted(signal);

  // 已经开始就存在弹窗（backend 静态注入或 readDialog 已发现）：不派发任何步骤。
  const initialDialog = input.readDialog ? safeReadDialog(input.readDialog) : null;
  const injectedDialog = input.dialog ?? null;
  if (initialDialog || injectedDialog) {
    dialog = initialDialog ?? injectedDialog;
    abortReason = "dialog";
    settled = false;
  }

  const watch = createAxDialogWatch(rawCdp, input.readDialog, signal);
  const guardedCdp = watch.cdp;
  try {
    if (!abortReason) {
      let baseline: AxTargetBaseline | null = null;
      try {
        baseline = await captureAxTargetBaseline(rawCdp, input.newTabProbe, signal);
        batchUrl = await readLocationHref(guardedCdp, signal);
      } catch (error) {
        if (isAxDialogDetectedError(error)) {
          dialog = error.dialog;
          abortReason = "dialog";
          settled = false;
        } else {
          throw error;
        }
      }

      for (let index = 0; !abortReason && index < steps.length; index += 1) {
        throwIfAborted(signal);
        const step = steps[index]!;

        // 上一步之后可能延迟发生的变化：弹窗 / URL 变化 / 新 tab（在派发下一步之前复查）。
        if (index > 0) {
          try {
            const preDialog = watch.detected();
            if (preDialog) {
              dialog = preDialog;
              abortReason = "dialog";
              abortStepIndex = index - 1;
              settled = false;
              break;
            }
            const preUrl = await readLocationHref(guardedCdp, signal);
            if (preUrl && batchUrl && preUrl !== batchUrl) {
              navigated = true;
              abortReason = "navigated";
              abortStepIndex = index - 1;
              settled = outcomes.at(-1)?.settled ?? true;
              break;
            }
            const preNewTab = await detectAxNewTab(rawCdp, baseline, newTabOptions(signal));
            if (preNewTab) {
              newTab = preNewTab;
              abortReason = "new_tab";
              abortStepIndex = index - 1;
              settled = outcomes.at(-1)?.settled ?? true;
              break;
            }
          } catch (error) {
            if (isAxDialogDetectedError(error)) {
              dialog = error.dialog;
              abortReason = "dialog";
              abortStepIndex = index - 1;
              settled = false;
              break;
            }
            throw error;
          }
        }

        let outcome: AxActionOutcome;
        try {
          outcome = await executeAxStep({
            cdp: guardedCdp,
            kind: step.kind,
            nodeId: step.nodeId,
            ...(step.kind === "type" ? { text: step.text } : {}),
            ...(input.input ? { input: input.input } : {}),
            ...(input.settle ? { settle: input.settle } : {}),
            ...(signal ? { signal } : {}),
            // 弹窗阻塞时观察器会拒绝所有调用：监视器清理走原始 CDP 且有界等待。
            cleanupCdp: rawCdp,
          });
        } catch (error) {
          if (isAxDialogDetectedError(error)) {
            dialog = error.dialog;
            abortReason = "dialog";
            abortStepIndex = index;
            settled = false;
            break;
          }
          if (error instanceof AxActionError) {
            batchError = {
              code: error.code,
              message: error.message,
              ...(error.sideEffect ? { sideEffect: error.sideEffect } : {}),
            };
            abortReason = "step_error";
            abortStepIndex = index;
            settled = outcomes.at(-1)?.settled ?? true;
            break;
          }
          throw error;
        }

        outcomes.push({ index, ...outcome });
        if (outcome.navigated) navigated = true;
        settled = outcome.settled;

        // 步骤完成后的中断检查：弹窗 → 导航/URL 变化 → 新 tab。
        const postDialog = watch.detected();
        if (postDialog) {
          dialog = postDialog;
          abortReason = "dialog";
          abortStepIndex = index;
          settled = false;
          break;
        }
        if (outcome.navigated) {
          abortReason = "navigated";
          abortStepIndex = index;
          break;
        }
        let postUrl = "";
        try {
          postUrl = await readLocationHref(guardedCdp, signal);
        } catch (error) {
          if (isAxDialogDetectedError(error)) {
            dialog = error.dialog;
            abortReason = "dialog";
            abortStepIndex = index;
            settled = false;
            break;
          }
          throw error;
        }
        if (!batchUrl && postUrl) batchUrl = postUrl;
        if (postUrl && batchUrl && postUrl !== batchUrl) {
          navigated = true;
          abortReason = "navigated";
          abortStepIndex = index;
          break;
        }
        const foundTab = await detectAxNewTab(rawCdp, baseline, newTabOptions(signal));
        if (foundTab) {
          newTab = foundTab;
          abortReason = "new_tab";
          abortStepIndex = index;
          break;
        }
      }
    }
  } finally {
    watch.dispose();
  }

  const action: AxBatchOutcome = {
    kind: "batch",
    completed: outcomes.length,
    total: steps.length,
    steps: outcomes,
    aborted: abortReason !== undefined,
    ...(abortReason ? { abortReason } : {}),
    ...(abortStepIndex !== undefined ? { abortStepIndex } : {}),
    ...(batchError ? { error: batchError } : {}),
    ...(newTab ? { newTab } : {}),
    ...(dialog ? { dialog } : {}),
    navigated,
    settled,
    elapsedMs: Date.now() - startedAt,
  };
  const dialogForState =
    dialog ?? (input.readDialog ? safeReadDialog(input.readDialog) : null) ?? injectedDialog;
  const state = await readBatchState(input, dialogForState, abortReason, batchUrl);
  return { state, action };
}
