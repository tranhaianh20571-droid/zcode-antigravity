import assert from "node:assert/strict";
import { GEN_UI_INSPECT_DEFAULT_WIDTH } from "@zcode/shared/gen-ui";
import { nativeImage } from "electron";
import {
  createGenUiInspector,
  type GenUiIframeHost,
} from "../../src/main/pluginSandbox/index.js";

export async function checkInspector(genUiHost: GenUiIframeHost) {
  // Tier 2: Offscreen GenUiInspector detects undefined CSS vars, transparent blocks, wrapped labels, zero-size SVG, runtime errors, and captures a real JPEG screenshot.
  const inspector = createGenUiInspector({ getIframeHost: () => genUiHost });
  try {
    const brokenInspect = await inspector.inspect({
      sessionId: "fixture",
      fileName: "broken-visual.html",
      theme: "dark",
      width: 720,
      includeScreenshot: true,
      html: `
        <style>#b-root { display:flex; flex-direction:column; gap:8px; } .b-bar { width:24px; height:80px; } .b-tight { display:inline-block; width:18px; }</style>
        <div id="b-root">
          <span class="b-tight">0 / 57</span>
          <div class="b-bar" style="background:var(--qs-qs-idle)"></div>
          <svg width="0" height="0"></svg>
        </div>
        <script>setTimeout(() => { throw new ReferenceError("inspectProbeError"); }, 15);</script>
      `,
    });
    assert.equal(brokenInspect.ok, true, brokenInspect.error);
    assert.equal(brokenInspect.theme, "dark");
    assert.ok(
      brokenInspect.undefinedCssVars.includes("--qs-qs-idle"),
      `Expected --qs-qs-idle in ${JSON.stringify(brokenInspect.undefinedCssVars)}`,
    );
    assert.ok(
      brokenInspect.invisibleVisualElements >= 1,
      `Expected invisibleVisualElements >= 1, got ${brokenInspect.invisibleVisualElements}`,
    );
    assert.equal(brokenInspect.zeroSizeMediaCount, 1);
    assert.ok(brokenInspect.runtimeErrors.some((e) => e.includes("inspectProbeError")));
    assert.ok(brokenInspect.layoutIssues.some((m) => m.includes("0 / 57")));
    assert.equal(brokenInspect.screenshotMimeType, "image/jpeg");
    assert.ok(brokenInspect.screenshotBase64 && brokenInspect.screenshotBase64.length > 500);
    const decodedShot = nativeImage.createFromBuffer(
      Buffer.from(brokenInspect.screenshotBase64!, "base64"),
    );
    assert.equal(decodedShot.isEmpty(), false);
    assert.ok(decodedShot.getSize().width >= 320 && decodedShot.getSize().height >= 120);

    const cleanInspect = await inspector.inspect({
      sessionId: "fixture",
      fileName: "clean-visual.html",
      theme: "dark",
      includeScreenshot: false,
      html: `<div id="c-root"><div class="card"><div style="width:120px;height:40px;background:var(--viz-series-1)"></div></div></div>`,
    });
    assert.equal(cleanInspect.ok, true, cleanInspect.error);
    assert.deepEqual(cleanInspect.runtimeErrors, []);
    assert.deepEqual(cleanInspect.undefinedCssVars, []);
    assert.equal(cleanInspect.invisibleVisualElements, 0);
    assert.equal(cleanInspect.zeroSizeMediaCount, 0);
    assert.deepEqual(cleanInspect.layoutIssues, []);
    assert.equal(cleanInspect.screenshotBase64, undefined);
    assert.equal(cleanInspect.interactionProbe?.testedControls, 0);
    assert.deepEqual(cleanInspect.interactionProbe?.errors, []);

    // 默认视口宽度对齐桌面主栏（960px），避免默认落入 760px 窄屏断点而看不到宽屏双栏布局。
    assert.equal(GEN_UI_INSPECT_DEFAULT_WIDTH, 960);
    assert.ok(
      cleanInspect.viewportWidth >= 960,
      `Expected default viewport width >= 960, got ${cleanInspect.viewportWidth}`,
    );

    // 多列 Grid 高度严重失衡（左列 260px、右列 560px、align-items:start）必须产生明确告警；
    // 等高的两列 Grid 与普通干净页面保持 0 误报。
    const gridImbalanceInspect = await inspector.inspect({
      sessionId: "fixture",
      fileName: "grid-imbalance-visual.html",
      theme: "dark",
      includeScreenshot: false,
      html: `
        <div id="g-root" style="display:grid;grid-template-columns:260px 560px;gap:16px;align-items:start;width:840px">
          <div id="g-left" style="height:260px;background:var(--viz-series-1)"></div>
          <div id="g-right" style="height:560px;background:var(--viz-series-2)"></div>
        </div>`,
    });
    assert.equal(gridImbalanceInspect.ok, true, gridImbalanceInspect.error);
    assert.ok(gridImbalanceInspect.viewportWidth >= 960);
    assert.ok(
      gridImbalanceInspect.layoutIssues.some((m) =>
        m.includes("Multi-column grid row has severe height imbalance"),
      ),
      `Expected grid height imbalance issue, got ${JSON.stringify(gridImbalanceInspect.layoutIssues)}`,
    );
    assert.ok(
      gridImbalanceInspect.layoutIssues.some(
        (m) => m.includes("260px vs 560px") && m.includes("~300px"),
      ),
      `Expected 260px vs 560px / ~300px in ${JSON.stringify(gridImbalanceInspect.layoutIssues)}`,
    );

    const balancedGridInspect = await inspector.inspect({
      sessionId: "fixture",
      fileName: "balanced-grid-visual.html",
      theme: "dark",
      includeScreenshot: false,
      html: `
        <div id="bg-root" style="display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start">
          <div id="bg-left" style="height:360px;background:var(--viz-series-1)"></div>
          <div id="bg-right" style="height:360px;background:var(--viz-series-2)"></div>
        </div>`,
    });
    assert.equal(balancedGridInspect.ok, true, balancedGridInspect.error);
    assert.deepEqual(balancedGridInspect.layoutIssues, []);

    // Tier 1 交互冒烟探针：首屏无报错但点击按钮才抛 ReferenceError 的视图必须被捕获，
    // 且首屏截图仍是点击前干净画面（点击后会把背景与新增块涂成纯红）。
    const clickErrorInspect = await inspector.inspect({
      sessionId: "fixture",
      fileName: "click-error-visual.html",
      theme: "dark",
      includeScreenshot: true,
      html: `
        <style>#click-root { min-height: 240px; padding: 24px; background: var(--background, #181818); } #click-paint { width: 200px; height: 80px; background: var(--viz-series-1); }</style>
        <div id="click-root">
          <div id="click-paint"></div>
          <button id="boom-btn" type="button">Break</button>
        </div>
        <script>
          document.getElementById('boom-btn').addEventListener('click', function () {
            var root = document.getElementById('click-root');
            root.style.background = '#ff0000';
            var block = document.createElement('div');
            block.id = 'click-red-block';
            block.style.cssText = 'width:240px;height:120px;background:#ff0000;';
            root.appendChild(block);
            throw new ReferenceError('clickOnlyBoom');
          });
        </script>`,
    });
    assert.equal(clickErrorInspect.ok, true, clickErrorInspect.error);
    assert.deepEqual(clickErrorInspect.runtimeErrors, []);
    assert.equal(clickErrorInspect.interactionProbe?.testedControls, 1);
    assert.ok(
      clickErrorInspect.interactionProbe?.errors.some((e) => e.includes("clickOnlyBoom")),
      `Expected clickOnlyBoom in ${JSON.stringify(clickErrorInspect.interactionProbe)}`,
    );
    assert.equal(clickErrorInspect.screenshotMimeType, "image/jpeg");
    assert.ok(clickErrorInspect.screenshotBase64 && clickErrorInspect.screenshotBase64.length > 500);
    const clickShot = nativeImage.createFromBuffer(
      Buffer.from(clickErrorInspect.screenshotBase64!, "base64"),
    );
    assert.equal(clickShot.isEmpty(), false);
    const clickBitmap = clickShot.toBitmap();
    let redPixels = 0;
    for (let i = 0; i + 3 < clickBitmap.length; i += 4) {
      const b0 = clickBitmap[i]!;
      const b1 = clickBitmap[i + 1]!;
      const b2 = clickBitmap[i + 2]!;
      if ((b0 > 180 && b1 < 70 && b2 < 70) || (b2 > 180 && b1 < 70 && b0 < 70)) {
        redPixels += 1;
      }
    }
    assert.ok(
      redPixels < 50,
      `First-screen screenshot must be captured before the probe click (found ${redPixels} red pixels)`,
    );

    // 正常交互视图：探针实际点击/切换控件并全部通过。
    const interactiveInspect = await inspector.inspect({
      sessionId: "fixture",
      fileName: "interactive-visual.html",
      theme: "dark",
      includeScreenshot: false,
      html: `
        <div id="i-root" class="card">
          <button id="i-btn" type="button">Count: <span id="i-count">0</span></button>
          <select id="i-select"><option value="a">A</option><option value="b">B</option></select>
          <input id="i-range" type="range" min="0" max="10" step="1" value="2">
          <input id="i-check" type="checkbox">
          <div id="i-status">ready</div>
        </div>
        <script>
          (function(){
            var count = 0;
            var status = document.getElementById('i-status');
            document.getElementById('i-btn').addEventListener('click', function(){ count += 1; document.getElementById('i-count').textContent = String(count); status.textContent = 'clicked ' + count; });
            document.getElementById('i-select').addEventListener('change', function(e){ status.textContent = 'select ' + e.target.value; });
            document.getElementById('i-range').addEventListener('input', function(e){ status.textContent = 'range ' + e.target.value; });
            document.getElementById('i-check').addEventListener('change', function(e){ status.textContent = 'check ' + e.target.checked; });
          })();
        </script>`,
    });
    assert.equal(interactiveInspect.ok, true, interactiveInspect.error);
    assert.ok(
      (interactiveInspect.interactionProbe?.testedControls ?? 0) > 0,
      `Expected testedControls > 0, got ${JSON.stringify(interactiveInspect.interactionProbe)}`,
    );
    assert.deepEqual(interactiveInspect.interactionProbe?.errors, []);
    assert.deepEqual(interactiveInspect.layoutIssues, []);
  } finally {
    inspector.dispose();
  }
}
