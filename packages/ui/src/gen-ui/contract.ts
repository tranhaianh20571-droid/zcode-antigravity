import type { GenUiStateTarget, GenUiTweak, GenUiTweakValues } from "@zcode/shared/gen-ui";
export { collectGenUiSourcePaths, matchesGenUiSourcePath } from "@/gen-ui/domain/sourceFiles.js";
export interface GenUiCardTarget extends GenUiStateTarget {
  remoteSessionId?: string;
  instanceKey: string;
  processGroupKey?: string;
  /** 仅当本轮消息实时流式完成（false -> true）时为 true；历史/切会话/重载/Fork 恒为 false。 */
  allowAutoFix?: boolean;
}
export interface GenUiPageSnapshot {
  phase: "loading" | "ready" | "error";
  height: number;
  error?: string;
  runtimeErrors: readonly string[];
  tweak: GenUiTweak | null;
  groups: GenUiTweak[];
  tweakValues: GenUiTweakValues;
  previewOriginal: boolean;
  hovered: boolean;
  escapeSequence: number;
}
export const EMPTY_GEN_UI_SNAPSHOT: GenUiPageSnapshot = {
  phase: "loading",
  height: 240,
  runtimeErrors: [],
  tweak: null,
  groups: [],
  tweakValues: {},
  previewOriginal: false,
  hovered: false,
  escapeSequence: 0,
};
export interface GenUiPage {
  subscribe(listener: () => void): () => void;
  getSnapshot(): GenUiPageSnapshot;
  bind(node: HTMLElement, expanded?: boolean): () => void;
  preview(node: HTMLElement | null): void;
  focus(): void;
  copyImage(): Promise<void>;
  setTweaks(values: GenUiTweakValues): void;
  previewTweaks(original: boolean): void;
  submitTweaks(values: GenUiTweakValues): Promise<void>;
  isBusy(): boolean;
  dispose(): Promise<void>;
}
