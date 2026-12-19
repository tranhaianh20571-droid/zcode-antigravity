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
  AX_PAGE_HELPERS,
  type AxElementDescription,
} from "./actionTarget.js";
import { readAxState } from "./readAxState.js";
import {
  beginAxSettleMonitor,
  createAxSettleToken,
  disposeAxSettleMonitor,
  finishAxSettle,
  type AxSettleMonitorStart,
  type AxSettleResult,
} from "./settle.js";

const AX_FIELD_HELPERS = `${AX_PAGE_HELPERS}
function __axIsField(el) {
  if (!el || el.nodeType !== 1) return false;
  var tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    var type = (el.type || "text").toLowerCase();
    if (["hidden", "checkbox", "radio", "file", "button", "submit", "reset", "image", "range", "color"].indexOf(type) >= 0) return false;
    return true;
  }
  return el.isContentEditable === true;
}
function __axResolveField(root) {
  if (!root) return null;
  if (__axIsField(root)) return root;
  if (root.querySelector) {
    var candidates = root.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]');
    for (var i = 0; i < candidates.length; i++) {
      if (__axIsField(candidates[i])) return candidates[i];
    }
  }
  var doc = root.ownerDocument || document;
  var active = doc.activeElement;
  if (active && __axIsField(active) && root.contains && root.contains(active)) return active;
  return null;
}
function __axResolveSelect(root) {
  if (!root) return null;
  if (root.tagName === "SELECT") return root;
  if (root.tagName === "OPTION" && root.closest) {
    var parentSelect = root.closest("select");
    if (parentSelect) return parentSelect;
  }
  if (root.querySelector) {
    var inner = root.querySelector("select");
    if (inner) return inner;
  }
  return null;
}
`;

const CLASSIFY_FUNCTION = `function () {
  ${AX_FIELD_HELPERS}
  var root = __axNormalize(this);
  if (!root || !root.isConnected) return { kind: "stale", description: __axDescribe(root) };
  var select = __axResolveSelect(root);
  if (select) {
    var optionLabels = [];
    var options = select.options || [];
    for (var i = 0; i < options.length && i < 12; i++) {
      var opt = options[i];
      optionLabels.push((String(opt.label || opt.textContent || opt.value || "")).replace(/\\s+/g, " ").trim().slice(0, 40));
    }
    return { kind: "select", disabled: !!select.disabled, description: __axDescribe(select), options: optionLabels, total: options.length };
  }
  var field = __axResolveField(root);
  if (!field) return { kind: "unsupported", description: __axDescribe(root) };
  var tag = field.tagName;
  var inputType = tag === "INPUT" ? (field.type || "text").toLowerCase() : "";
  var description = __axDescribe(field);
  if (["date", "time", "datetime-local", "month", "week"].indexOf(inputType) >= 0) {
    return { kind: "date", inputType: inputType, disabled: !!field.disabled || !!field.readOnly, description: description };
  }
  if (field.disabled || field.readOnly) return { kind: "readonly", description: description };
  return { kind: "text", inputType: inputType, tag: tag.toLowerCase(), description: description };
}`;

const PREPARE_SELECTION_FUNCTION = `function () {
  ${AX_FIELD_HELPERS}
  var root = __axNormalize(this);
  if (!root || !root.isConnected) return { ok: false, reason: "stale" };
  var field = __axResolveField(root);
  if (!field) return { ok: false, reason: "no-field" };
  try {
    field.focus({ preventScroll: true });
  } catch (error) {
    try { field.focus(); } catch (fallbackError) {}
  }
  var doc = field.ownerDocument || document;
  if (field.tagName === "INPUT" || field.tagName === "TEXTAREA") {
    try { field.select(); } catch (error) {}
    try {
      if (field.selectionStart == null) field.setSelectionRange(0, (field.value || "").length);
    } catch (error) {}
    return { ok: true, tag: field.tagName.toLowerCase() };
  }
  try {
    var range = doc.createRange();
    range.selectNodeContents(field);
    var selection = doc.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } catch (error) {}
  return { ok: true, tag: "contenteditable" };
}`;

const RECOVER_FOCUS_FUNCTION = `function () {
  ${AX_FIELD_HELPERS}
  var root = __axNormalize(this);
  var doc = (root && root.ownerDocument) || document;
  var field = root && root.isConnected ? __axResolveField(root) : null;
  if (!field) {
    var fallback = doc.activeElement;
    if (fallback && __axIsField(fallback)) field = fallback;
    else return { status: "lost" };
  }
  var active = doc.activeElement;
  var withinField = active === field || (field.contains && field.contains(active));
  if (withinField) return { status: "focused" };
  try {
    field.focus({ preventScroll: true });
  } catch (error) {
    try { field.focus(); } catch (fallbackError) {}
  }
  if (field.tagName === "INPUT" || field.tagName === "TEXTAREA") {
    try {
      var length = (field.value || "").length;
      field.setSelectionRange(length, length);
    } catch (error) {}
  } else if (field.isContentEditable) {
    try {
      var range = doc.createRange();
      range.selectNodeContents(field);
      range.collapse(false);
      var selection = doc.getSelection();
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch (error) {}
  }
  var after = doc.activeElement;
  if (after === field || (field.contains && field.contains(after))) return { status: "refocused" };
  return { status: "lost" };
}`;

