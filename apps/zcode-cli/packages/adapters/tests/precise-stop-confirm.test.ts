// Ticket 05 Pass 5A-3b：精准取消的「确认进程树已退出」探测。
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { confirmProcessTreeExit, isProcessAlive } from "../src/exec/process-tree.js";

function waitForClose(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve) => {
    child.once("close", () => resolve());
  });
}

describe("confirmProcessTreeExit", () => {
  it("已退出的进程树立即确认", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const pid = child.pid;
    expect(pid).toBeTypeOf("number");
    await waitForClose(child);

    await expect(
      confirmProcessTreeExit(pid!, { timeoutMs: 2_000, intervalMs: 20 }),
    ).resolves.toBe(true);
  });

  it("仍存活的进程在窗口内返回未确认", async () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    await expect(
      confirmProcessTreeExit(process.pid, { timeoutMs: 60, intervalMs: 20 }),
    ).resolves.toBe(false);
  });

  it("非法 pid 视为已结束", async () => {
    await expect(confirmProcessTreeExit(0, { timeoutMs: 50 })).resolves.toBe(true);
  });
});
