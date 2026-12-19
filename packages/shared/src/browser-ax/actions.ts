/**
 * AX Fast Path 动作：click / type + 事件驱动 settle + 状态回显。
 *
 * 事件顺序（单条命令内自建自销）：
 *   resolve node → 安装 settle 监视器 → 目标准备/命中检测 → 分发可信输入 →
 *   settle（安静窗口 / 上限 / 导航放宽）→ 清理监视器 → 默认 readAxState 回显最新状态。
 *
 * 失败一律抛 {@link AxActionError}：消息包含模型可操作指引（不要重试同一节点，重新取状态）；
 * 动作分发之后的校验失败标记 sideEffect uncertain，避免把可能已发生的输入报成无副作用。
 * 密码框的值不进入结果、错误信息或日志。
 */
import {
  AxActionError,
  type AxActionOutcome,
  type AxActionResult,
  type AxCdpSender,
  type AxDialog,
  type AxEditingKey,
  type AxInputDriver,
  type AxSettleOptions,
  type AxState,
  type ClickAxInput,
  type TypeAxInput,
} from "./contract.js";
import {
  asNumber,
  asString,
  callFunctionValue,
  isAbortError,
  nextObjectGroup,
  releaseObjectGroup,
  throwIfAborted,
} from "./cdp.js";
import {
  ensureAxClickablePoint,
  dispatchAxClick,
  formatElementLabel,
  resolveAxNodeObject,
  staleNodeMessage,
  type AxElementDescription,
} from "./actionTarget.js";
import { readAxState, readAxStateForOpenDialog } from "./readAxState.js";
import { safeReadDialog } from "./dialogState.js";
import { createAxDialogWatch, isAxDialogDetectedError } from "./dialogWatch.js";
import {
  beginAxSettleMonitor,
  createAxSettleToken,
  disposeAxSettleMonitor,
  finishAxSettle,
  type AxSettleResult,
} from "./settle.js";
import { captureAxTargetBaseline, detectAxNewTab } from "./targets.js";
import {
  CLASSIFY_FUNCTION,
  DATE_INPUT_FORMATS,
  PREPARE_SELECTION_FUNCTION,
  RECOVER_FOCUS_FUNCTION,
  SELECT_OPTION_FUNCTION,
  SET_DATE_VALUE_FUNCTION,
  VERIFY_TYPED_FUNCTION,
} from "./typeScripts.js";

function normalizeDescription(raw: unknown): AxElementDescription | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  return {
    tag: asString(value.tag),
    id: asString(value.id),
    role: asString(value.role),
    name: asString(value.name),
    text: asString(value.text),
  };
}

type FieldKind = "text" | "select" | "date" | "readonly" | "unsupported" | "stale";

interface FieldClassification {
  kind: FieldKind;
  inputType: string;
  disabled: boolean;
  description: AxElementDescription | null;
  options: string[];
  total: number;
}

function normalizeClassification(raw: unknown): FieldClassification {
  const value =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const kind = asString(value.kind) as FieldKind;
  const allowed: FieldKind[] = ["text", "select", "date", "readonly", "unsupported", "stale"];
  const options = Array.isArray(value.options)
    ? value.options.filter((item): item is string => typeof item === "string")
    : [];
  return {
    kind: allowed.includes(kind) ? kind : "unsupported",
    inputType: asString(value.inputType),
    disabled: value.disabled === true,
    description: normalizeDescription(value.description),
    options,
    total: asNumber(value.total),
  };
}

function keyDefinitionForChar(char: string): {
  key: string;
  code?: string;
  windowsVirtualKeyCode?: number;
} {
  if (/^[a-z]$/iu.test(char)) {
    const upper = char.toUpperCase();
    return { key: char, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
  }
  if (/^[0-9]$/u.test(char)) {
    return { key: char, code: `Digit${char}`, windowsVirtualKeyCode: char.charCodeAt(0) };
  }
  if (char === " ") return { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
  return { key: char };
}

const EDITING_KEY_DEFINITIONS: Record<
  AxEditingKey,
  { key: string; code: string; windowsVirtualKeyCode: number }
> = {
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
};

/** 末字符走真实按键事件；控制字符/换行不是可打印按键，退回 Input.insertText。 */
function isKeyableChar(char: string): boolean {
  if (!char) return false;
  const codePoint = char.codePointAt(0);
  if (codePoint === undefined) return false;
  if (codePoint < 0x20 || codePoint === 0x7f) return false;
  return true;
}

async function cdpInsertText(cdp: AxCdpSender, text: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await cdp.send("Input.insertText", { text });
}

async function cdpPressTextKey(
  cdp: AxCdpSender,
  char: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const definition = keyDefinitionForChar(char);
  // 显式拆成 rawKeyDown + char + keyUp（与 Playwright 的文本键一致）：实测扩展 chrome.debugger 转发
  // `Input.dispatchKeyEvent` 时，仅在 keyDown 上带 text 不会插入字符；显式 char 事件在 CDP 与扩展
  // 两条链路都会派发 keydown/keypress/input/keyup，满足自动补全的末字符真实按键语义。
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...definition });
  await cdp.send("Input.dispatchKeyEvent", {
    type: "char",
    ...definition,
    text: char,
    unmodifiedText: char,
  });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...definition });
}

