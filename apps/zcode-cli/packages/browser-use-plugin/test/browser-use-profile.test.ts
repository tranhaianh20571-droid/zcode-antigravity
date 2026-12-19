import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NODE_REPL_BROWSER_BRIDGE_SYMBOL } from "@zcode/node-repl-host/runtime-bridge";
import { setupBrowserRuntime } from "../src/browser-client.js";

const IAB = {
  id: "iab-runtime-1",
  generation: 1,
  type: "iab",
  name: "ZCode In-app Browser",
  capabilities: { browser: [], tab: [] },
  apiSupportOverrides: {
    "BrowserRecordingAPI.start": true,
    "BrowserRecordingAPI.status": true,
  },
};

function createBridgeGlobals(): Record<PropertyKey, unknown> {
  return {
    [NODE_REPL_BROWSER_BRIDGE_SYMBOL]: {
      assertAvailable: () => undefined,
      documentationRoot: resolve(process.cwd(), "docs"),
      execute: async () => ({ ok: true, elapsedMs: 1 }),
      list: async () => [IAB],
    },
  };
}

type RuntimeAgent = {
  browsers: { getDefault(): Promise<{ documentation(): Promise<string> }> };
  documentation: { get(name: string): Promise<string> };
};

describe("browser use plugin profile wiring", () => {
  it("reads ZCODE_BROWSER_USE_PROFILE at setup time and switches default documentation", async () => {
    const previous = process.env.ZCODE_BROWSER_USE_PROFILE;
    try {
      process.env.ZCODE_BROWSER_USE_PROFILE = "compact";
      const compactGlobals = createBridgeGlobals();
      await setupBrowserRuntime({ globals: compactGlobals });
      const compactAgent = compactGlobals.agent as RuntimeAgent;
      const compactDoc = await (await compactAgent.browsers.getDefault()).documentation();
      expect(compactDoc).not.toContain("# Playwright locator discipline");
      expect(compactDoc).toContain("## On-demand documentation");
      expect(await compactAgent.documentation.get("playwright")).toContain(
        "# Playwright locator discipline",
      );
      expect(await compactAgent.documentation.get("ax")).toContain("# AX Fast Path");
      expect(await compactAgent.documentation.get("cua")).toContain(
        "# CUA and DOM CUA Escape Hatch",
      );
      expect(await compactAgent.documentation.get("recording")).toContain(
        "# In-app Browser video recording",
      );

      delete process.env.ZCODE_BROWSER_USE_PROFILE;
      const baselineGlobals = createBridgeGlobals();
      await setupBrowserRuntime({ globals: baselineGlobals });
      const baselineAgent = baselineGlobals.agent as RuntimeAgent;
      const baselineDoc = await (await baselineAgent.browsers.getDefault()).documentation();
      expect(baselineDoc).toContain("# Playwright locator discipline");
      expect(baselineDoc).not.toContain("## On-demand documentation");

      process.env.ZCODE_BROWSER_USE_PROFILE = "COMPACT";
      const invalidGlobals = createBridgeGlobals();
      await setupBrowserRuntime({ globals: invalidGlobals });
      const invalidDoc = await (await (invalidGlobals.agent as RuntimeAgent).browsers.getDefault())
        .documentation();
      expect(invalidDoc).toContain("# Playwright locator discipline");
      expect(invalidDoc).not.toContain("## On-demand documentation");
    } finally {
      if (previous === undefined) delete process.env.ZCODE_BROWSER_USE_PROFILE;
      else process.env.ZCODE_BROWSER_USE_PROFILE = previous;
    }
  });
});
