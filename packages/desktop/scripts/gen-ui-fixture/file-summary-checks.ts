import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserWindow } from "electron";

const GIT_CAPSULE_TRIGGER = `document.querySelector('#file-summary-capsule [data-status-capsule="git"]')`;
const GIT_CAPSULE_CONTENT = `document.querySelector('[data-status-capsule-content="git"]')`;

export async function checkFileSummary(
  win: BrowserWindow,
  root: string,
  waitHost: (predicate: string) => Promise<unknown>,
) {
  const readText = (selector: string) =>
    win.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
  const clickCapsule = async () => {
    await win.webContents.executeJavaScript(`${GIT_CAPSULE_TRIGGER}.click()`);
  };
  const waitCapsuleClosed = () =>
    waitHost(`!${GIT_CAPSULE_CONTENT}`);

  for (const width of [1100, 390]) {
    win.setSize(width, 820);
    for (const theme of ["light", "dark"]) {
      await win.webContents.executeJavaScript(
        `document.documentElement.className=${JSON.stringify(theme === "dark" ? "dark theme-zai-dark" : "theme-zai-light")}; document.body.className='bg-background text-foreground'`,
      );

      // 1) 普通 HTML 文件：轮尾摘要与底部胶囊都正常出现（避免空组件假阳性）。
      await win.webContents.executeJavaScript("window.showFileSummary('ordinary')");
      await waitHost(
        `document.querySelector('#file-preview-cards')?.textContent.includes('demo.html')`,
      );
      await waitHost(
        `document.querySelector('#file-summary-panel')?.textContent.includes('1 file changed')`,
      );
      await waitHost(
        `${GIT_CAPSULE_TRIGGER}?.textContent.includes('1 file changed')`,
      );

      // 2) 混合修改：轮尾摘要与底部胶囊都只统计普通项目文件（+7/-2），不出现源文件 +70 或 calendar.html。
      await win.webContents.executeJavaScript("window.showFileSummary('mixed')");
      await waitHost(
        `document.querySelector('#file-summary-panel')?.textContent.includes('1 file changed')`,
      );
      await waitHost(
        `document.querySelector('#file-preview-cards')?.textContent.includes('demo.html')`,
      );
      const text = await readText("#file-summary-fixture");
      assert.ok(text.includes("+7") && text.includes("-2"));
      assert.ok(!text.includes("+77") && !text.includes("calendar.html"));
      await waitHost(`${GIT_CAPSULE_TRIGGER}?.textContent.includes('1 file changed')`);
      const capsuleCollapsed = await win.webContents.executeJavaScript(
        `${GIT_CAPSULE_TRIGGER}.textContent`,
      );
      assert.ok(capsuleCollapsed.includes("+7") && capsuleCollapsed.includes("−2"));
      assert.ok(!capsuleCollapsed.includes("+77") && !capsuleCollapsed.includes("+70"));

      await win.webContents.executeJavaScript(
        "window.summaryTrigger=document.querySelector('#file-summary-panel button'); window.summaryTrigger.focus(); window.summaryTrigger.click()",
      );
      await waitHost(
        `document.querySelector('#file-summary-panel')?.textContent.includes('demo.html')`,
      );
      assert.equal(
        await win.webContents.executeJavaScript(
          "window.summaryTrigger.isConnected && document.activeElement === window.summaryTrigger",
        ),
        true,
      );
      assert.equal(
        await win.webContents.executeJavaScript(
          "document.querySelectorAll('#file-preview-cards [data-zcode-stream-animate]').length",
        ),
        1,
      );

      // 底部胶囊展开态同样传入 assistantText，列表只显示普通文件。
      await clickCapsule();
      await waitHost(`${GIT_CAPSULE_CONTENT}?.textContent.includes('demo.html')`);
      const capsuleExpanded = await win.webContents.executeJavaScript(
        `${GIT_CAPSULE_CONTENT}.textContent`,
      );
      assert.ok(capsuleExpanded.includes("demo.html"));
      assert.ok(!capsuleExpanded.includes("calendar.html"));
      await clickCapsule();
      await waitCapsuleClosed();

      await win.webContents.executeJavaScript(
        "document.querySelector('#file-summary-fixture').scrollIntoView({block:'center'})",
      );
      await win.webContents.executeJavaScript(`Promise.all(
        document.querySelector('#file-summary-fixture').getAnimations({subtree:true})
          .map(animation => animation.finished.catch(() => {})))`);
      await writeFile(
        join(root, `file-summary-${width}-${theme}.png`),
        (await win.webContents.capturePage()).toPNG(),
      );

      // 3) 纯 visualize 轮：轮尾摘要、预览卡与底部胶囊全部隐藏。
      await win.webContents.executeJavaScript("window.showFileSummary('only')");
      await waitHost(`document.querySelector('#file-summary-fixture')?.textContent === ''`);
      assert.equal(
        await win.webContents.executeJavaScript(`${GIT_CAPSULE_TRIGGER} === null`),
        true,
      );

      // 4) 历史会话（/C:/... 前导斜杠 + Windows 大小写归一）：
      //    纯 visualize 仍全部隐藏；混合修改只显示普通项目文件。
      await win.webContents.executeJavaScript("window.showFileSummary('historical-only')");
      await waitHost(`document.querySelector('#file-summary-fixture')?.textContent === ''`);
      assert.equal(
        await win.webContents.executeJavaScript(`${GIT_CAPSULE_TRIGGER} === null`),
        true,
      );
      await win.webContents.executeJavaScript("window.showFileSummary('historical-mixed')");
      await waitHost(
        `document.querySelector('#file-summary-panel')?.textContent.includes('1 file changed')`,
      );
      await waitHost(`${GIT_CAPSULE_TRIGGER}?.textContent.includes('1 file changed')`);
      await win.webContents.executeJavaScript(
        "window.summaryTrigger=document.querySelector('#file-summary-panel button'); window.summaryTrigger.click()",
      );
      await waitHost(
        `document.querySelector('#file-summary-panel')?.textContent.includes('demo.html')`,
      );
      const historicalText = await readText("#file-summary-fixture");
      assert.ok(historicalText.includes("demo.html"));
      assert.ok(historicalText.includes("+7") && historicalText.includes("-2"));
      assert.ok(!historicalText.includes("+77") && !historicalText.includes("calendar.html"));
      await clickCapsule();
      await waitHost(`${GIT_CAPSULE_CONTENT}?.textContent.includes('demo.html')`);
      const historicalCapsule = await win.webContents.executeJavaScript(
        `${GIT_CAPSULE_CONTENT}.textContent`,
      );
      assert.ok(
        !historicalCapsule.includes("calendar.html") &&
          !historicalCapsule.includes("+70"),
      );
      await clickCapsule();
      await waitCapsuleClosed();
    }
  }

  // 手机 compact 模式：过滤语义一致，普通文件仍可展开查看。
  await win.webContents.executeJavaScript("window.showFileSummary('mixed', true)");
  await waitHost(
    `document.querySelector('#file-summary-panel')?.textContent.includes('1 file changed')`,
  );
  await waitHost(`${GIT_CAPSULE_TRIGGER}?.textContent.includes('1 file changed')`);
  assert.equal(
    await win.webContents.executeJavaScript(
      "document.querySelector('#file-preview-cards').textContent",
    ),
    "",
  );
  await win.webContents.executeJavaScript(
    "window.showFileSummary(null); document.documentElement.className=''; document.body.className=''; document.querySelector('#gen-ui-scroll').scrollTop=0",
  );
  win.setSize(1100, 820);
}