async function cdpPressKey(
  cdp: AxCdpSender,
  keyName: AxEditingKey,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const definition = EDITING_KEY_DEFINITIONS[keyName];
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...definition });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...definition });
}

async function applySelectOption(
  cdp: AxCdpSender,
  objectId: string,
  nodeId: number,
  targetLabel: string,
  text: string,
  signal?: AbortSignal,
): Promise<void> {
  const raw = await callFunctionValue<Record<string, unknown>>(
    cdp,
    objectId,
    SELECT_OPTION_FUNCTION,
    [text],
    { signal },
  );
  if (raw?.ok === true) return;
  if (asString(raw?.reason) === "stale") {
    throw new AxActionError("ref_not_found", staleNodeMessage(nodeId));
  }
  const available = Array.isArray(raw?.available)
    ? raw.available.filter((item): item is string => typeof item === "string")
    : [];
  const total = asNumber(raw?.total);
  const optionsText =
    available.length > 0
      ? `${available.map((label) => JSON.stringify(label)).join(", ")}${total > available.length ? ", …" : ""}`
      : "(no options)";
  throw new AxActionError(
    "execution_error",
    `AX type could not select option ${JSON.stringify(text)} in ${targetLabel}; available options: ${optionsText}. ` +
      "Do not retry the same value; re-read state with tab.ax.state() and choose one of the available options.",
  );
}

function createAxInputDriverHelpers(
  cdp: AxCdpSender,
  input: AxInputDriver | undefined,
  signal?: AbortSignal,
) {
  return {
    insertText: async (value: string): Promise<void> => {
      if (!value) return;
      if (input?.insertText) await input.insertText(value);
      else await cdpInsertText(cdp, value, signal);
    },
    pressTextKey: async (char: string): Promise<void> => {
      if (input?.pressTextKey) await input.pressTextKey(char);
      else await cdpPressTextKey(cdp, char, signal);
    },
    pressKey: async (keyName: AxEditingKey): Promise<void> => {
      if (input?.pressKey) await input.pressKey(keyName);
      else await cdpPressKey(cdp, keyName, signal);
    },
  };
}

