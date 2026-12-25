import { buildGenUiScopeKey } from "@zcode/shared/gen-ui";
import { EMPTY_GEN_UI_SNAPSHOT, type GenUiPage, type GenUiPageSnapshot } from "../contract.js";
import { createGenUiProjectPool, type GenUiProjectPoolMember } from "../app/projectPool.js";
import { createGenUiPage, type GenUiPageInput } from "./page.js";

export interface GenUiTaskLifecycleHandlers {
  onDeleted(): void;
  onArchived(): void;
  onUnarchived?(): void;
}

export interface RetainedGenUiPage extends GenUiPage {
  readonly kind: "gen-ui";
  readonly key: string;
  readonly task: string;
  visible: boolean;
  attachConfirmation(confirm: GenUiPageInput["confirm"]): () => void;
  retry(): void;
  dispose(): Promise<void>;
}

/** 窗口级唯一项目池：LRU 上限、组内 16 张停放上限与 4h 过夜释放。 */
export const genUiProjectPool = createGenUiProjectPool();
export function setGenUiMaxRetainedProjects(max: number): void {
  genUiProjectPool.setMaxRetainedProjects(max);
}

const pages = new Map<string, RetainedGenUiPage>();
const creating = new Map<string, Promise<RetainedGenUiPage>>();

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    for (const owner of pages.values()) void owner.dispose();
    genUiProjectPool.disposeAll();
  });
}

export function acquireGenUiPage(
  input: Omit<GenUiPageInput, "confirm"> & {
    watchTaskLifecycle(handlers: GenUiTaskLifecycleHandlers): () => void;
  },
): Promise<RetainedGenUiPage> {
  const task = buildGenUiScopeKey(input.target);
  const key = `gen-ui:${JSON.stringify([task, input.target.path, input.target.instanceKey])}`;
  const existing = pages.get(key);
  if (existing) return Promise.resolve(existing);
  const pending = creating.get(key);
  if (pending) return pending;
  const owner = createOwner(key, task, input);
  pages.set(key, owner);
  const admission = Promise.resolve(owner).finally(() => creating.delete(key));
  creating.set(key, admission);
  return admission;
}

