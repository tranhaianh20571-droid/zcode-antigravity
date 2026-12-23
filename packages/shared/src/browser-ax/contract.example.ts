/**
 * browser-ax 标准调用示例：agent 靠模仿写代码，这里放的就是该模仿的那份。
 *
 * 典型调用：backend 拿到目标 tab 的 CDP 会话后读一次状态，再把 `nodeIds` 记到 tab 所有者，
 * 下一次读取时传入 `previousNodeIds`，新出现的节点会带 `*` 标记；动作（click/type）凭节点标识
 * 寻址，默认在同一次返回里带回 settle 后的最新状态。
 */
import type { AxCdpSender, AxState, BatchAxInput } from "./contract.js";
import { batchAx } from "./batch.js";
import { clickAx, typeAx } from "./actions.js";
import { readAxState } from "./readAxState.js";

export async function exampleReadAxState(
  cdp: AxCdpSender,
  previousNodeIds: readonly number[],
): Promise<AxState> {
  return await readAxState({
    cdp,
    previousNodeIds,
    // backend 已知弹窗时传入，渲染在状态顶部；没有就省略。
    dialog: null,
    maxChars: 12_000,
  });
}

export async function exampleAxActions(
  cdp: AxCdpSender,
  nodeIds: { input: number; submit: number },
) {
  const typed = await typeAx({ cdp, nodeId: nodeIds.input, text: "ZCode", dialog: null });
  // 动作结果里同时带回 action 摘要与最新状态；失败时抛 AxActionError（带可操作指引）。
  const clicked = await clickAx({ cdp, nodeId: nodeIds.submit, dialog: null });
  return { typed: typed.state?.text ?? "", clicked: clicked.action };
}

export async function exampleAxBatch(
  cdp: AxCdpSender,
  nodeIds: { name: number; email: number; submit: number },
  readDialog: NonNullable<BatchAxInput["readDialog"]>,
) {
  // 同一静态表单的确定性步骤串联；跳转/新 tab/弹窗类动作必须是最后一步。
  const result = await batchAx({
    cdp,
    steps: [
      { kind: "type", nodeId: nodeIds.name, text: "ZCode" },
      { kind: "type", nodeId: nodeIds.email, text: "zcode@example.com" },
      { kind: "click", nodeId: nodeIds.submit },
    ],
    dialog: null,
    readDialog,
  });
  // 步骤失败不抛出：看 action.aborted / abortReason / error / newTab，并读回显或重新取状态。
  return { state: result.state, action: result.action };
}
