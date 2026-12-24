import { access, readFile, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import {
  TID_WORKSPACE_EXPERIMENTS_DELETE,
  TID_WORKSPACE_EXPERIMENTS_EDITOR,
  TID_WORKSPACE_EXPERIMENTS_ITEM,
  TID_WORKSPACE_EXPERIMENTS_NEW,
  TID_WORKSPACE_EXPERIMENTS_NEW_INPUT,
  TID_WORKSPACE_EXPERIMENTS_NEW_SAVE,
  TID_WORKSPACE_EXPERIMENTS_PANEL,
  TID_WORKSPACE_EXPERIMENTS_ROOT,
  TID_WORKSPACE_EXPERIMENTS_SAVE,
  TID_WORKSPACE_FILE_TREE_MODE_EXPERIMENTS,
  TID_WORKSPACE_FILE_TREE_MODE_FILES,
  TID_WORKSPACE_FILE_TREE_PANEL,
  testId,
} from "@zcode/shared/test-ids";
import {
  DEFAULT_WORKSPACE,
  clearAppData,
  clickTestIdByDom,
  setInputValueByTestIdDom,
  waitForDefaultWorkspaceReady,
  waitForTestIdByDom,
} from "#e2e/helpers/desktop-app";
import { openProjectFileTree } from "#e2e/helpers/project-sidebar";

// 05b T5：右侧栏 WorkspaceFileTree 顶部原生挂载「项目文件 / 实验区」切换；
// 实验目录位于工作区外的独立固定目录，支持任意扩展名浏览/创建/编辑保存/删除。
describe("右侧栏实验区（Experiments）E2E", () => {
  const createdRoots: string[] = [];

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
    for (const root of createdRoots) {
      await rm(root, { force: true, recursive: true }).catch(() => undefined);
    }
  });

  it("切换实验区后可新建、编辑保存与删除任意扩展名文件，目录位于工作区外", async function () {
    this.timeout(120_000);
    await waitForDefaultWorkspaceReady();
    await openProjectFileTree(DEFAULT_WORKSPACE, {
      timeoutMsg: "没有找到工作区文件树入口",
    });
    await waitForTestIdByDom(TID_WORKSPACE_FILE_TREE_PANEL, {
      timeoutMsg: "文件树面板没有打开",
    });

    await clickTestIdByDom(TID_WORKSPACE_FILE_TREE_MODE_EXPERIMENTS, {
      timeoutMsg: "文件树没有实验区切换入口",
    });
    await waitForTestIdByDom(TID_WORKSPACE_EXPERIMENTS_PANEL, {
      timeoutMsg: "实验区面板没有打开",
    });
    let rootPath = "";
    await browser.waitUntil(
      async () => {
        const text = (
          await $(`[data-testid="${TID_WORKSPACE_EXPERIMENTS_ROOT}"]`).getText()
        ).trim();
        if (!text || !text.includes(".zcode")) return false;
        rootPath = text;
        return true;
      },
      { timeout: 15_000, timeoutMsg: "实验区根目录没有解析出来" },
    );
    createdRoots.push(rootPath);
    // 独立固定实验目录位于工作区之外（绝不进入 Git 工作区，也不改 .gitignore）。
    expect(relative(resolve(DEFAULT_WORKSPACE), resolve(rootPath)).startsWith("..")).toBe(true);

    const fileName = `prototype-${Date.now()}.html`;
    await clickTestIdByDom(TID_WORKSPACE_EXPERIMENTS_NEW, {
      timeoutMsg: "实验区没有新建文件按钮",
    });
    await setInputValueByTestIdDom(TID_WORKSPACE_EXPERIMENTS_NEW_INPUT, fileName);
    await clickTestIdByDom(TID_WORKSPACE_EXPERIMENTS_NEW_SAVE);
    const entryTestId = testId(TID_WORKSPACE_EXPERIMENTS_ITEM, fileName);
    await waitForTestIdByDom(entryTestId, { timeoutMsg: "新建的实验文件没有出现在列表" });
    await waitForTestIdByDom(TID_WORKSPACE_EXPERIMENTS_EDITOR, {
      timeoutMsg: "新建实验文件后没有打开编辑器",
    });

    const content = `<html><body>experiment ${Date.now()}</body></html>\n`;
    await setInputValueByTestIdDom(TID_WORKSPACE_EXPERIMENTS_EDITOR, content);
    await clickTestIdByDom(TID_WORKSPACE_EXPERIMENTS_SAVE, {
      timeoutMsg: "实验文件保存按钮不可点击",
    });
    const persistedPath = resolve(rootPath, fileName);
    await browser.waitUntil(
      async () => (await readFile(persistedPath, "utf8").catch(() => "")) === content,
      { timeout: 15_000, timeoutMsg: "实验文件内容没有按编辑内容落盘" },
    );
    // 实验文件位于工作区外，工作区内不会出现同名文件。
    await expect(access(resolve(DEFAULT_WORKSPACE, fileName))).rejects.toThrow();

    await clickTestIdByDom(testId(TID_WORKSPACE_EXPERIMENTS_DELETE, fileName), {
      timeoutMsg: "实验文件没有删除按钮",
    });
    await browser.waitUntil(
      async () => {
        try {
          await access(persistedPath);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 15_000, timeoutMsg: "实验文件删除后仍存在于磁盘" },
    );
    await browser.waitUntil(async () => !(await $(`[data-testid="${entryTestId}"]`).isExisting()), {
      timeout: 15_000,
      timeoutMsg: "删除后实验区列表仍显示该文件",
    });

    // 切回项目文件区域仍能正常展示文件树。
    await clickTestIdByDom(TID_WORKSPACE_FILE_TREE_MODE_FILES, {
      timeoutMsg: "无法切回项目文件视图",
    });
    await waitForTestIdByDom(TID_WORKSPACE_FILE_TREE_PANEL, { timeoutMsg: "项目文件视图未恢复" });
  });
});