const VERIFY_TYPED_FUNCTION = `function (expected) {
  ${AX_FIELD_HELPERS}
  var root = __axNormalize(this);
  var doc = (root && root.ownerDocument) || document;
  var connected = !!(root && root.isConnected);
  var field = connected ? __axResolveField(root) : null;
  var active = doc.activeElement;
  var usedActive = false;
  if (!field) {
    if (active && __axIsField(active)) {
      field = active;
      usedActive = true;
    } else {
      return { status: "unknown", connected: connected };
    }
  }
  var actual = "";
  if (field.tagName === "INPUT" || field.tagName === "TEXTAREA") {
    actual = field.value == null ? "" : String(field.value);
  } else {
    actual = field.textContent == null ? "" : String(field.textContent);
  }
  var expectedText = String(expected == null ? "" : expected);
  var isPassword = field.tagName === "INPUT" && (field.type || "").toLowerCase() === "password";
  if (actual === expectedText) return { status: "match", length: actual.length, isPassword: isPassword };
  // 带格式掩码的控件会插入额外分隔符：值包含完整期望文本视为成功。
  if (expectedText.length > 0 && actual.length >= expectedText.length && actual.indexOf(expectedText) >= 0) {
    return { status: "match", length: actual.length, isPassword: isPassword };
  }
  // maxlength 截断：仅当字段确实声明了与当前长度相等的 maxlength 时才接受前缀。
  if (
    expectedText.length > 0 &&
    actual.length > 0 &&
    actual.length < expectedText.length &&
    expectedText.indexOf(actual) === 0 &&
    typeof field.maxLength === "number" &&
    field.maxLength > 0 &&
    actual.length >= field.maxLength
  ) {
    return { status: "match", length: actual.length, isPassword: isPassword };
  }
  if (!connected && usedActive) return { status: "unknown", connected: connected };
  return {
    status: "mismatch",
    length: actual.length,
    expectedLength: expectedText.length,
    isPassword: isPassword,
  };
}`;

const SELECT_OPTION_FUNCTION = `function (requested) {
  ${AX_FIELD_HELPERS}
  var select = __axResolveSelect(__axNormalize(this));
  if (!select || !select.isConnected) return { ok: false, reason: "stale" };
  var wanted = String(requested == null ? "" : requested);
  var trimmed = wanted.trim();
  var lower = trimmed.toLowerCase();
  var options = Array.prototype.slice.call(select.options || []);
  var pick = null;
  var i;
  for (i = 0; i < options.length; i++) {
    if (options[i].value === wanted) { pick = options[i]; break; }
  }
  if (!pick) {
    for (i = 0; i < options.length; i++) {
      var label = String(options[i].label || options[i].textContent || "").trim();
      if (label === trimmed || options[i].value === trimmed) { pick = options[i]; break; }
    }
  }
  if (!pick) {
    for (i = 0; i < options.length; i++) {
      var lowerLabel = String(options[i].label || options[i].textContent || "").trim().toLowerCase();
      if (lowerLabel === lower || String(options[i].value || "").toLowerCase() === lower) {
        pick = options[i];
        break;
      }
    }
  }
  if (!pick) {
    var available = [];
    for (i = 0; i < options.length && i < 12; i++) {
      available.push(String(options[i].label || options[i].textContent || options[i].value || "").replace(/\\s+/g, " ").trim().slice(0, 40));
    }
    return { ok: false, reason: "no-match", available: available, total: options.length };
  }
  if (select.multiple) {
    for (i = 0; i < options.length; i++) options[i].selected = options[i] === pick;
  } else {
    pick.selected = true;
  }
  try {
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
  } catch (error) {}
  return { ok: true, label: String(pick.label || pick.textContent || pick.value || "").trim(), value: String(pick.value || "") };
}`;

const SET_DATE_VALUE_FUNCTION = `function (rawValue) {
  ${AX_FIELD_HELPERS}
  var field = __axResolveField(__axNormalize(this));
  if (!field || !field.isConnected) return { ok: false, reason: "stale" };
  var value = String(rawValue == null ? "" : rawValue).trim();
  try {
    field.focus({ preventScroll: true });
  } catch (error) {
    try { field.focus(); } catch (fallbackError) {}
  }
  try {
    var descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    if (descriptor && descriptor.set) descriptor.set.call(field, value);
    else field.value = value;
  } catch (error) {
    return { ok: false, reason: "rejected", inputType: (field.type || "").toLowerCase() };
  }
  var actual = field.value == null ? "" : String(field.value);
  if (actual !== value) {
    return { ok: false, reason: "rejected", inputType: (field.type || "").toLowerCase() };
  }
  try {
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  } catch (error) {}
  return { ok: true, inputType: (field.type || "").toLowerCase(), actualLength: actual.length };
}`;

