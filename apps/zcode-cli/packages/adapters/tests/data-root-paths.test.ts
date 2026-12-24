import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getDefaultConfigPath, resolvePath } from "../src/config/file-config.adapter.js";
import { resolveDefaultSkillRoots } from "../src/skills/roots.js";
import { DefaultRuntimeConfig as DefaultConfig } from "@zcode/contracts";
import { resolveDefaultBrowserStatePath } from "../src/browser/storage-state.js";
import { resolveDefaultOutputRootDir } from "../src/exec/execution-utils.js";
import { getDefaultLogDir } from "../src/logging/index.js";
import { resolveDefaultMemoryDiagnosticDirectory } from "../src/memory-diagnostics/index.js";
import { getModelIOBaseDir } from "../src/model/runner-debug.js";
import {
  getDefaultSessionDbPath,
  resolveZCodeRootDir,
} from "../src/storage/session-store/paths.js";
import {
  getDefaultWorkflowDefinitionsRoot,
  getDefaultWorkflowRoot,
} from "../src/workflow/index.js";

describe("CLI data root propagation", () => {
  it("expands runtime defaults under the desktop root without redirecting other home paths", async () => {
    const root = join(homedir(), "Zeno", "data", ".zcode");
    vi.stubEnv("ZCODE_HOME", root);
    try {
      expect(resolvePath(DefaultConfig.storage.sessionDbPath)).toBe(
        join(root, "cli", "db", "db.sqlite"),
      );
      expect(getDefaultConfigPath()).toBe(join(root, "cli", "config.json"));
      expect(resolvePath("~/.zcode-other/file")).toBe(join(homedir(), ".zcode-other", "file"));
      const roots = await resolveDefaultSkillRoots(process.cwd());
      expect(roots.map((item) => item.path)).toContain(join(root, "skills"));
      expect(roots.map((item) => item.path)).toContain(join(homedir(), ".agents", "skills"));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("honors injected ZCODE_HOME / ZCODE_STORAGE_DIR / ZCODE_DATA_BASE_DIR in priority order", () => {
    const base = join("D:", "Zeno", "data");
    const storage = join(base, ".zcode");
    const env = {
      HOME: join("C:", "Users", "Real"),
      ZCODE_DATA_BASE_DIR: base,
      ZCODE_STORAGE_DIR: storage,
      ZCODE_HOME: join("D:", "CustomHome", ".zcode"),
    };

    expect(resolveZCodeRootDir(env)).toBe(join("D:", "CustomHome", ".zcode"));
    expect(resolveZCodeRootDir({ ...env, ZCODE_HOME: "" })).toBe(storage);
    expect(resolveZCodeRootDir({ ...env, ZCODE_HOME: "", ZCODE_STORAGE_DIR: "" })).toBe(
      join(base, ".zcode"),
    );
    expect(
      resolveZCodeRootDir({
        ...env,
        ZCODE_HOME: "",
        ZCODE_STORAGE_DIR: "",
        ZCODE_DATA_BASE_DIR: "",
      }),
    ).toBe(join(homedir(), ".zcode"));
    expect(resolveZCodeRootDir({}, "/fixture-home")).toBe(join("/fixture-home", ".zcode"));
  });

  it("routes session DB, logs, debug/rollout, memory diagnostics and workflows under the injected root", () => {
    const root = join("D:", "Zeno", "data", ".zcode");
    const env = {
      HOME: join("C:", "Users", "Real"),
      ZCODE_HOME: root,
      ZCODE_STORAGE_DIR: root,
      ZCODE_DATA_BASE_DIR: join("D:", "Zeno", "data"),
    };
    const originalHome = env.HOME;

    expect(getDefaultSessionDbPath(env)).toBe(join(root, "cli", "db", "db.sqlite"));
    expect(getDefaultLogDir(env)).toBe(join(root, "cli", "log"));
    expect(getModelIOBaseDir(false, env)).toBe(join(root, "cli", "rollout"));
    expect(getModelIOBaseDir(true, env)).toBe(join(root, "cli", "debug"));
    expect(resolveDefaultMemoryDiagnosticDirectory(env)).toBe(
      join(root, "cli", "memory-diagnostics"),
    );
    expect(getDefaultWorkflowRoot(env)).toBe(join(root, "cli", "workflows"));
    expect(getDefaultWorkflowDefinitionsRoot(env)).toBe(
      join(root, "cli", "workflows", "definitions"),
    );
    expect(resolveDefaultOutputRootDir(env)).toBe(join(root, "cli", "exec"));
    expect(env.HOME).toBe(originalHome);
  });

  it("routes browser state path under the injected root while preserving platform home fallback", () => {
    const root = join("D:", "Zeno", "data", ".zcode");
    expect(
      resolveDefaultBrowserStatePath(
        {
          HOME: "/Users/dev",
          USERPROFILE: "C:\\Users\\dev",
          ZCODE_HOME: root,
        },
        "win32",
      ),
    ).toBe(join(root, "cli", "browser-state.json"));
    expect(
      resolveDefaultBrowserStatePath(
        { HOME: "/Users/dev", USERPROFILE: "C:\\Users\\dev" },
        "darwin",
      ),
    ).toBe(join("/Users/dev", ".zcode", "cli", "browser-state.json"));
    expect(resolveDefaultBrowserStatePath({}, "linux")).toBe(
      join(homedir(), ".zcode", "cli", "browser-state.json"),
    );
  });
});
