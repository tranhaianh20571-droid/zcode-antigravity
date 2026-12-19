/**
 * 动作期间新 tab 的检测接缝。
 *
 * 两条路径共用同一套对比/等待逻辑：
 * - CDP `Target.getTargets`（实测 Chrome 147 Playwright page CDPSession 与 Electron webContents.debugger
 *   都可用；真实 JS 弹窗阻塞求值期间 `Target.getTargets` 仍立即返回）——返回 `{ targetId?, url, title }`；
 * - backend 注入的 `AxTabListProbe`（实测 Edge 159 `chrome.debugger` 会话调用 `Target.getTargets`
 *   返回 `-32000 Not allowed`，扩展 backend 改用 `tabs.list` 对比前后快照）——返回 `{ tabId?, url, title }`。
 *
 * 新 `type: "page"` target 若带 `openerId`，只认由当前 tab 打开的新 tab（避免误报用户并发打开的 tab）；
 * 两者都不可用时静默退化为不检测，不误报。
 */
import type { AxNewTab } from "./batchContract.js";
import type { AxCdpSender, AxTabListEntry, AxTabListProbe } from "./contract.js";
import { asString, delay, throwIfAborted } from "./cdp.js";

/** 发现新 tab 后等待其 url/title 就绪的短暂上限（避免把 about:blank 当作最终结果）。 */
const AX_NEW_TAB_INFO_WAIT_MS = 250;
const AX_NEW_TAB_POLL_MS = 25;

interface AxTargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
  openerId?: string;
}

interface AxTargetsBaseline {
  source: "targets";
  selfTargetId: string;
  known: ReadonlySet<string>;
}

interface AxTabsBaseline {
  source: "tabs";
  probe: AxTabListProbe;
  known: ReadonlySet<string>;
}

export type AxTargetBaseline = AxTargetsBaseline | AxTabsBaseline;

function normalizeTarget(raw: unknown): AxTargetInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const targetId = asString(value.targetId);
  if (!targetId) return null;
  const openerId = asString(value.openerId);
  return {
    targetId,
    type: asString(value.type),
    url: asString(value.url),
    title: asString(value.title),
    ...(openerId ? { openerId } : {}),
  };
}

async function fetchTargets(cdp: AxCdpSender): Promise<AxTargetInfo[] | null> {
  try {
    const response = (await cdp.send("Target.getTargets")) as { targetInfos?: unknown };
    if (!Array.isArray(response?.targetInfos)) return null;
    const targets: AxTargetInfo[] = [];
    for (const raw of response.targetInfos) {
      const normalized = normalizeTarget(raw);
      if (normalized) targets.push(normalized);
    }
    return targets;
  } catch {
    // 该 backend 不支持 Target 域（例如 chrome.debugger 返回 Not allowed）或会话已断开：
    // 退化为不检测（或由 probe 接管），不把能力缺失当成错误。
    return null;
  }
}

async function fetchProbeTabs(probe: AxTabListProbe): Promise<AxTabListEntry[] | null> {
  try {
    const entries = await probe.list();
    if (!entries) return null;
    const normalized: AxTabListEntry[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry.id !== "string" || !entry.id) continue;
      normalized.push({
        id: entry.id,
        url: asString(entry.url),
        title: asString(entry.title),
        ...(entry.tabId ? { tabId: entry.tabId } : {}),
      });
    }
    return normalized;
  } catch {
    return null;
  }
}

/**
 * 在动作/批次开始前记录已有 tab 快照；优先使用 backend 注入的 probe（不触发必败的 Target 调用），
 * 其次走 `Target.getTargets`。两者都不可用时返回 null。
 */
