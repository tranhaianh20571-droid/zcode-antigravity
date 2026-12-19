import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { BrowserInfo } from "../src/browser-client/index.js";
import {
  BROWSER_USE_PROFILE_ENV,
  resolveBrowserUseProfile,
  setupBrowserRuntime,
  type BrowserClientTransport,
} from "../src/browser-client/index.js";
import { loadBrowserDocumentation } from "../src/browser-client/documentation.js";

const docsRoot = resolve(process.cwd(), "../browser-use-plugin/docs");

const IAB: BrowserInfo = {
  id: "iab-runtime-1",
  generation: 1,
  type: "iab",
  name: "ZCode In-app Browser",
  capabilities: { browser: [], tab: [{ id: "dom-cua", description: "DOM" }] },
  apiSupportOverrides: {
    "BrowserUser.claimTab": true,
    "BrowserRecordingAPI.start": true,
    "BrowserRecordingAPI.status": true,
    "Tabs.finalize": true,
    "Tab.markDeliverable": true,
    "Tab.markHandoff": true,
  },
};

const transport: BrowserClientTransport = {
  list: async () => [IAB],
  execute: async () => ({ ok: true, elapsedMs: 1 }),
};

describe("browser use profile resolution", () => {
  it("defaults to baseline for unset, empty and whitespace values", () => {
    expect(resolveBrowserUseProfile(undefined)).toEqual({ profile: "baseline" });
    expect(resolveBrowserUseProfile("")).toEqual({ profile: "baseline" });
    expect(resolveBrowserUseProfile("   ")).toEqual({ profile: "baseline" });
  });

  it("accepts baseline and compact after trimming whitespace", () => {
    expect(resolveBrowserUseProfile("baseline")).toEqual({ profile: "baseline" });
    expect(resolveBrowserUseProfile("  compact  ")).toEqual({ profile: "compact" });
  });

  it("falls back to baseline and reports unrecognized values", () => {
    expect(resolveBrowserUseProfile("weird")).toEqual({
      profile: "baseline",
      invalidValue: "weird",
    });
    expect(resolveBrowserUseProfile(" COMPACT ")).toEqual({
      profile: "baseline",
      invalidValue: "COMPACT",
    });
  });

  it("pins the public environment variable name", () => {
    expect(BROWSER_USE_PROFILE_ENV).toBe("ZCODE_BROWSER_USE_PROFILE");
  });
});

describe("browser documentation profile behavior", () => {
  it("keeps baseline default documentation unchanged and includes Playwright", () => {
    const baseline = loadBrowserDocumentation(docsRoot, undefined, IAB);
    const explicitBaseline = loadBrowserDocumentation(docsRoot, undefined, IAB, {
      profile: "baseline",
    });
    expect(explicitBaseline).toBe(baseline);
    expect(baseline).toContain("# Playwright locator discipline");
    expect(baseline).toContain("Construct locators only from the latest relevant domSnapshot");
    expect(baseline).toContain("# Built-in Browser Automation API");
    expect(baseline).toContain("# Workflow");
    // 新增与既有的 lookup 文档都不进入 baseline 默认拼接。
    expect(baseline).not.toContain("# Screenshots");
    expect(baseline).not.toContain("# In-app Browser video recording");
    expect(baseline).not.toContain("# CUA and DOM CUA Escape Hatch");
    expect(baseline).not.toContain("# AX Fast Path");
    expect(baseline).not.toContain("## On-demand documentation");
  });

  it("removes Playwright, CUA, screenshot, recording and AX guides from compact default docs", () => {
    const compact = loadBrowserDocumentation(docsRoot, undefined, IAB, { profile: "compact" });
    expect(compact).toContain("# Built-in Browser Automation API");
    expect(compact).toContain("# Safety");
    // baseline 的 overview/workflow 固化仪式化轮次要求，compact 同样改为按需读取。
    expect(compact).not.toContain("# Workflow");
    expect(compact).not.toContain("Start from the browser object model");
    expect(compact).not.toContain("# Playwright locator discipline");
    expect(compact).not.toContain("# Screenshots");
    expect(compact).not.toContain("# In-app Browser video recording");
    expect(compact).not.toContain("# CUA and DOM CUA Escape Hatch");
    expect(compact).not.toContain("# AX Fast Path");
    expect(compact).toContain("## On-demand documentation");
    expect(compact).toContain('- `overview`:');
    expect(compact).toContain('- `workflow`:');
    expect(compact).toContain('- `playwright`:');
    expect(compact).toContain('- `cua`:');
    expect(compact).toContain('- `ax`:');
    expect(compact).toContain('- `screenshots`:');
    expect(compact).toContain('- `recording`:');
    expect(compact).toContain('agent.documentation.get("<name>")');
  });

  it("allows on-demand lookup by name in both profiles, including capability-gated docs without a descriptor", () => {
    for (const profile of ["baseline", "compact"] as const) {
      expect(
        loadBrowserDocumentation(docsRoot, "playwright", IAB, { profile }),
      ).toContain("# Playwright locator discipline");
      expect(loadBrowserDocumentation(docsRoot, "screenshots", IAB, { profile })).toContain(
        "# Screenshots",
      );
      expect(loadBrowserDocumentation(docsRoot, "cua", IAB, { profile })).toContain(
        "# CUA and DOM CUA Escape Hatch",
      );
      expect(loadBrowserDocumentation(docsRoot, "ax", IAB, { profile })).toContain(
        "# AX Fast Path",
      );
      // agent.documentation.get(name) 没有 descriptor；recording 的 when 门控不应挡住显式读取。
      expect(loadBrowserDocumentation(docsRoot, "recording", undefined, { profile })).toContain(
        "# In-app Browser video recording",
      );
      expect(() =>
        loadBrowserDocumentation(docsRoot, "missing-guide", undefined, { profile }),
      ).toThrow(/not found/i);
    }
    // 有 descriptor 时仍按能力门控：非 IAB 后端不返回 IAB-only 的 recording 文档。
    expect(() =>
      loadBrowserDocumentation(
        docsRoot,
        "recording",
        { ...IAB, type: "cdp", apiSupportOverrides: {} },
        { profile: "compact" },
      ),
    ).toThrow(/not found/i);
  });

  it("wires compact and baseline profiles through setupBrowserRuntime", async () => {
    const compactGlobals: Record<string, unknown> = {};
    setupBrowserRuntime({
      globals: compactGlobals,
      transport,
      documentationRoot: docsRoot,
      profile: "compact",
    });
    const compactAgent = compactGlobals.agent as {
      browsers: { getDefault(): Promise<{ documentation(): Promise<string> }> };
      documentation: { get(name: string): Promise<string> };
    };
    const compactDoc = await (await compactAgent.browsers.getDefault()).documentation();
    expect(compactDoc).not.toContain("# Playwright locator discipline");
    expect(compactDoc).toContain("## On-demand documentation");
    expect(await compactAgent.documentation.get("playwright")).toContain(
      "# Playwright locator discipline",
    );

    const baselineGlobals: Record<string, unknown> = {};
    setupBrowserRuntime({
      globals: baselineGlobals,
      transport,
      documentationRoot: docsRoot,
    });
    const baselineAgent = baselineGlobals.agent as {
      browsers: { getDefault(): Promise<{ documentation(): Promise<string> }> };
    };
    const baselineDoc = await (await baselineAgent.browsers.getDefault()).documentation();
    expect(baselineDoc).toContain("# Playwright locator discipline");
    expect(baselineDoc).not.toContain("## On-demand documentation");
  });
});
