/**
 * AX 动作目标解析：节点 → DOM 元素 → 滚入可见 → 命中检测 → 遮挡时居中重滚 → 精确错误。
 *
 * 实测依据（Chrome 147，2026-12-19）：
 * - `DOM.getContentQuads({ backendNodeId })` 返回主 frame 视口 CSS px 坐标，iframe 子 frame 的节点
 *   已带有 iframe 偏移；同一坐标可直接喂给 `Input.dispatchMouseEvent`（含 shadow DOM 与同进程 iframe）。
 * - 命中检测必须在目标自己的 document 里用 `elementFromPoint`：iframe 子 frame 在自身视口坐标系里
 *   正确；shadow DOM 的 `document.elementFromPoint` 只返回 host，需沿 `host.shadowRoot.elementFromPoint`
 *   向下穿刺到真正接收事件的元素。
 * - `DOM.scrollIntoViewIfNeeded` 与 `DOM.getContentQuads` 无需 enable DOM 域。
 */
import { AxActionError, type AxCdpSender } from "./contract.js";
import { asNumber, asString, callFunctionValue, throwIfAborted } from "./cdp.js";

/** 页面侧基础 helper：元素描述与节点归一化；其它页面函数通过字符串插值复用。 */
export const AX_PAGE_HELPERS = `
function __axDescribe(el) {
  if (!el || el.nodeType !== 1) return null;
  var tag = (el.tagName || "").toLowerCase();
  var id = el.id || "";
  var role = (el.getAttribute && el.getAttribute("role")) || "";
  var name = (el.getAttribute && (el.getAttribute("aria-label") || "")) || "";
  if (!name && el.labels && el.labels.length) {
    name = (el.labels[0].textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
  }
  var text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
  return { tag: tag, id: id, role: role, name: name, text: text };
}
function __axNormalize(el) {
  if (!el) return null;
  if (el.nodeType === 1) return el;
  return el.parentElement || null;
}
`;

export interface AxElementDescription {
  tag: string;
  id: string;
  role: string;
  name: string;
  text: string;
}

export type AxHitStatus =
  | "ok"
  | "occluded"
  | "no-hit"
  | "not-visible"
  | "detached"
  | "outside-viewport";

export interface AxHitProbe {
  status: AxHitStatus;
  target: AxElementDescription | null;
  blocker?: AxElementDescription | null;
  viewport?: { width: number; height: number };
}

export interface AxClickPoint {
  x: number;
  y: number;
  width: number;
  height: number;
}

const HIT_PROBE_FUNCTION = `function () {
  ${AX_PAGE_HELPERS}
  var el = __axNormalize(this);
  var target = __axDescribe(el);
  if (!el || !el.isConnected) return { status: "detached", target: target };
  var rect = el.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return { status: "not-visible", target: target };
  var doc = el.ownerDocument || document;
  var win = doc.defaultView || window;
  var cx = rect.left + rect.width / 2;
  var cy = rect.top + rect.height / 2;
  var vw = win.innerWidth || 0;
  var vh = win.innerHeight || 0;
  if (cx < 0 || cy < 0 || cx > vw || cy > vh) {
    return { status: "outside-viewport", target: target, viewport: { width: vw, height: vh } };
  }
  var hit = doc.elementFromPoint(cx, cy);
  while (hit && hit.shadowRoot) {
    var inner = null;
    try {
      inner = hit.shadowRoot.elementFromPoint(cx, cy);
    } catch (error) {
      inner = null;
    }
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (!hit) return { status: "no-hit", target: target };
  if (hit === el || (el.contains && el.contains(hit))) return { status: "ok", target: target };
  return { status: "occluded", target: target, blocker: __axDescribe(hit) };
}`;

const CENTER_SCROLL_FUNCTION = `function () {
  ${AX_PAGE_HELPERS}
  var el = __axNormalize(this);
  if (!el || !el.isConnected) return false;
  try {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  } catch (error) {
    try {
      el.scrollIntoView();
    } catch (fallbackError) {
      return false;
    }
  }
  return true;
}`;

export function formatElementLabel(description: AxElementDescription | null | undefined): string {
  if (!description) return "an unknown element";
  const tag = description.tag || "element";
  const id = description.id ? `#${description.id}` : "";
  const parts = [`<${tag}${id}>`];
  if (description.role) parts.push(`role=${description.role}`);
  const name = description.name.trim();
  if (name) parts.push(`name=${JSON.stringify(name)}`);
  if (description.text && description.text !== name) {
    parts.push(`text=${JSON.stringify(description.text)}`);
  }
  return parts.join(" ");
}

