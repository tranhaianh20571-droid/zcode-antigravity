import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyEarlyDataBaseDirBootstrap,
  getResolvedDesktopDataPaths,
  isPortableDataDirWritable,
  resolveDesktopDataPaths,
  resolveResolvedDataBaseDir,
} from "../src/main/desktopDataBaseDirBootstrap.js";
import {
  getDataBaseDir,
  getAgentUserInstructionsFilePath,
  setDataBaseDir,
  validateDataBaseDirTarget,
} from "../../services/src/paths.js";

const tempRoots: string[] = [];

async function createTempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  setDataBaseDir(null);
  await Promise.all(
    tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("desktop portable data root resolution", () => {
  it("packaged app uses writable <installDir>\\data for both business data and Electron storage", async () => {
    const root = await createTempRoot("zeno-portable-root-");
    const installDir = join(root, "Apps", "Zeno");
    const realHomeDir = join(root, "home");
    const appDataDir = join(root, "AppData", "Roaming");
    const resolution = resolveDesktopDataPaths({
      env: {},
      platform: "win32",
      isPackaged: true,
      execPath: join(installDir, "Zeno.exe"),
      realHomeDir,
      appDataDir,
    });

    expect(resolution.source).toBe("portable");
    expect(resolution.dataBaseDir).toBe(join(installDir, "data"));
    expect(resolution.zcodeHomeDir).toBe(join(installDir, "data", ".zcode"));
    expect(resolution.userData).toBe(join(installDir, "data", "electron"));
    expect(resolution.sessionData).toBe(
      join(installDir, "data", "electron", "session"),
    );
    expect(resolution.dataBaseDir).not.toContain(join(realHomeDir, ".zcode"));
  });

  it("falls back to ~/.zeno and %APPDATA%\\Zeno when <installDir>\\data is read-only", async () => {
    const root = await createTempRoot("zeno-portable-fallback-");
    const installDir = join(root, "Program Files", "Zeno");
    const realHomeDir = join(root, "home");
    const appDataDir = join(root, "AppData", "Roaming");
    const resolution = resolveDesktopDataPaths({
      env: {},
      platform: "win32",
      isPackaged: true,
      execPath: join(installDir, "Zeno.exe"),
      realHomeDir,
      appDataDir,
      canWritePortableDataDir: () => false,
    });

    expect(resolution.source).toBe("readonly-fallback");
    expect(resolution.dataBaseDir).toBe(join(realHomeDir, ".zeno"));
    expect(resolution.zcodeHomeDir).toBe(join(realHomeDir, ".zeno", ".zcode"));
    expect(resolution.userData).toBe(join(appDataDir, "Zeno"));
    expect(resolution.sessionData).toBe(join(appDataDir, "Zeno", "session"));
    expect(resolution.dataBaseDir).not.toBe(join(realHomeDir, ".zcode"));
    expect(resolution.userData).not.toContain("ZCode");
  });

  it("macOS packaged app inside .app/Contents/MacOS falls back to user directories", async () => {
    const root = await createTempRoot("zeno-portable-macos-");
    const realHomeDir = join(root, "home");
    const appDataDir = join(realHomeDir, "Library", "Application Support");
    const resolution = resolveDesktopDataPaths({
      env: {},
      platform: "darwin",
      isPackaged: true,
      execPath: join(root, "Applications", "Zeno.app", "Contents", "MacOS", "Zeno"),
      realHomeDir,
      appDataDir,
    });

    expect(resolution.source).toBe("readonly-fallback");
    expect(resolution.dataBaseDir).toBe(join(realHomeDir, ".zeno"));
    expect(resolution.userData).toBe(join(appDataDir, "Zeno"));
  });

  it("development runtime defaults to ~/.zeno-dev and %APPDATA%\\Zeno Dev", async () => {
    const root = await createTempRoot("zeno-dev-root-");
    const realHomeDir = join(root, "home");
    const appDataDir = join(root, "AppData", "Roaming");
    const resolution = resolveDesktopDataPaths({
      env: {},
      platform: "win32",
      isPackaged: false,
      execPath: join(root, "electron", "electron.exe"),
      realHomeDir,
      appDataDir,
    });

    expect(resolution.source).toBe("development");
    expect(resolution.dataBaseDir).toBe(join(realHomeDir, ".zeno-dev"));
    expect(resolution.zcodeHomeDir).toBe(join(realHomeDir, ".zeno-dev", ".zcode"));
    expect(resolution.userData).toBe(join(appDataDir, "Zeno Dev"));
    expect(resolution.sessionData).toBe(join(appDataDir, "Zeno Dev", "session"));
    expect(resolution.dataBaseDir).not.toContain(join(realHomeDir, ".zcode"));
  });

  it("preserves explicit E2E and user overrides", () => {
    const customBase = resolve("custom", "data-base");
    const customHome = resolve("custom", "desktop-home");
    const customUserData = resolve("custom", "user-data");
    const resolution = resolveDesktopDataPaths({
      env: {
        ZCODE_DATA_BASE_DIR: customBase,
        ZCODE_DESKTOP_HOME_DIR: customHome,
        ZCODE_DESKTOP_USER_DATA_DIR: customUserData,
      },
      platform: "win32",
      isPackaged: true,
      execPath: resolve("D:", "Zeno", "Zeno.exe"),
      realHomeDir: resolve("custom", "home"),
      appDataDir: resolve("custom", "appdata"),
      canWritePortableDataDir: () => true,
    });

    expect(resolution.source).toBe("env-override");
    expect(resolution.dataBaseDir).toBe(customBase);
    expect(resolution.userData).toBe(customUserData);
    expect(resolution.sessionData).toBe(join(customUserData, "session"));

    const electronDefault = resolveDesktopDataPaths({
      env: {
        ZCODE_DATA_BASE_DIR: customBase,
        ZCODE_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA: "1",
      },
      platform: "win32",
      isPackaged: true,
      execPath: resolve("D:", "Zeno", "Zeno.exe"),
      realHomeDir: resolve("custom", "home"),
      appDataDir: resolve("custom", "appdata"),
    });
    expect(electronDefault.dataBaseDir).toBe(customBase);
    expect(electronDefault.userData).toBeNull();
    expect(electronDefault.sessionData).toBeNull();
  });

  it("writable probe leaves no probe file behind and rejects file-blocked paths", async () => {
    const root = await createTempRoot("zeno-portable-probe-");
    const writable = join(root, "data");
    expect(isPortableDataDirWritable(writable)).toBe(true);
    expect(await readdir(writable)).toEqual([]);

    const blocker = join(root, "not-a-directory");
    await writeFile(blocker, "file", "utf8");
    expect(isPortableDataDirWritable(join(blocker, "data"))).toBe(false);
  });
});

describe("early desktop data root bootstrap", () => {
  it("injects resolved root env without mutating OS HOME/USERPROFILE", async () => {
    const root = await createTempRoot("zeno-bootstrap-env-");
    const realHomeDir = join(root, "Users", "Real Home");
    const env: NodeJS.ProcessEnv = {
      HOME: realHomeDir,
      USERPROFILE: realHomeDir,
    };
    const resolvedBase = applyEarlyDataBaseDirBootstrap({
      env,
      platform: "win32",
      isPackaged: true,
      execPath: join(root, "Program Files", "Zeno", "Zeno.exe"),
      realHomeDir,
      appDataDir: join(root, "AppData", "Roaming"),
      canWritePortableDataDir: () => false,
    });

    const expectedBase = join(realHomeDir, ".zeno");
    expect(resolvedBase).toBe(expectedBase);
    expect(getDataBaseDir()).toBe(expectedBase);
    expect(resolveResolvedDataBaseDir(env)).toBe(expectedBase);
    expect(env.ZCODE_DATA_BASE_DIR).toBe(expectedBase);
    expect(env.ZCODE_DESKTOP_HOME_DIR).toBe(expectedBase);
    expect(env.ZCODE_HOME).toBe(join(expectedBase, ".zcode"));
    expect(env.ZCODE_STORAGE_DIR).toBe(join(expectedBase, ".zcode"));
    expect(env.HOME).toBe(realHomeDir);
    expect(env.USERPROFILE).toBe(realHomeDir);
    expect(getResolvedDesktopDataPaths()?.zcodeHomeDir).toBe(join(expectedBase, ".zcode"));
  });

  it("keeps explicit base/home overrides and reads persisted pointer only from the new data root", async () => {
    const root = await createTempRoot("zeno-bootstrap-override-");
    const realHomeDir = join(root, "Users", "Real");
    const customBase = join(root, "custom-base");
    const customHome = join(root, "custom-home");
    const env: NodeJS.ProcessEnv = {
      ZCODE_DATA_BASE_DIR: customBase,
      ZCODE_DESKTOP_HOME_DIR: customHome,
      ZCODE_DESKTOP_USER_DATA_DIR: join(root, "custom-user-data"),
      HOME: realHomeDir,
    };
    applyEarlyDataBaseDirBootstrap({
      env,
      platform: "win32",
      isPackaged: true,
      execPath: join(root, "Zeno", "Zeno.exe"),
      realHomeDir,
      appDataDir: join(root, "AppData", "Roaming"),
      canWritePortableDataDir: () => true,
    });
    expect(env.ZCODE_DATA_BASE_DIR).toBe(customBase);
    expect(env.ZCODE_DESKTOP_HOME_DIR).toBe(customHome);
    expect(env.ZCODE_HOME).toBe(join(customBase, ".zcode"));
    expect(env.HOME).toBe(realHomeDir);

    const freshEnv: NodeJS.ProcessEnv = { HOME: realHomeDir };
    const oldLegacySettings = join(realHomeDir, ".zcode", "v2", "setting.json");
    await mkdir(join(realHomeDir, ".zcode", "v2"), { recursive: true });
    await writeFile(oldLegacySettings, JSON.stringify({ dataBaseDir: join(root, "legacy") }));
    const defaultBase = join(realHomeDir, ".zeno-dev");
    const newSettings = join(defaultBase, ".zcode", "v2", "setting.json");
    await mkdir(join(defaultBase, ".zcode", "v2"), { recursive: true });
    await writeFile(newSettings, JSON.stringify({ dataBaseDir: join(root, "selected") }));

    const resolved = applyEarlyDataBaseDirBootstrap({
      env: freshEnv,
      platform: "win32",
      isPackaged: false,
      execPath: join(root, "electron", "electron.exe"),
      realHomeDir,
      appDataDir: join(root, "AppData", "Roaming"),
    });
    expect(resolved).toBe(join(root, "selected"));
    expect(freshEnv.ZCODE_DATA_BASE_DIR).toBe(join(root, "selected"));
    expect(getAgentUserInstructionsFilePath(freshEnv)).toBe(join(root, "selected", ".zcode", "AGENTS.md"));
    expect(freshEnv.ZCODE_DESKTOP_HOME_DIR).toBe(defaultBase);
    expect(freshEnv.HOME).toBe(realHomeDir);
    // 旧闭源 ~/.zcode 的 setting.json 绝不能被采纳。
    expect(await readFile(oldLegacySettings, "utf8")).toContain("legacy");
  });

  it("allows Zeno's own <installDir>\\data directory in services validation", () => {
    const env = { ProgramFiles: "C:\\Program Files" };
    expect(
      validateDataBaseDirTarget("C:\\Program Files\\Zeno\\data", {
        platform: "win32",
        env,
      }),
    ).toEqual({ ok: true });
    expect(
      validateDataBaseDirTarget("C:\\Program Files\\Zeno\\other", {
        platform: "win32",
        env,
      }).ok,
    ).toBe(false);
  });
});