async function performAxType(
  cdp: AxCdpSender,
  objectId: string,
  nodeId: number,
  text: string,
  input: AxInputDriver | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const rawClassify = await callFunctionValue<unknown>(cdp, objectId, CLASSIFY_FUNCTION, [], {
    signal,
  });
  const classification = normalizeClassification(rawClassify);
  const targetLabel = formatElementLabel(classification.description);
  if (classification.kind === "stale") {
    throw new AxActionError("ref_not_found", staleNodeMessage(nodeId));
  }
  if (classification.kind === "select") {
    if (classification.disabled) {
      throw new AxActionError(
        "execution_error",
        `AX type target ${targetLabel} is a disabled <select> and cannot be changed. ` +
          `Do not retry node ${nodeId}; re-read state with tab.ax.state() and choose another target.`,
      );
    }
    await applySelectOption(cdp, objectId, nodeId, targetLabel, text, signal);
    return;
  }
  if (classification.kind === "date") {
    if (classification.disabled) {
      throw new AxActionError(
        "execution_error",
        `AX type target ${targetLabel} is a disabled or read-only date/time input. ` +
          `Do not retry node ${nodeId}; re-read state with tab.ax.state() and choose another target.`,
      );
    }
    const inputType = classification.inputType || "date";
    const raw = await callFunctionValue<Record<string, unknown>>(
      cdp,
      objectId,
      SET_DATE_VALUE_FUNCTION,
      [text],
      { signal },
    );
    if (raw?.ok === true) return;
    if (asString(raw?.reason) === "stale") {
      throw new AxActionError("ref_not_found", staleNodeMessage(nodeId));
    }
    const format = DATE_INPUT_FORMATS[inputType] ?? "a valid value";
    throw new AxActionError(
      "execution_error",
      `AX type could not set ${targetLabel} to ${JSON.stringify(text)}: the browser rejected the value ` +
        `(expected ${inputType} format ${format}). Do not retry the same value; re-read state with ` +
        "tab.ax.state() and pass a valid value.",
    );
  }
  if (classification.kind === "readonly") {
    throw new AxActionError(
      "execution_error",
      `AX type target ${targetLabel} is disabled or read-only and cannot accept text. ` +
        `Do not retry node ${nodeId}; re-read state with tab.ax.state() and choose another target.`,
    );
  }
  if (classification.kind !== "text") {
    throw new AxActionError(
      "execution_error",
      `AX type target ${targetLabel} is not a text field, native <select>, or native date/time input. ` +
        `Do not retry node ${nodeId}; re-read state with tab.ax.state() and use a different target or Playwright Fallback.`,
    );
  }

  // 点击聚焦前先做与 click 相同的滚入可见 + 遮挡检测：被固定头尾遮挡时给出精确错误而不是盲打。
  const point = await ensureAxClickablePoint(cdp, nodeId, objectId, "type", signal);
  await dispatchAxClick(cdp, point.x, point.y, signal);
  const preparedRaw = await callFunctionValue<Record<string, unknown>>(
    cdp,
    objectId,
    PREPARE_SELECTION_FUNCTION,
    [],
    { signal },
  );
  if (preparedRaw?.ok !== true) {
    if (asString(preparedRaw?.reason) === "stale") {
      throw new AxActionError("ref_not_found", staleNodeMessage(nodeId));
    }
    throw new AxActionError(
      "execution_error",
      `AX type target ${targetLabel} could not receive focus for typing (the field is missing or was replaced). ` +
        `Do not retry node ${nodeId}; re-read state with tab.ax.state() and choose the current field node.`,
    );
  }

  const helpers = createAxInputDriverHelpers(cdp, input, signal);
  const chars = Array.from(text);
  if (chars.length === 0) {
    // 空文本 = 清空已选中的原有内容。
    await helpers.pressKey("Backspace");
  } else {
    const tail = chars[chars.length - 1]!;
    const prefix = chars.slice(0, -1).join("");
    if (isKeyableChar(tail)) {
      if (prefix) await helpers.insertText(prefix);
      // 自动补全 / 受控 Combobox 可能在 prefix 输入后把焦点移入 listbox/option 或重渲染输入框：
      // 末字符走真实按键前确认焦点仍在可编辑控件上（必要时找回焦点并移到末尾），否则按键落空。
      const focusRaw = await callFunctionValue<Record<string, unknown>>(
        cdp,
        objectId,
        RECOVER_FOCUS_FUNCTION,
        [],
        { signal },
      );
      if (asString(focusRaw?.status) === "lost") {
        throw new AxActionError(
          "execution_error",
          `AX type lost focus on ${targetLabel} while typing (the field may have been re-rendered). ` +
            `Do not retry node ${nodeId}; re-read state with tab.ax.state() and verify the field before continuing.`,
          "uncertain",
        );
      }
      await helpers.pressTextKey(tail);
    } else {
      await helpers.insertText(text);
    }
  }

  const verifyRaw = await callFunctionValue<Record<string, unknown>>(
    cdp,
    objectId,
    VERIFY_TYPED_FUNCTION,
    [text],
    { signal },
  );
  if (asString(verifyRaw?.status) === "mismatch") {
    const detail =
      verifyRaw?.isPassword === true
        ? "the password field content did not change as expected"
        : `expected ${asNumber(verifyRaw?.expectedLength)} character(s), field has ${asNumber(verifyRaw?.length)}`;
    throw new AxActionError(
      "execution_error",
      `AX type did not update ${targetLabel} (${detail}). Do not retry node ${nodeId}; ` +
        "re-read state with tab.ax.state() and verify the field before continuing.",
      "uncertain",
    );
  }
}

