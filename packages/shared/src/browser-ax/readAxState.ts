/**
 * AX Fast Path 状态读取核心。
 *
 * 只依赖 `AxCdpSender`（发一条 CDP 命令），不依赖 Electron / Playwright，因此 IAB、
 * External Browser Bridge 与 CLI headless 共用同一份实现。
 * 规格：docs/browser-use/2026-12-19-browser-ax-fast-path-spec.md。
 *
 * 实测依据（Chrome 147，2026-12-19）：
 * - `opacity: 0` 的文本会出现在 AX 树里（`ignored: false`），必须自行按 checkVisibility 过滤；
 *   `display:none` / `visibility:hidden` / `aria-hidden` 已被 Chrome 剪掉。
 * - 主 frame 的 AX 树不含任何 iframe 内容；主会话 `getFullAXTree({ frameId })` 可取到同源与跨源子 frame，
 *   且 `backendDOMNodeId` 跨 frame 不冲突，可直接作为节点标识。
 * - AX 节点顺序不是文档顺序，必须按 `childIds` 做 DFS。
 * - `Accessibility.getFullAXTree` / `DOM.resolveNode` / `DOM.describeNode` / `Page.getFrameTree`
 *   都无需 enable 任何 CDP 域；JS 弹窗打开期间也不阻塞。因此这里不创建需要清理的域状态，
 *   只在 finally 里用 objectGroup 一次性释放自己创建的 remote object。
 * - shadow DOM 节点在 AX 树里但不在 `DOM.getDocument` 里，所以不能用一次性 `querySelectorAll`
 *   批量判定可见性，只能逐节点解析。
 */
import {
  AX_STATE_DEFAULT_MAX_CHARS,
  AX_STATE_MAX_CHARS_LIMITS,
  type AxCdpSender,
  type AxDialog,
  type AxState,
  type ReadAxStateInput,
} from "./contract.js";
import { createAxDialogWatch, isAxDialogDetectedError } from "./dialogWatch.js";
import {
  AX_DIALOG_STATE_READ_TIMEOUT_MS,
  buildPartialDialogState,
  readAxPageIdentity,
  safeReadDialog,
  withTimeout,
} from "./dialogState.js";
import { isAbortError } from "./cdp.js";

/** 逐节点可见性判定的并发上限；实测 2403 节点全并行约 818ms，这里留出余量又不打满连接。 */
const VERIFY_CONCURRENCY = 24;
/** 可见性判定的节点总量上限；超出部分不输出、计入 `unverified`，不做「当作可见」的兜底。 */
const MAX_VERIFIED_NODES = 4_000;
/** 超长裁剪时头部占用的预算比例；尾部保留弹窗与底栏按钮。 */
const HEAD_BUDGET_RATIO = 0.8;

/** 永远不渲染、只遍历子节点的角色：行内文本盒是纯噪声，根节点信息已在头部。 */
const NEVER_RENDERED_ROLES = new Set(["InlineTextBox", "RootWebArea"]);
/** 没有 name / value 时不渲染的纯容器角色，避免把结构噪声写进状态。 */
const CONTAINER_ROLES = new Set([
  "generic",
  "GenericContainer",
  "MenuListPopup",
  "none",
  "presentation",
  "paragraph",
  "group",
  "LabelText",
  "Section",
  "Div",
  "List",
]);

/** 渲染成状态标记的 AX 属性；值为字符串或布尔两种形态（实测 `checked="true"`、`disabled=true`）。 */
const STATE_FLAGS = ["checked", "disabled", "expanded", "selected", "focused", "required"] as const;

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}

interface FrameAx {
  byId: Map<string, AxNode>;
  root: AxNode | undefined;
}

interface RenderNode {
  node: AxNode;
  children: RenderNode[];
}

interface Verified {
  visible: boolean;
  password: boolean;
}

interface Entry {
  id: number;
  line: string;
}

let objectGroupCounter = 0;