const DATE_INPUT_FORMATS: Record<string, string> = {
  date: "YYYY-MM-DD",
  time: "HH:MM or HH:MM:SS",
  "datetime-local": "YYYY-MM-DDTHH:MM",
  month: "YYYY-MM",
  week: "YYYY-Www",
};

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

interface ExecuteAxActionInput {
  cdp: AxCdpSender;
  objectGroup: string;
  nodeId: number;
  kind: "click" | "type";
  execute: (objectId: string) => Promise<void>;
  previousNodeIds?: readonly number[];
  maxChars?: number;
  dialog?: AxDialog | null;
  signal?: AbortSignal;
  returnState?: boolean;
  settle?: ClickAxInput["settle"];
}

async function executeAxAction(input: ExecuteAxActionInput): Promise<AxActionResult> {
  const { cdp, nodeId, kind, signal } = input;
  const startedAt = Date.now();
  throwIfAborted(signal);
  const objectId = await resolveAxNodeObject(cdp, nodeId, input.objectGroup, signal);

  // 监视器必须在动作分发之前安装，才能捕获点击/输入同步触发的 DOM 变更与 fetch/XHR。
  const token = createAxSettleToken();
  let monitorStarted = false;
  let start: AxSettleMonitorStart | undefined;
  let settled: AxSettleResult = { settled: true, navigated: false, elapsedMs: 0 };
  try {
    start = await beginAxSettleMonitor(cdp, token, signal);
    monitorStarted = true;
    await input.execute(objectId);
    const settleOptions = { ...input.settle, signal };
    settled = await finishAxSettle(cdp, token, start, settleOptions);
  } finally {
    if (monitorStarted) await disposeAxSettleMonitor(cdp, token);
  }

  const action: AxActionOutcome = {
    kind,
    nodeId,
    navigated: settled.navigated,
    settled: settled.settled,
    elapsedMs: Date.now() - startedAt,
  };

  let state: AxState | null = null;
  if (input.returnState !== false) {
    try {
      state = await readAxState({
        cdp,
        ...(input.previousNodeIds ? { previousNodeIds: input.previousNodeIds } : {}),
        ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
        dialog: input.dialog ?? null,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      // 动作已经分发并 settle；状态回显失败不能把已发生的动作谎报为失败，返回 action-only。
      state = null;
    }
  }
  return { state, action };
}

/**
 * 点击 AX 节点：滚入可见 → 命中检测（被遮挡时居中重滚再检）→ 可信鼠标点击 → settle → 状态回显。
 * 失败抛 {@link AxActionError}。
 */
export async function clickAx(input: ClickAxInput): Promise<AxActionResult> {
  const objectGroup = nextObjectGroup();
  try {
    return await executeAxAction({
      cdp: input.cdp,
      objectGroup,
      nodeId: input.nodeId,
      kind: "click",
      execute: async (objectId) => {
        throwIfAborted(input.signal);
        const point = await ensureAxClickablePoint(
          input.cdp,
          input.nodeId,
          objectId,
          "click",
          input.signal,
        );
        await dispatchAxClick(input.cdp, point.x, point.y, input.signal);
      },
      ...(input.previousNodeIds ? { previousNodeIds: input.previousNodeIds } : {}),
      ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
      dialog: input.dialog ?? null,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.returnState !== undefined ? { returnState: input.returnState } : {}),
      ...(input.settle ? { settle: input.settle } : {}),
    });
  } finally {
    await releaseObjectGroup(input.cdp, objectGroup);
  }
}

/**
 * 向 AX 节点输入文本：原生 select 按 value/label 选选项、原生 date/time 走原生 setter + input/change、
 * 普通文本框点击聚焦后全选内容 → `Input.insertText` 插入前缀 → 末字符走真实按键事件（触发自动补全，
 * 并在 Combobox 焦点漂移时找回焦点）→ 校验 → settle → 状态回显。
 */
export async function typeAx(input: TypeAxInput): Promise<AxActionResult> {
  const objectGroup = nextObjectGroup();
  try {
    return await executeAxAction({
      cdp: input.cdp,
      objectGroup,
      nodeId: input.nodeId,
      kind: "type",
      execute: async (objectId) => {
        throwIfAborted(input.signal);
        await performAxType(
          input.cdp,
          objectId,
          input.nodeId,
          input.text,
          input.input,
          input.signal,
        );
      },
      ...(input.previousNodeIds ? { previousNodeIds: input.previousNodeIds } : {}),
      ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
      dialog: input.dialog ?? null,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.returnState !== undefined ? { returnState: input.returnState } : {}),
      ...(input.settle ? { settle: input.settle } : {}),
    });
  } finally {
    await releaseObjectGroup(input.cdp, objectGroup);
  }
}
