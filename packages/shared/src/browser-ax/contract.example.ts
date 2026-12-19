/**
 * browser-ax 标准调用示例：agent 靠模仿写代码，这里放的就是该模仿的那份。
 *
 * 典型调用：backend 拿到目标 tab 的 CDP 会话后读一次状态，再把 `nodeIds` 记到 tab 所有者，
 * 下一次读取时传回 `previousNodeIds`，新出现的节点会带 `*` 标记。
 */
import type { AxCdpSender, AxState } from "./contract.js";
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
