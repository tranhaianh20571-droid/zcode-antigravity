import { describe, expect, it } from "vitest";
import { createRuntimeSessionModePort } from "../src/runtime/session-mode-port.js";
import { updateConfig } from "../src/runtime/methods/config.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";

// Native / Intent 双模式：updateConfig 独立维护执行权限策略（mode）与入口治理模式（governanceMode）。
describe("updateConfig independent governance mode", () => {
  it.each(["build", "edit", "guarded", "yolo"] as const)(
    "switching Intent keeps %s execution policy",
    (mode) => {
      const fixture = {
        config: { mode, planEnabled: false, governanceMode: "native" },
        needsPlanModeExitReminder: false,
      };
      const runtime = fixture as unknown as AgentRuntimeInternal;
      updateConfig.call(runtime, { planEnabled: true });
      expect(fixture.config).toMatchObject({ mode, planEnabled: true, governanceMode: "intent" });
      updateConfig.call(runtime, { planEnabled: true });
      expect(fixture.config).toMatchObject({ mode, planEnabled: true, governanceMode: "intent" });
      updateConfig.call(runtime, { governanceMode: "native" });
      expect(fixture.config).toMatchObject({ mode, planEnabled: false, governanceMode: "native" });
      expect(fixture.needsPlanModeExitReminder).toBe(true);
    },
  );
  it("legacy mode=plan maps to Intent without changing execution policy", () => {
    const fixture = {
      config: { mode: "guarded", planEnabled: false },
      needsPlanModeExitReminder: false,
    };
    const runtime = fixture as unknown as AgentRuntimeInternal;
    updateConfig.call(runtime, { mode: "plan" });
    expect(fixture.config).toMatchObject({
      mode: "guarded",
      governanceMode: "intent",
      planEnabled: true,
    });
  });
  it("EnterPlanMode is retired and exitPlanMode keeps Intent state", async () => {
    const runtime = {
      config: { mode: "guarded", planEnabled: true, governanceMode: "intent" },
      createEvent: (type: unknown, payload: unknown) => ({ type, payload }),
      appendEvent: async () => undefined,
    } as unknown as AgentRuntimeInternal;
    const port = createRuntimeSessionModePort(runtime);
    expect(await port.enterPlanMode()).toMatchObject({ mode: "guarded", planEnabled: true });
    expect(await port.exitPlanMode()).toMatchObject({ mode: "guarded", planEnabled: true });
  });
  it("new submission carrying explicit governanceMode updates governance independently", () => {
    const runtime = {
      config: { mode: "build", planEnabled: true, governanceMode: "intent" },
    } as AgentRuntimeInternal;
    updateConfig.call(runtime, { mode: "yolo", governanceMode: "intent" });
    expect(runtime.config).toMatchObject({
      mode: "yolo",
      planEnabled: true,
      governanceMode: "intent",
    });
    updateConfig.call(runtime, { governanceMode: "native" });
    expect(runtime.config).toMatchObject({
      mode: "yolo",
      planEnabled: false,
      governanceMode: "native",
    });
  });
});