function abortError(): Error {
  return new DOMException("AX state read cancelled", "AbortError");
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isTruthyFlag(value: unknown): boolean {
  return value === true || value === "true";
}

function roleOf(node: AxNode): string {
  return asString(node.role?.value);
}

function clampMaxChars(maxChars: number | undefined): number {
  if (maxChars === undefined || !Number.isFinite(maxChars)) return AX_STATE_DEFAULT_MAX_CHARS;
  return Math.min(
    AX_STATE_MAX_CHARS_LIMITS.max,
    Math.max(AX_STATE_MAX_CHARS_LIMITS.min, Math.trunc(maxChars)),
  );
}

/** 收集 frame 树里的全部 frame id（含主 frame 与任意深度嵌套）。 */
function collectFrameIds(frameTree: unknown): string[] {
  const ids: string[] = [];
  const walk = (node: unknown): void => {
    const frame = (node as { frame?: { id?: unknown } } | undefined)?.frame;
    const id = asString(frame?.id);
    if (id) ids.push(id);
    for (const child of (node as { childFrames?: unknown[] } | undefined)?.childFrames ?? []) {
      walk(child);
    }
  };
  walk(frameTree);
  return ids;
}

async function fetchFrameAx(
  cdp: AxCdpSender,
  frameId: string | undefined,
  signal: AbortSignal | undefined,
): Promise<FrameAx> {
  const response = (await cdp.send(
    "Accessibility.getFullAXTree",
    frameId ? { frameId } : undefined,
  )) as { nodes?: unknown };
  const nodes = (Array.isArray(response?.nodes) ? response.nodes : []) as AxNode[];
  const byId = new Map<string, AxNode>();
  for (const node of nodes) {
    if (typeof node?.nodeId === "string") byId.set(node.nodeId, node);
  }
  if (signal?.aborted) throw abortError();
  return { byId, root: nodes.find((node) => roleOf(node) === "RootWebArea") ?? nodes[0] };
}

/** iframe 元素 → 该 frame 的 frameId；主会话 `DOM.describeNode` 对同源、跨源与嵌套 iframe 都成立。 */
async function describeFrameId(cdp: AxCdpSender, backendNodeId: number): Promise<string> {
  try {
    const described = (await cdp.send("DOM.describeNode", { backendNodeId })) as {
      node?: { frameId?: unknown };
    };
    return asString(described?.node?.frameId);
  } catch (error) {
    // 弹窗观察器的中止信号必须穿透这里的兜底，不能被当作「frame 不可描述」继续读取。
    if (isAxDialogDetectedError(error)) throw error;
    // frame 已被销毁或不可描述：当作没有子 frame，只渲染 iframe 节点本身。
    return "";
  }
}

async function buildRenderTree(
  cdp: AxCdpSender,
  node: AxNode,
  frame: FrameAx,
  frames: Map<string, FrameAx>,
  unreadFrames: Set<string>,
  signal: AbortSignal | undefined,
): Promise<RenderNode> {
  const children: RenderNode[] = [];
  for (const childId of node.childIds ?? []) {
    const child = frame.byId.get(childId);
    if (child)
      children.push(await buildRenderTree(cdp, child, frame, frames, unreadFrames, signal));
  }
  if (roleOf(node) === "Iframe" && node.backendDOMNodeId !== undefined) {
    const frameId = await describeFrameId(cdp, node.backendDOMNodeId);
    // iframe 元素能描述出 frameId 但主会话 Page.getFrameTree 看不到它（跨源/OOPIF 子会话）：
    // 该子 frame 的内容、弹窗与子会话事件都不在本会话观测范围，记录盲区而不是假装完整。
    if (frameId && !frames.has(frameId)) unreadFrames.add(frameId);
    const childFrame = frameId ? frames.get(frameId) : undefined;
    if (childFrame?.root) {
      for (const childId of childFrame.root.childIds ?? []) {
        const child = childFrame.byId.get(childId);
        if (child) {
          children.push(
            await buildRenderTree(cdp, child, childFrame, frames, unreadFrames, signal),
          );
        }
      }
    }
  }
  if (signal?.aborted) throw abortError();
  return { node, children };
}

const VERIFY_FUNCTION = `function () {
  var el = this.nodeType === 1 ? this : this.parentElement;
  if (!el || typeof el.checkVisibility !== "function") return null;
  return {
    visible: el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) === true,
    password: el.type === "password",
  };
}`;

function normalizeVerified(raw: unknown): Verified | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { visible?: unknown; password?: unknown };
  if (typeof value.visible !== "boolean") return null;
  return { visible: value.visible, password: value.password === true };
}