export function staleNodeMessage(nodeId: number, detail?: string): string {
  const suffix = detail ? ` (${detail})` : "";
  return (
    `AX node ${nodeId} is stale or no longer attached to the page${suffix}. ` +
    "Do not retry the same node id; re-read state with tab.ax.state() to get current node ids."
  );
}

/** 解析 AX 节点标识为远程对象；失败是 stale node（ref_not_found），不吞掉成泛化执行错误。 */
export async function resolveAxNodeObject(
  cdp: AxCdpSender,
  nodeId: number,
  objectGroup: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  try {
    const resolved = (await cdp.send("DOM.resolveNode", {
      backendNodeId: nodeId,
      objectGroup,
    })) as { object?: { objectId?: unknown } };
    const objectId = asString(resolved?.object?.objectId);
    if (objectId) return objectId;
    throw new AxActionError("ref_not_found", staleNodeMessage(nodeId));
  } catch (error) {
    if (error instanceof AxActionError) throw error;
    throw new AxActionError(
      "ref_not_found",
      staleNodeMessage(nodeId, error instanceof Error ? error.message : String(error)),
    );
  }
}

function normalizeProbe(raw: unknown): AxHitProbe {
  if (!raw || typeof raw !== "object") {
    return { status: "detached", target: null };
  }
  const value = raw as Record<string, unknown>;
  const status = asString(value.status) as AxHitStatus;
  const allowed: AxHitStatus[] = [
    "ok",
    "occluded",
    "no-hit",
    "not-visible",
    "detached",
    "outside-viewport",
  ];
  return {
    status: allowed.includes(status) ? status : "detached",
    target: normalizeDescription(value.target),
    blocker: normalizeDescription(value.blocker),
    ...(value.viewport && typeof value.viewport === "object"
      ? {
          viewport: {
            width: asNumber((value.viewport as Record<string, unknown>).width),
            height: asNumber((value.viewport as Record<string, unknown>).height),
          },
        }
      : {}),
  };
}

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

async function inspectHitTarget(
  cdp: AxCdpSender,
  objectId: string,
  signal?: AbortSignal,
): Promise<AxHitProbe> {
  const raw = await callFunctionValue<unknown>(cdp, objectId, HIT_PROBE_FUNCTION, [], { signal });
  return normalizeProbe(raw);
}

async function scrollNodeToCenter(
  cdp: AxCdpSender,
  objectId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    return (
      (await callFunctionValue<unknown>(cdp, objectId, CENTER_SCROLL_FUNCTION, [], { signal })) ===
      true
    );
  } catch {
    return false;
  }
}

async function scrollNodeIntoViewIfNeeded(
  cdp: AxCdpSender,
  nodeId: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  try {
    await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: nodeId });
  } catch (error) {
    throw new AxActionError(
      "execution_error",
      `AX node ${nodeId} cannot be scrolled into view (it has no layout box, e.g. display:none or detached): ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        "Do not retry the same node id; re-read state with tab.ax.state() to get current node ids.",
    );
  }
}

/** 从 `DOM.getContentQuads` 中取面积最大的四边形中心（主 frame 视口 CSS px）。 */
export async function getAxClickPoint(
  cdp: AxCdpSender,
  nodeId: number,
  signal?: AbortSignal,
): Promise<AxClickPoint> {
  throwIfAborted(signal);
  let quads: number[][];
  try {
    const response = (await cdp.send("DOM.getContentQuads", { backendNodeId: nodeId })) as {
      quads?: unknown;
    };
    quads = Array.isArray(response?.quads)
      ? response.quads.filter(
          (quad): quad is number[] =>
            Array.isArray(quad) &&
            quad.length >= 8 &&
            quad.slice(0, 8).every((value) => typeof value === "number" && Number.isFinite(value)),
        )
      : [];
  } catch (error) {
    throw new AxActionError(
      "execution_error",
      `AX node ${nodeId} has no measurable content box: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        "Do not retry the same node id; re-read state with tab.ax.state() and choose another target.",
    );
  }
  let best: { quad: number[]; area: number } | undefined;
  for (const quad of quads) {
    const [x1, y1, x2, y2, x3, y3, x4, y4] = quad as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const area = Math.abs(
      (x1 * y2 - x2 * y1 + (x2 * y3 - x3 * y2) + (x3 * y4 - x4 * y3) + (x4 * y1 - x1 * y4)) / 2,
    );
    if (!best || area > best.area) best = { quad: quad.slice(0, 8), area };
  }
  if (!best || best.area <= 0) {
    throw new AxActionError(
      "execution_error",
      `AX node ${nodeId} has no visible click point (empty or zero-area content box). ` +
        "Do not retry the same node id; re-read state with tab.ax.state() and choose another target.",
    );
  }
  const q = best.quad;
  const minX = Math.min(q[0]!, q[2]!, q[4]!, q[6]!);
  const maxX = Math.max(q[0]!, q[2]!, q[4]!, q[6]!);
  const minY = Math.min(q[1]!, q[3]!, q[5]!, q[7]!);
  const maxY = Math.max(q[1]!, q[3]!, q[5]!, q[7]!);
  return {
    x: (q[0]! + q[2]! + q[4]! + q[6]!) / 4,
    y: (q[1]! + q[3]! + q[5]! + q[7]!) / 4,
    width: maxX - minX,
    height: maxY - minY,
  };
}