interface RunAxStepInput {
  cdp: AxCdpSender;
  objectGroup: string;
  kind: "click" | "type";
  nodeId: number;
  /** `kind === "type"` 时要写入的文本。 */
  text?: string;
  input?: AxInputDriver;
  settle?: AxSettleOptions;
  signal?: AbortSignal;
  /** batch 传原始 CDP 发送做脱离弹窗观察器的有界监视器清理（弹窗阻塞时放弃等待）。 */
  cleanupCdp?: AxCdpSender;
}

/** 批次中清理 settle 监视器的等待上限；弹窗阻塞时放弃等待，不拖住中止返回。 */
const AX_MONITOR_CLEANUP_CAP_MS = 150;

async function disposeAxMonitorBounded(cdp: AxCdpSender, token: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      disposeAxSettleMonitor(cdp, token),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, AX_MONITOR_CLEANUP_CAP_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 单步动作的共享执行器（clickAx / typeAx / batchAx 共用）：解析节点 → 安装 settle 监视器 →
 * 命中/遮挡/输入 → settle，返回不含状态回显的动作摘要。失败抛 `AxActionError` 或原始 CDP/Abort 错误。
 */
async function runAxStep(input: RunAxStepInput): Promise<AxActionOutcome> {
  const { cdp, nodeId, kind, signal } = input;
  const startedAt = Date.now();
  throwIfAborted(signal);
  const objectId = await resolveAxNodeObject(cdp, nodeId, input.objectGroup, signal);

  // 监视器必须在动作分发之前安装，才能捕获点击/输入同步触发的 DOM 变更与 fetch/XHR。
  const token = createAxSettleToken();
  let monitorStarted = false;
  let settled: AxSettleResult = { settled: true, navigated: false, elapsedMs: 0 };
  try {
    const start = await beginAxSettleMonitor(cdp, token, signal);
    monitorStarted = true;
    if (kind === "click") {
      const point = await ensureAxClickablePoint(cdp, nodeId, objectId, "click", signal);
      await dispatchAxClick(cdp, point.x, point.y, signal);
    } else {
      await performAxType(cdp, objectId, nodeId, input.text ?? "", input.input, signal);
    }
    settled = await finishAxSettle(cdp, token, start, { ...input.settle, signal });
  } finally {
    if (monitorStarted) {
      if (input.cleanupCdp) await disposeAxMonitorBounded(input.cleanupCdp, token);
      else await disposeAxSettleMonitor(cdp, token);
    }
  }

  return {
    kind,
    nodeId,
    navigated: settled.navigated,
    settled: settled.settled,
    elapsedMs: Date.now() - startedAt,
  };
}

export interface ExecuteAxStepInput {
  cdp: AxCdpSender;
  kind: "click" | "type";
  nodeId: number;
  /** `kind === "type"` 时要写入的文本。 */
  text?: string;
  input?: AxInputDriver;
  settle?: AxSettleOptions;
  signal?: AbortSignal;
  /** 可选的原始 CDP 发送（batch）：用于在弹窗观察器拒绝所有调用时仍能有界清理 settle 监视器。 */
  cleanupCdp?: AxCdpSender;
}

/**
 * 执行一个 AX 步骤（自建并释放本次 objectGroup 与 settle 监视器），供 batch 复用；
 * 不含状态回显（batch 只在结束时回显一次）。
 */
export async function executeAxStep(input: ExecuteAxStepInput): Promise<AxActionOutcome> {
  const objectGroup = nextObjectGroup();
  try {
    return await runAxStep({ ...input, objectGroup });
  } finally {
    await releaseObjectGroup(input.cdp, objectGroup);
  }
}

async function executeSingleAxAction(
  input: ClickAxInput | TypeAxInput,
  kind: "click" | "type",
): Promise<AxActionResult> {
  const { cdp: rawCdp, signal } = input;
  throwIfAborted(signal);
  const startedAt = Date.now();
  const readDialog = input.readDialog;
  const injectedDialog = input.dialog ?? null;
  const fallbackUrl = input.fallbackUrl ?? "";
  const buildStateInput = (dialog: AxDialog | null, cdp: AxCdpSender) => ({
    cdp,
    ...(input.previousNodeIds ? { previousNodeIds: input.previousNodeIds } : {}),
    ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
    dialog,
    ...(signal ? { signal } : {}),
    fallbackUrl,
  });
  // 动作开始前的弹窗检查：已打开弹窗时不派发任何输入（输入/求值会挂起且绝不自动处理弹窗）。
  // 提供了 readDialog 时以它为准（新鲜值）；否则退回调用前静态注入的 dialog。
  const initialDialog = readDialog ? safeReadDialog(readDialog) : injectedDialog;
  if (initialDialog) {
    const action: AxActionOutcome = {
      kind,
      nodeId: input.nodeId,
      navigated: false,
      settled: false,
      elapsedMs: Date.now() - startedAt,
      aborted: true,
      abortReason: "dialog",
      dialog: initialDialog,
    };
    const state =
      input.returnState === false
        ? null
        : await readAxStateForOpenDialog(
            buildStateInput(initialDialog, rawCdp),
            initialDialog,
            fallbackUrl,
          );
    return { state, action };
  }

  // 新 tab 基线：动作可能打开新 tab 时在返回的 action.newTab 里直接提示，不中断已完成的单步动作。
  const targetBaseline = await captureAxTargetBaseline(rawCdp, input.newTabProbe);
  // 弹窗观察器包住整个单步动作（含目标准备、鼠标/键盘派发、settle 与清理）：弹窗出现时在途 CDP 调用
  // 立即以 AxDialogDetectedError 拒绝，不挂到命令预算耗尽。原始 cdp 仅用于有界清理 settle 监视器。
  const watch = createAxDialogWatch(rawCdp, readDialog, signal);
  let action: AxActionOutcome;
  let abortDialog: AxDialog | null = null;
  try {
    try {
      const outcome = await executeAxStep({
        cdp: watch.cdp,
        kind,
        nodeId: input.nodeId,
        ...(kind === "type" ? { text: (input as TypeAxInput).text } : {}),
        ...(input.input ? { input: input.input } : {}),
        ...(input.settle ? { settle: input.settle } : {}),
        ...(signal ? { signal } : {}),
        cleanupCdp: rawCdp,
      });
      const postDialog = watch.detected();
      if (postDialog) {
        // 动作完成后的延迟弹窗（如 setTimeout 里 alert）：同样按弹窗中止处理，不再检测新 tab。
        abortDialog = postDialog;
        action = {
          ...outcome,
          settled: false,
          aborted: true,
          abortReason: "dialog",
          dialog: postDialog,
        };
      } else {
        action = outcome;
        const newTab = await detectAxNewTab(rawCdp, targetBaseline, signal ? { signal } : {});
        if (newTab) action.newTab = newTab;
      }
    } catch (error) {
      if (!isAxDialogDetectedError(error)) throw error;
      abortDialog = error.dialog;
      action = {
        kind,
        nodeId: input.nodeId,
        navigated: false,
        settled: false,
        elapsedMs: Date.now() - startedAt,
        aborted: true,
        abortReason: "dialog",
        dialog: error.dialog,
      };
    }
  } finally {
    watch.dispose();
  }

  let state: AxState | null = null;
  if (input.returnState !== false) {
    if (abortDialog) {
      // 与 batch 一致：有界尝试完整读取，被弹窗阻塞则回退诚实部分状态（顶部 [dialog ...]，nodeIds: []）。
      state = await readAxStateForOpenDialog(
        buildStateInput(abortDialog, rawCdp),
        abortDialog,
        fallbackUrl,
      );
    } else {
      try {
        state = await readAxState({
          ...buildStateInput(injectedDialog, rawCdp),
          ...(readDialog ? { readDialog } : {}),
        });
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error;
        // 动作已经分发并 settle；状态回显失败不能把已发生的动作谎报为失败，返回 action-only。
        state = null;
      }
    }
  }
  return { state, action };
}

/**
 * 点击 AX 节点：滚入可见 → 命中检测（被遮挡时居中重滚再检）→ 可信鼠标点击 → settle → 状态回显。
 * 失败抛 {@link AxActionError}。
 */
export async function clickAx(input: ClickAxInput): Promise<AxActionResult> {
  return await executeSingleAxAction(input, "click");
}

/**
 * 向 AX 节点输入文本：原生 select 按 value/label 选选项、原生 date/time 走原生 setter + input/change、
 * 普通文本框点击聚焦后全选内容 → `Input.insertText` 插入前缀 → 末字符走真实按键事件（触发自动补全，
 * 并在 Combobox 焦点漂移时找回焦点）→ 校验 → settle → 状态回显。
 */
export async function typeAx(input: TypeAxInput): Promise<AxActionResult> {
  return await executeSingleAxAction(input, "type");
}
