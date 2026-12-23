/**
 * AX type 使用的页面侧脚本模板（分类、选区准备、焦点找回、值校验、原生 select/date 写入）。
 * 从 `actions.ts` 拆出以控制单文件行数；逻辑与常量不在此处做任何分支决策。
 */
import { AX_PAGE_HELPERS } from "./actionTarget.js";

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

export const CLASSIFY_FUNCTION = `function () {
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

export const PREPARE_SELECTION_FUNCTION = `function () {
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

export const RECOVER_FOCUS_FUNCTION = `function () {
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

export const VERIFY_TYPED_FUNCTION = `function (expected) {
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

export const SELECT_OPTION_FUNCTION = `function (requested) {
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

export const SET_DATE_VALUE_FUNCTION = `function (rawValue) {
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

export const DATE_INPUT_FORMATS: Record<string, string> = {
  date: "YYYY-MM-DD",
  time: "HH:MM or HH:MM:SS",
  "datetime-local": "YYYY-MM-DDTHH:MM",
  month: "YYYY-MM",
  week: "YYYY-Www",
};