function describeFailure(
  kind: "click" | "type",
  nodeId: number,
  probe: AxHitProbe,
  recentered: boolean,
): AxActionError {
  const targetLabel = formatElementLabel(probe.target);
  const retryGuidance =
    `Do not retry node ${nodeId}; re-read state with tab.ax.state() and choose another target ` +
    "or act on the blocking element first.";
  switch (probe.status) {
    case "detached":
      return new AxActionError("ref_not_found", staleNodeMessage(nodeId));
    case "not-visible":
      return new AxActionError(
        "execution_error",
        `AX ${kind} target ${targetLabel} has no visible box (width or height is zero). ${retryGuidance}`,
      );
    case "outside-viewport":
      return new AxActionError(
        "execution_error",
        `AX ${kind} target ${targetLabel} could not be brought into the viewport` +
          `${recentered ? " even after scrolling it to the center" : ""}. ${retryGuidance}`,
      );
    case "no-hit":
      return new AxActionError(
        "execution_error",
        `AX ${kind} target ${targetLabel} has no hit-testable element at its center ` +
          "(pointer-events: none, clipped, or covered without a hit target). " +
          `${retryGuidance}`,
      );
    case "occluded":
    default: {
      const blockerLabel = formatElementLabel(probe.blocker);
      return new AxActionError(
        "execution_error",
        `AX ${kind} target ${targetLabel} is occluded by ${blockerLabel}` +
          `${recentered ? " even after scrolling the target to the center of the viewport" : ""}. ` +
          `${retryGuidance}`,
      );
    }
  }
}

/**
 * 滚入可见 → 中心命中检测 → 被遮挡/不可见时居中重滚并复检 → 仍失败则抛精确遮挡错误。
 * 返回主 frame 视口坐标的点击点，供可信鼠标点击（点击与 type 聚焦）复用。
 */
export async function ensureAxClickablePoint(
  cdp: AxCdpSender,
  nodeId: number,
  objectId: string,
  kind: "click" | "type",
  signal?: AbortSignal,
): Promise<AxClickPoint & { target: AxElementDescription | null }> {
  await scrollNodeIntoViewIfNeeded(cdp, nodeId, signal);
  let probe = await inspectHitTarget(cdp, objectId, signal);
  let recentered = false;
  if (
    probe.status === "occluded" ||
    probe.status === "outside-viewport" ||
    probe.status === "no-hit"
  ) {
    const scrolled = await scrollNodeToCenter(cdp, objectId, signal);
    if (scrolled) {
      recentered = true;
      probe = await inspectHitTarget(cdp, objectId, signal);
    }
  }
  if (probe.status !== "ok") throw describeFailure(kind, nodeId, probe, recentered);
  const point = await getAxClickPoint(cdp, nodeId, signal);
  return { ...point, target: probe.target };
}

/** 可信鼠标左键单击：mouseMoved → mousePressed → mouseReleased（与既有 dispatchClickAt 一致）。 */
export async function dispatchAxClick(
  cdp: AxCdpSender,
  x: number,
  y: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
}