function createOwner(
  key: string,
  task: string,
  input: Omit<GenUiPageInput, "confirm"> & {
    watchTaskLifecycle(handlers: GenUiTaskLifecycleHandlers): () => void;
  },
): RetainedGenUiPage {
  const anchors = new Map<
    symbol,
    { node: HTMLElement; expanded: boolean; visible: boolean; off?: () => void }
  >();
  const confirmations = new Map<symbol, GenUiPageInput["confirm"]>();
  const listeners = new Set<() => void>();
  let core: GenUiPage | null = null;
  let snapshot: GenUiPageSnapshot = { ...EMPTY_GEN_UI_SNAPSHOT };
  let disposed = false,
    starting = false,
    epoch = 0,
    visible = false,
    archivedPendingDispose = false,
    offCore: (() => void) | undefined;
  let releasing: Promise<unknown> = Promise.resolve();

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const fail = (error: unknown) => {
    snapshot = { ...snapshot, phase: "error", error: String(error) };
    notify();
  };
  const updateVisible = (next: boolean) => {
    if (disposed) return;
    visible = next;
    owner.visible = next;
    genUiProjectPool.setVisible(owner, next);
    if (next) void ensure();
  };
  const intersection = new IntersectionObserver((entries) => {
    for (const entry of entries)
      for (const anchor of anchors.values())
        if (anchor.node === entry.target) anchor.visible = entry.isIntersecting;
    const visibleNow = [...anchors.values()].some(
      (anchor) => anchor.visible && anchor.node.isConnected,
    );
    updateVisible(visibleNow);
  });
  const syncBoundVisibility = () => {
    updateVisible(
      [...anchors.values()].some((anchor) => anchor.visible && anchor.node.isConnected),
    );
  };

  async function ensure() {
    if (disposed || starting || core || snapshot.phase === "error" || !anchors.size) return;
    starting = true;
    const generation = ++epoch;
    try {
      await releasing;
      if (disposed || generation !== epoch || !anchors.size) return;
      // 在真正创建新的沙箱 iframe 前先按项目池上限 LRU 释放后台项目组（排除当前组）。
      genUiProjectPool.activate(owner);
      if (disposed || generation !== epoch || !anchors.size) {
        genUiProjectPool.deactivate(owner);
        return;
      }
      const created = createGenUiPage({
        ...input,
        confirm: (prompt) => [...confirmations.values()].at(-1)?.(prompt) ?? Promise.resolve(null),
        onVisibility: (value) => {
          if (!disposed && core === created) updateVisible(value);
        },
        onSettled: () => genUiProjectPool.settled(owner),
      });
      core = created;
      offCore = created.subscribe(() => {
        if (core !== created) return;
        snapshot = created.getSnapshot();
        notify();
      });
      for (const anchor of anchors.values())
        anchor.off = created.bind(anchor.node, anchor.expanded);
      snapshot = created.getSnapshot();
      notify();
    } catch (error) {
      if (!disposed && generation === epoch) {
        genUiProjectPool.deactivate(owner);
        fail(error);
      }
    } finally {
      if (generation === epoch) starting = false;
    }
  }

  const hasVisibleAnchor = () =>
    visible && [...anchors.values()].some((anchor) => anchor.node.isConnected);

  const stopTask = input.watchTaskLifecycle({
    onDeleted() {
      void owner.dispose();
    },
    onArchived() {
      // 后台归档且当前无可见挂载锚点时立刻销毁内存 iframe（保留磁盘 HTML 与 widgetState）；
      // 若归档瞬间卡片仍在屏幕上可见，延后至全部锚点卸载后再释放，避免画面闪烁。
      if (hasVisibleAnchor()) {
        archivedPendingDispose = true;
        return;
      }
      void owner.dispose();
    },
    onUnarchived() {
      archivedPendingDispose = false;
    },
  });

  async function releaseCore(): Promise<void> {
    epoch++;
    starting = false;
    const previous = core;
    core = null;
    offCore?.();
    offCore = undefined;
    for (const anchor of anchors.values()) {
      anchor.off?.();
      anchor.off = undefined;
    }
    snapshot = { ...EMPTY_GEN_UI_SNAPSHOT, height: snapshot.height };
    notify();
    releasing = Promise.all([releasing, previous?.dispose()]).catch(() => undefined);
    await releasing;
  }

  const groupKey = input.target.processGroupKey ?? `workspace:${task}`;

  const owner: RetainedGenUiPage & GenUiProjectPoolMember = {
    kind: "gen-ui",
    key,
    task,
    groupKey,
    visible: false,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    release: () => releaseCore(),
    attachConfirmation(confirm) {
      const id = Symbol();
      confirmations.set(id, confirm);
      return () => {
        confirmations.delete(id);
      };
    },
    bind(node, expanded = false) {
      const id = Symbol();
      const anchor = { node, expanded, visible: true, off: core?.bind(node, expanded) };
      anchors.set(id, anchor);
      intersection.observe(node);
      syncBoundVisibility();
      void ensure();
      return () => {
        // layout cleanup 在 React 移除祖先前把活页面停放；只解除锚点，不销毁同项目沙箱。
        anchor.off?.();
        anchor.off = undefined;
        anchors.delete(id);
        if (![...anchors.values()].some((item) => item.node === node)) intersection.unobserve(node);
        if (archivedPendingDispose && anchors.size === 0) {
          void owner.dispose();
          return;
        }
        syncBoundVisibility();
      };
    },
    preview: (node) => core?.preview(node),
    focus: () => core?.focus(),
    copyImage: () => (core ? core.copyImage() : Promise.reject(new Error("Gen UI is not ready"))),
    setTweaks: (values) => core?.setTweaks(values),
    previewTweaks: (original) => core?.previewTweaks(original),
    submitTweaks: (values) =>
      core ? core.submitTweaks(values) : Promise.reject(new Error("Gen UI is not ready")),
    isBusy() {
      return starting || (core?.isBusy() ?? false);
    },
    retry() {
      if (disposed) return;
      void (async () => {
        await releaseCore();
        if (disposed) return;
        snapshot = { ...snapshot, phase: "loading", error: undefined };
        notify();
        if (anchors.size) {
          genUiProjectPool.setVisible(owner, visible);
          void ensure();
        }
      })();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      stopTask();
      intersection.disconnect();
      confirmations.clear();
      // 修复原因：此前 activate/setVisible 传入 owner 而 dispose 误传了独立对象 member，
      // 导致 Set/Map 引用不匹配，删会话后项目组与 visibleCount 永久泄漏在项目池中。
      genUiProjectPool.unregister(owner);
      await releaseCore();
      anchors.clear();
      listeners.clear();
      if (pages.get(key) === owner) pages.delete(key);
    },
  };
  return owner;
}