export async function captureAxTargetBaseline(
  cdp: AxCdpSender,
  probe?: AxTabListProbe,
  signal?: AbortSignal,
): Promise<AxTargetBaseline | null> {
  throwIfAborted(signal);
  if (probe) {
    const tabs = await fetchProbeTabs(probe);
    if (tabs) {
      return { source: "tabs", probe, known: new Set(tabs.map((entry) => entry.id)) };
    }
  }
  const targets = await fetchTargets(cdp);
  if (!targets) return null;
  let selfTargetId = "";
  try {
    const response = (await cdp.send("Target.getTargetInfo")) as {
      targetInfo?: { targetId?: unknown };
    };
    selfTargetId = asString(response?.targetInfo?.targetId);
  } catch {
    // 拿不到自身 targetId 时退化为「任何新出现的 page target」，由 baseline 集合排除旧 target。
  }
  return {
    source: "targets",
    selfTargetId,
    known: new Set(targets.map((target) => target.targetId)),
  };
}

function isNewPopupTarget(target: AxTargetInfo, baseline: AxTargetsBaseline): boolean {
  if (target.type !== "page") return false;
  if (target.targetId === baseline.selfTargetId) return false;
  if (baseline.known.has(target.targetId)) return false;
  // 已知自身 targetId 且有 openerId 时只认本 tab 打开的新 tab，避免把用户并发打开的其他 tab 误报。
  if (baseline.selfTargetId && target.openerId && target.openerId !== baseline.selfTargetId) {
    return false;
  }
  return true;
}

function isMeaningfulInfo(url: string, title: string): boolean {
  const trimmedUrl = url.trim();
  return (trimmedUrl !== "" && trimmedUrl !== "about:blank") || title.trim() !== "";
}

export interface DetectAxNewTabOptions {
  signal?: AbortSignal;
  /** 等待 url/title 就绪的上限；缺省 {@link AX_NEW_TAB_INFO_WAIT_MS}。 */
  waitMs?: number;
}

async function detectViaTargets(
  cdp: AxCdpSender,
  baseline: AxTargetsBaseline,
  options: DetectAxNewTabOptions,
): Promise<AxNewTab | undefined> {
  const targets = await fetchTargets(cdp);
  if (!targets) return undefined;
  const match = targets.find((target) => isNewPopupTarget(target, baseline));
  if (!match) return undefined;
  let latest = match;
  const deadline = Date.now() + Math.max(0, options.waitMs ?? AX_NEW_TAB_INFO_WAIT_MS);
  while (!isMeaningfulInfo(latest.url, latest.title) && Date.now() < deadline) {
    await delay(AX_NEW_TAB_POLL_MS, options.signal);
    const refreshed = await fetchTargets(cdp);
    if (!refreshed) break;
    const sameTarget = refreshed.find((target) => target.targetId === match.targetId);
    if (!sameTarget) break;
    latest = sameTarget;
  }
  return { targetId: latest.targetId, url: latest.url, title: latest.title };
}

async function detectViaProbe(
  baseline: AxTabsBaseline,
  options: DetectAxNewTabOptions,
): Promise<AxNewTab | undefined> {
  const entries = await fetchProbeTabs(baseline.probe);
  if (!entries) return undefined;
  const match = entries.find((entry) => !baseline.known.has(entry.id));
  if (!match) return undefined;
  let latest = match;
  const deadline = Date.now() + Math.max(0, options.waitMs ?? AX_NEW_TAB_INFO_WAIT_MS);
  while (!isMeaningfulInfo(latest.url, latest.title) && Date.now() < deadline) {
    await delay(AX_NEW_TAB_POLL_MS, options.signal);
    const refreshed = await fetchProbeTabs(baseline.probe);
    if (!refreshed) break;
    const sameEntry = refreshed.find((entry) => entry.id === match.id);
    if (!sameEntry) break;
    latest = sameEntry;
  }
  return {
    ...(latest.tabId ? { tabId: latest.tabId } : {}),
    url: latest.url,
    title: latest.title,
  };
}

/**
 * 对比基线快照寻找动作期间打开的新 tab，并在短时间窗口内等其 url/title 就绪。
 * 没有新 tab 或检测能力不可用时返回 undefined。
 */
export async function detectAxNewTab(
  cdp: AxCdpSender,
  baseline: AxTargetBaseline | null,
  options: DetectAxNewTabOptions = {},
): Promise<AxNewTab | undefined> {
  if (!baseline) return undefined;
  if (baseline.source === "tabs") return await detectViaProbe(baseline, options);
  return await detectViaTargets(cdp, baseline, options);
}
