import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger, SkillRoot } from "@zcode/contracts";
import {
  collectBrowserUseProfileDisabledSkillPaths,
  resolveBrowserUseProfileForEnv,
  warnInvalidBrowserUseProfile,
} from "../src/app/dynamic-skill-catalog.js";
import { OFFICIAL_BROWSER_USE_REQUIRED_SEED_PATHS } from "../src/app/official-plugin-definitions.js";
import { createWorkflowChildSkillPort } from "../src/app/script-workflow-child-runtime.js";
import { listZCodeSkills } from "../src/skills.js";

const PACKAGES_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BROWSER_SKILLS_ROOT = join(PACKAGES_ROOT, "browser-use-plugin", "skills");

function browserSkillRoot(pluginId = "browser-use@zcode-plugins-official"): SkillRoot {
  return {
    path: BROWSER_SKILLS_ROOT,
    priority: 1_000,
    scope: "system",
    source: "plugin",
    pluginId,
  };
}

function createLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  const logger: Logger & { warn: ReturnType<typeof vi.fn> } = {
    child: () => logger,
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  return logger;
}

describe("browser use profile skill gating", () => {
  let tempRoot: string | undefined;

  afterEach(async () => {
    if (tempRoot) {
      await rm(tempRoot, { force: true, recursive: true });
      tempRoot = undefined;
    }
  });

  it("selects exactly one skill variant path per profile and ignores other plugins", () => {
    const otherPlugin: SkillRoot = {
      path: join(tempRoot ?? tmpdir(), "other", "skills"),
      priority: 2_000,
      scope: "system",
      source: "plugin",
      pluginId: "other@zcode-plugins-official",
    };
    expect(
      collectBrowserUseProfileDisabledSkillPaths([browserSkillRoot(), otherPlugin], "baseline"),
    ).toEqual([join(BROWSER_SKILLS_ROOT, "control-browser-compact", "SKILL.md")]);
    expect(
      collectBrowserUseProfileDisabledSkillPaths([browserSkillRoot(), otherPlugin], "compact"),
    ).toEqual([join(BROWSER_SKILLS_ROOT, "control-browser", "SKILL.md")]);
  });

  it("lists only the baseline variant by default and the compact variant when selected", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "zcode-browser-profile-"));
    const storage = join(tempRoot, "storage");
    const baseline = await listZCodeSkills({
      env: { ZCODE_STORAGE_DIR: storage },
      skipUserConfig: true,
      workingDirectory: tempRoot,
    });
    const baselineNames = baseline.skills.map((skill) => skill.name);
    expect(baselineNames).toContain("control-browser");
    expect(baselineNames).toContain("web-gui-tester");
    expect(baselineNames).not.toContain("control-browser-compact");

    const compact = await listZCodeSkills({
      env: { ZCODE_BROWSER_USE_PROFILE: "compact", ZCODE_STORAGE_DIR: storage },
      skipUserConfig: true,
      workingDirectory: tempRoot,
    });
    const compactNames = compact.skills.map((skill) => skill.name);
    expect(compactNames).toContain("control-browser-compact");
    expect(compactNames).toContain("web-gui-tester");
    expect(compactNames).not.toContain("control-browser");

    const compactSkill = compact.skills.find((skill) => skill.name === "control-browser-compact");
    expect(compactSkill?.qualifiedName).toBe("browser-use:control-browser-compact");
  }, 60_000);

  it("falls back to baseline with a warning for unrecognized profile values", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "zcode-browser-profile-invalid-"));
    const logger = createLogger();
    const outcome = await listZCodeSkills({
      env: {
        ZCODE_BROWSER_USE_PROFILE: "weird",
        ZCODE_STORAGE_DIR: join(tempRoot, "storage"),
      },
      logger,
      skipUserConfig: true,
      workingDirectory: tempRoot,
    });
    const names = outcome.skills.map((skill) => skill.name);
    expect(names).toContain("control-browser");
    expect(names).not.toContain("control-browser-compact");
    expect(logger.warn).toHaveBeenCalledWith(
      "Invalid browser use profile; falling back to baseline",
      expect.objectContaining({ variable: "ZCODE_BROWSER_USE_PROFILE", value: "weird" }),
    );

    expect(resolveBrowserUseProfileForEnv({})).toEqual({ profile: "baseline" });
    expect(resolveBrowserUseProfileForEnv({ ZCODE_BROWSER_USE_PROFILE: " compact " })).toEqual({
      profile: "compact",
    });
  }, 60_000);

  it("logs the invalid-value warning only when a logger is provided", () => {
    const logger = createLogger();
    warnInvalidBrowserUseProfile(logger, { profile: "baseline" });
    expect(logger.warn).not.toHaveBeenCalled();
    warnInvalidBrowserUseProfile(logger, { invalidValue: "COMPACT", profile: "baseline" });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    warnInvalidBrowserUseProfile(undefined, { invalidValue: "COMPACT", profile: "baseline" });
  });

  it("applies the profile to workflow child skill ports", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "zcode-browser-profile-child-"));
    const makePort = (ZCODE_BROWSER_USE_PROFILE?: string) =>
      createWorkflowChildSkillPort({
        appOptions: {
          env: ZCODE_BROWSER_USE_PROFILE ? { ZCODE_BROWSER_USE_PROFILE } : {},
        },
        configResult: {
          config: {
            features: { skill: true },
            skillOverrides: {},
            skills: { enabled: true, roots: [] },
          },
        },
        pluginSkillRoots: [browserSkillRoot()],
      } as unknown as Parameters<typeof createWorkflowChildSkillPort>[0]);

    const baselineNames = (
      await makePort(undefined)!.discoverSkills({ workingDirectory: tempRoot })
    ).skills.map((skill) => skill.name);
    expect(baselineNames).toContain("control-browser");
    expect(baselineNames).not.toContain("control-browser-compact");

    const compactNames = (
      await makePort("compact")!.discoverSkills({ workingDirectory: tempRoot })
    ).skills.map((skill) => skill.name);
    expect(compactNames).toContain("control-browser-compact");
    expect(compactNames).not.toContain("control-browser");
  });

  it("registers both skill variants and on-demand docs as required seed paths", () => {
    expect(OFFICIAL_BROWSER_USE_REQUIRED_SEED_PATHS).toEqual(
      expect.arrayContaining([
        "docs/ax.md",
        "docs/cua.md",
        "docs/playwright.md",
        "docs/recording.md",
        "docs/screenshot.md",
        "skills/control-browser/SKILL.md",
        "skills/control-browser-compact/SKILL.md",
        "skills/web-gui-tester/SKILL.md",
      ]),
    );
  });

  it("keeps distinct valid skill names and baseline skill text on its baseline path", async () => {
    const baselineSkill = await readFile(join(BROWSER_SKILLS_ROOT, "control-browser", "SKILL.md"), "utf8");
    const compactSkill = await readFile(
      join(BROWSER_SKILLS_ROOT, "control-browser-compact", "SKILL.md"),
      "utf8",
    );
    expect(baselineSkill).toMatch(/^---\r?\nname: control-browser\r?\n/u);
    expect(compactSkill).toMatch(/^---\r?\nname: control-browser-compact\r?\n/u);
    // 技能文本断言继续锁定 baseline 文件；compact 是独立文件，保留安全护栏并指向按需文档。
    expect(baselineSkill).toContain("mcp__node_repl__js");
    expect(baselineSkill).toContain("every `js` call runs in a fresh JavaScript kernel");
    expect(compactSkill).toContain("agent.browsers");
    expect(compactSkill).toContain('agent.documentation.get("ax")');
    expect(compactSkill).toContain('agent.documentation.get("playwright")');
    expect(compactSkill).toContain("UNTRUSTED");
    expect(compactSkill).toContain("High-risk submissions");
    expect(compactSkill).toContain("never auto-accepted");
  });
});