/**
 * 逐节点判定可见性与密码属性。判定失败（节点已销毁、脚本异常）按「未判定」处理，
 * 调用方据此不输出该节点，不做「当作可见」的兜底。
 */
async function verifyNodes(
  cdp: AxCdpSender,
  backendNodeIds: readonly number[],
  objectGroup: string,
  signal: AbortSignal | undefined,
): Promise<Map<number, Verified | null>> {
  const results = new Map<number, Verified | null>();
  let cursor = 0;
  const workerCount = Math.min(VERIFY_CONCURRENCY, backendNodeIds.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < backendNodeIds.length) {
      const backendNodeId = backendNodeIds[cursor++];
      if (backendNodeId === undefined) continue;
      if (signal?.aborted) throw abortError();
      try {
        const resolved = (await cdp.send("DOM.resolveNode", {
          backendNodeId,
          objectGroup,
        })) as { object?: { objectId?: unknown } };
        const objectId = asString(resolved?.object?.objectId);
        if (!objectId) {
          results.set(backendNodeId, null);
          continue;
        }
        const evaluated = (await cdp.send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: VERIFY_FUNCTION,
          returnByValue: true,
        })) as { result?: { value?: unknown } };
        results.set(backendNodeId, normalizeVerified(evaluated?.result?.value));
      } catch (error) {
        // 弹窗在逐节点判定期间出现：立即中止整次状态读取并转为部分状态，不能把拒绝吞成「未判定」。
        if (isAxDialogDetectedError(error)) throw error;
        results.set(backendNodeId, null);
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function stateFlagSuffix(node: AxNode): string {
  const flags: string[] = [];
  for (const property of node.properties ?? []) {
    const name = asString(property?.name);
    if (!(STATE_FLAGS as readonly string[]).includes(name)) continue;
    if (!isTruthyFlag(property?.value?.value)) continue;
    flags.push(name);
  }
  return flags.length > 0 ? ` (${flags.join(", ")})` : "";
}

function shouldRender(node: AxNode): boolean {
  const role = roleOf(node);
  if (NEVER_RENDERED_ROLES.has(role)) return false;
  if (asString(node.name?.value) || asString(node.value?.value)) return true;
  return !CONTAINER_ROLES.has(role);
}

/**
 * 是否需要可见性判定（也是渲染遍历的分界）。
 * 行内文本盒与根节点不判定：行内文本盒是纯噪声；根节点的 `backendDOMNodeId` 指向 `document`
 * （`nodeType 9`、没有 `parentElement`），判定函数对它返回 null，会连带剪掉整棵子树。
 */
function isCandidate(node: AxNode): boolean {
  return (
    node.ignored !== true &&
    typeof node.backendDOMNodeId === "number" &&
    !NEVER_RENDERED_ROLES.has(roleOf(node))
  );
}

function renderLine(node: AxNode, id: number, verified: Verified, isNew: boolean): string {
  const role = roleOf(node);
  const name = asString(node.name?.value).replace(/\s+/gu, " ").trim();
  const value = verified.password
    ? "[redacted]"
    : asString(node.value?.value).replace(/\s+/gu, " ").trim();
  const parts = [`[${id}]`, role];
  if (name) parts.push(JSON.stringify(name));
  if (value) parts.push(`= ${JSON.stringify(value)}`);
  const line = parts.join(" ") + stateFlagSuffix(node);
  return isNew ? `${line} *` : line;
}

function truncateEntries(entries: Entry[], budget: number): { kept: Entry[]; omitted: number } {
  let total = 0;
  for (const entry of entries) total += entry.line.length + 1;
  if (total <= budget) return { kept: entries, omitted: 0 };

  const headBudget = Math.floor(budget * HEAD_BUDGET_RATIO);
  const head: Entry[] = [];
  let used = 0;
  let headIndex = 0;
  while (headIndex < entries.length) {
    const entry = entries[headIndex];
    if (!entry) break;
    const cost = entry.line.length + 1;
    if (used + cost > headBudget) break;
    head.push(entry);
    used += cost;
    headIndex += 1;
  }

  const tail: Entry[] = [];
  let tailUsed = 0;
  let tailIndex = entries.length;
  while (tailIndex > headIndex) {
    const entry = entries[tailIndex - 1];
    if (!entry) break;
    const cost = entry.line.length + 1;
    if (tailUsed + cost > budget - used) break;
    tail.push(entry);
    tailUsed += cost;
    tailIndex -= 1;
  }

  return { kept: [...head, ...tail.reverse()], omitted: tailIndex - headIndex };
}

/**
 * 弹窗已确认打开时的状态读取：先做 ≤250ms 有界完整读取尝试（个别环境弹窗不阻塞求值时可拿到完整状态），
 * 失败/超时则用 `Page.getNavigationHistory`（≤250ms）构造诚实部分状态，避免挂到命令预算耗尽。
 *
 * 有界尝试使用 cutoff 包装：超时后放弃的读取不再发出后续 CDP 调用，也不影响后续命令的会话。
 */
export async function readAxStateForOpenDialog(
  input: ReadAxStateInput,
  dialog: AxDialog,
  fallbackUrl: string = input.fallbackUrl ?? "",
): Promise<AxState> {
  let abandoned = false;
  const cutoff: AxCdpSender = {
    send: (method: string, params?: unknown): Promise<unknown> => {
      if (abandoned) return Promise.reject(new Error("AX dialog state read abandoned"));
      return input.cdp.send(method, params);
    },
  };
  try {
    return await withTimeout(
      readAxStateCore({ ...input, cdp: cutoff, dialog }),
      AX_DIALOG_STATE_READ_TIMEOUT_MS,
      "dialog state read",
      () => {
        abandoned = true;
      },
    );
  } catch (error) {
    if (isAbortError(error) || input.signal?.aborted) throw error;
    const identity = await readAxPageIdentity(input.cdp, fallbackUrl);
    return buildPartialDialogState(identity, dialog);
  }
}

/**
 * 读取当前页面的 AX 状态。实现 {@link BrowserAxContract}。
 *
 * 单条命令内自建自销：只创建 remote object（objectGroup），在 finally 中一次性释放；
 * 不 enable 任何 CDP 域，因此不留下跨命令需要清理的状态。
 *
 * 传入 `readDialog` 时感知 JS 弹窗：
 * - 开始前已报告弹窗：走 {@link readAxStateForOpenDialog}（有界尝试 + 部分状态回退）；
 * - 读取途中出现弹窗：弹窗观察器立即拒绝在途 CDP 调用，转为部分状态（已取得的 url/title 用作头部）；
 * - 未传入 `readDialog`：保持原行为，只渲染静态注入的 `dialog` 头部。
 */
export async function readAxState(input: ReadAxStateInput): Promise<AxState> {
  const { cdp, readDialog } = input;
  if (!readDialog) return await readAxStateCore(input);
  const openDialog = safeReadDialog(readDialog);
  if (openDialog) return await readAxStateForOpenDialog(input, openDialog);
  const watch = createAxDialogWatch(cdp, readDialog, input.signal);
  try {
    const state = await readAxStateCore({ ...input, cdp: watch.cdp, dialog: input.dialog ?? null });
    const lateDialog = watch.detected();
    if (lateDialog) {
      // 读取结束瞬间才侦测到弹窗：丢弃可能缺少弹窗头部的状态，返回诚实的部分状态。
      return buildPartialDialogState({ url: state.url, title: state.title }, lateDialog);
    }
    return state;
  } catch (error) {
    if (isAxDialogDetectedError(error)) {
      return await readAxStateForOpenDialog(input, error.dialog);
    }
    throw error;
  } finally {
    watch.dispose();
  }
}

async function readAxStateCore(input: ReadAxStateInput): Promise<AxState> {
  const { cdp, previousNodeIds, dialog, signal } = input;
  if (signal?.aborted) throw abortError();
  const maxChars = clampMaxChars(input.maxChars);
  const objectGroup = `zcode-ax-${Date.now().toString(36)}-${(objectGroupCounter++).toString(36)}`;
  const previous = new Set(previousNodeIds ?? []);

  try {
    const meta = (await cdp.send("Runtime.evaluate", {
      expression:
        "({ url: location.href, title: document.title, readyState: document.readyState })",
      returnByValue: true,
    })) as { result?: { value?: { url?: unknown; title?: unknown; readyState?: unknown } } };
    const metaValue = meta?.result?.value ?? {};
    const url = asString(metaValue.url);
    const title = asString(metaValue.title);
    const loading = asString(metaValue.readyState) !== "complete";

    const frameTree = (await cdp.send("Page.getFrameTree")) as { frameTree?: unknown };
    const frameIds = collectFrameIds(frameTree?.frameTree);
    const frames = new Map<string, FrameAx>();
    for (const frameId of frameIds) {
      frames.set(frameId, await fetchFrameAx(cdp, frameId, signal));
    }
    const mainFrameId = frameIds[0];
    const mainFrame = mainFrameId ? frames.get(mainFrameId) : undefined;
    if (!mainFrame?.root) {
      throw new Error("AX state read failed: accessibility tree has no root node");
    }

    const unreadFrames = new Set<string>();
    const tree = await buildRenderTree(
      cdp,
      mainFrame.root,
      mainFrame,
      frames,
      unreadFrames,
      signal,
    );

    // 只对会进入候选输出的节点做判定（先 DFS 收集，再判定），不对整棵树判定。
    const candidates: number[] = [];
    const collect = (renderNode: RenderNode): void => {
      if (isCandidate(renderNode.node)) candidates.push(renderNode.node.backendDOMNodeId as number);
      for (const child of renderNode.children) collect(child);
    };
    collect(tree);

    const toVerify = candidates.slice(0, MAX_VERIFIED_NODES);
    const verified = await verifyNodes(cdp, toVerify, objectGroup, signal);
    if (signal?.aborted) throw abortError();

    const entries: Entry[] = [];
    // 未判定 = 超出预算或逐节点判定失败；按候选集合精确计数，不随剪枝漏算子树。
    let unverified = 0;
    for (const id of candidates) {
      const result = verified.get(id);
      if (result === undefined || result === null) unverified += 1;
    }
    const render = (renderNode: RenderNode): void => {
      const node = renderNode.node;
      // 候选与渲染必须用同一条规则，否则会出现「不在候选里却被当作未判定而剪掉子树」的空洞。
      if (!isCandidate(node)) {
        for (const child of renderNode.children) render(child);
        return;
      }
      const id = node.backendDOMNodeId as number;
      const result = verified.get(id);
      // 未判定（超出预算或判定失败）与不可见都不输出；整棵子树一并剪掉，不做「当作可见」的兜底。
      if (result === undefined || result === null) return;
      if (!result.visible) return;
      // 密码节点只输出脱敏行，不遍历子树（子节点是浏览器掩码后的文本，没有信息量）。
      if (result.password) {
        entries.push({ id, line: renderLine(node, id, result, !previous.has(id)) });
        return;
      }
      if (shouldRender(node)) {
        entries.push({ id, line: renderLine(node, id, result, !previous.has(id)) });
      }
      for (const child of renderNode.children) render(child);
    };
    render(tree);

    const header = [
      `url: ${url}`,
      `title: ${title}`,
      `loading: ${loading}`,
      ...(dialog ? [`[dialog ${dialog.type}: ${JSON.stringify(dialog.message)}]`] : []),
    ];
    const bodyBudget = Math.max(0, maxChars - header.join("\n").length - 1);
    const { kept, omitted } = truncateEntries(entries, bodyBudget);

    const notes: string[] = [];
    if (omitted > 0) notes.push(`… omitted ${omitted} nodes …`);
    if (unverified > 0) notes.push(`… ${unverified} nodes not verified …`);
    if (unreadFrames.size > 0) {
      // 扩展侧会丢弃子会话（sessionId）事件，主会话也读不到 OOPIF 子树；如实标注盲区，
      // 不让模型把「没看到」误当成「不存在」。
      notes.push(
        `… ${unreadFrames.size} child frame(s) not observed (cross-origin/OOPIF): content, dialogs and child-session events are invisible …`,
      );
    }

    const text = [...header, ...kept.map((entry) => entry.line), ...notes].join("\n");
    return {
      url,
      title,
      loading,
      text,
      nodeIds: kept.map((entry) => entry.id),
      omitted,
      unverified,
    };
  } finally {
    // 释放本次创建的全部 remote object；失败不影响已读到的状态。
    await cdp.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => undefined);
  }
}
