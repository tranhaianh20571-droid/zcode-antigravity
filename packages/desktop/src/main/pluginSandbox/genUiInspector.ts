import { app, BrowserWindow, nativeTheme } from "electron";
import {
  GEN_UI_INSPECT_DEFAULT_WIDTH,
  GEN_UI_INSPECT_MAX_WIDTH,
  GEN_UI_INSPECT_MIN_WIDTH,
  type GenUiInspectParams,
  type GenUiInspectResult,
} from "@zcode/shared/gen-ui";
import { getGenUiIframeHost, type GenUiIframeHost } from "./genUiIframeHost.js";

const INSPECTOR_IDLE_DISPOSE_MS = 90_000;
const INSPECTOR_LOAD_TIMEOUT_MS = 10_000;
const INSPECTOR_SETTLE_MS = 320;
const INSPECTOR_MAX_SCREENSHOT_HEIGHT = 1400;
const INSPECTOR_MAX_SCREENSHOT_WIDTH = 960;
const INSPECTOR_MAX_JPEG_BYTES = 450_000;

export interface GenUiInspector {
  inspect(input: GenUiInspectParams): Promise<GenUiInspectResult>;
  dispose(): void;
}

/**
 * 构造供离屏沙箱预检的完整文档：
 * - 与正式 Gen UI 卡片走同一份 buildDocument（visualize.css / visualize.html / calendar.js / 离线 vendor）；
 * - 注入无副作用只读 window.zcode 桩、主题变量（含修复后的 --viz-series-1 蓝色默认强调色）和同步错误捕获；
 * - 仍在 zcode-gen-ui:// + default-src 'none' + connect-src 'none' + sandbox: true 下运行。
 */
function buildInspectorShellHtml(fragmentHtml: string, theme: "light" | "dark"): string {
  const bg = theme === "dark" ? "#181818" : "#ffffff";
  const fg = theme === "dark" ? "#ffffff" : "#1a1c1f";
  const subtle = theme === "dark" ? "rgba(255,255,255,0.58)" : "rgba(26,28,31,0.55)";
  const border = theme === "dark" ? "rgba(255,255,255,0.10)" : "rgba(26,28,31,0.10)";
  const card = theme === "dark" ? "#242424" : "#ffffff";
  const bootstrap = `
(function(){
  document.documentElement.dataset.theme=${JSON.stringify(theme)};
  document.documentElement.style.colorScheme=${JSON.stringify(theme)};
  var s=document.documentElement.style;
  s.setProperty('--color-background-primary',${JSON.stringify(bg)});
  s.setProperty('--color-text-primary',${JSON.stringify(fg)});
  s.setProperty('--color-text-secondary',${JSON.stringify(subtle)});
  s.setProperty('--color-border-primary',${JSON.stringify(border)});
  s.setProperty('--color-border-secondary',${JSON.stringify(border)});
  s.setProperty('--gen-ui-card',${JSON.stringify(card)});
  s.setProperty('--gen-ui-primary',${JSON.stringify(fg)});
  s.setProperty('--gen-ui-primary-foreground',${JSON.stringify(bg)});
  var errs=[];
  window.__zcodeInspectErrors=errs;
  function pushErr(msg){
    if(!msg||msg==='Script error.')return;
    var clean=String(msg).replace(/\\s+/g,' ').trim().slice(0,300);
    if(clean&&errs.length<10&&errs.indexOf(clean)<0)errs.push(clean);
  }
  window.addEventListener('error',function(e){
    var m=e.error instanceof Error?(e.error.name+': '+e.error.message):e.message;
    var loc=e.lineno?(' (line '+e.lineno+')'):'';
    pushErr((m||'Runtime error')+loc);
  });
  window.addEventListener('unhandledrejection',function(e){
    var r=e.reason;
    pushErr(r instanceof Error?(r.name+': '+r.message):String(r||'Unhandled promise rejection'));
  });
  Object.defineProperty(window,'zcode',{
    value:Object.freeze({
      get widgetState(){return null;},
      setWidgetState:function(){return Promise.resolve();},
      sendFollowUpMessage:function(){return Promise.resolve();},
      openExternal:function(){return Promise.resolve();},
    }),
    writable:false,
    configurable:false
  });
})();`.trim();
  return (
    `<!doctype html><html data-theme="${theme}" style="color-scheme:${theme};background:${bg}">` +
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<!--__ZCODE_GEN_UI_STYLES__-->` +
    `<script>${bootstrap.replaceAll("</script", "<\\/script")}</script>` +
    `</head><body>${fragmentHtml}<!--__ZCODE_GEN_UI_INNER_KIT__--></body></html>`
  );
}

/** 注入离屏 Chromium 内执行的真实 DOM / CSSOM 体检脚本（纯只读观测）。 */
const DOM_AUDIT_SCRIPT = `(() => {
  const vw = window.innerWidth;
  const body = document.body;
  const roots = [...body.children].filter(
    (c) => c.tagName !== 'SCRIPT' && c.tagName !== 'STYLE' && c.getAttribute('role') !== 'tooltip'
  );
  const bodyStyle = getComputedStyle(body);
  const padTop = parseFloat(bodyStyle.paddingTop) || 0;
  const padBottom = parseFloat(bodyStyle.paddingBottom) || 0;
  const contentTop = body.getBoundingClientRect().top + padTop;
  let extent = 0;
  if (roots.length === 1) {
    const r = roots[0].getBoundingClientRect();
    extent = Math.max(roots[0].scrollHeight, r.height) + Math.max(0, r.top - contentTop);
  } else {
    for (const c of roots) extent = Math.max(extent, c.getBoundingClientRect().bottom - contentTop);
  }
  const contentHeight = Math.max(0, Math.ceil(extent + padTop + padBottom));
  const contentWidth = Math.max(0, Math.ceil(document.documentElement.scrollWidth));
  const horizontalOverflowPx = Math.max(0, contentWidth - vw);

  const layoutIssues = [];
  const undefinedCssVars = new Set();
  const varRe = /var\\(\\s*(--[a-zA-Z0-9_-]+)\\s*\\)/g;

  // 1) 检查所有内联 style="..." 与 <style> 中未回退的 var(--name) 在真实 CSSOM 下是否为空值。
  const checkVarsOn = (el, text) => {
    varRe.lastIndex = 0;
    let m;
    const cs = getComputedStyle(el);
    while ((m = varRe.exec(text)) !== null) {
      const name = m[1];
      if (!cs.getPropertyValue(name).trim()) undefinedCssVars.add(name);
    }
  };
  for (const sheet of body.querySelectorAll('style')) {
    if (sheet.id === 'zcode-gen-ui-document-scrollbar') continue;
    if (roots[0]) checkVarsOn(roots[0], sheet.textContent || '');
  }

  let invisibleVisualElements = 0;
  let zeroSizeMediaCount = 0;
  let clippedTopCount = 0;
  let clippedRightCount = 0;
  const wrappedShortLabels = [];
  const gridImbalanceIssues = [];
  const MAX_GRID_IMBALANCE_ISSUES = 2;

  const visualClassHint = /(?:^|[-_])(bar|swatch|fill|pill|dot|chip|segment|slice|box|block|node|marker|indicator|progress)(?:$|[-_])/i;
  const all = [...body.querySelectorAll('*')];
  for (const el of all) {
    const tag = el.tagName.toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'OPTION') continue;
    const inlineStyle = el.getAttribute('style') || '';
    if (inlineStyle.includes('var(--')) checkVarsOn(el, inlineStyle);

    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    const rect = el.getBoundingClientRect();

    if (tag === 'SVG' || tag === 'CANVAS') {
      if (rect.width <= 0 || rect.height <= 0) zeroSizeMediaCount++;
      continue;
    }
    if (rect.width <= 0 || rect.height <= 0) continue;

    // 多列 Grid 高度严重失衡 / 大面积空洞检测：仅针对宽容器内同一行的可见列，
    // 避免把正常小卡片、图标列或窄屏单列误报为布局缺陷。
    if (
      gridImbalanceIssues.length < MAX_GRID_IMBALANCE_ISSUES &&
      (cs.display === 'grid' || cs.display === 'inline-grid') &&
      rect.width >= 500
    ) {
      const rows = [];
      for (const child of el.children) {
        const childTag = child.tagName.toUpperCase();
        if (childTag === 'SCRIPT' || childTag === 'STYLE' || childTag === 'TEMPLATE') continue;
        const childCs = getComputedStyle(child);
        if (childCs.display === 'none' || childCs.visibility === 'hidden') continue;
        const cr = child.getBoundingClientRect();
        if (cr.width <= 0 || cr.height <= 0) continue;
        let row = null;
        for (const candidate of rows) {
          if (Math.abs(cr.top - candidate.top) <= 12) {
            row = candidate;
            break;
          }
        }
        if (!row) {
          row = { top: cr.top, items: [] };
          rows.push(row);
        }
        row.items.push({ left: cr.left, height: cr.height });
      }
      for (const row of rows) {
        if (gridImbalanceIssues.length >= MAX_GRID_IMBALANCE_ISSUES) break;
        if (row.items.length < 2) continue;
        let hasMultipleColumns = false;
        for (let i = 0; i < row.items.length && !hasMultipleColumns; i += 1) {
          for (let j = i + 1; j < row.items.length; j += 1) {
            if (Math.abs(row.items[i].left - row.items[j].left) > 12) {
              hasMultipleColumns = true;
              break;
            }
          }
        }
        if (!hasMultipleColumns) continue;
        let maxH = 0;
        let minH = Infinity;
        for (const item of row.items) {
          if (item.height > maxH) maxH = item.height;
          if (item.height < minH) minH = item.height;
        }
        if (maxH >= 320 && maxH - minH > 180 && minH / maxH < 0.65) {
          gridImbalanceIssues.push(
            'Multi-column grid row has severe height imbalance (' +
              Math.round(minH) + 'px vs ' + Math.round(maxH) + 'px, leaving ~' +
              Math.round(maxH - minH) + 'px empty space); move secondary panels into the shorter column or stack vertically.'
          );
        }
      }
    }

    if (rect.top < -1 && rect.bottom > 0) clippedTopCount++;
    if (rect.right > vw + 3) clippedRightCount++;

    // 透明可视化块检测：显式设了背景或视觉类名的纯叶子块，却渲染成完全透明且无边框无内容（如 var(--qs-qs-idle)）。
    const hasInlineBg = /\\bbackground(?:-color)?\\s*:/i.test(inlineStyle);
    const cls = typeof el.className === 'string' ? el.className : '';
    const isLeafVisual =
      el.children.length === 0 &&
      (el.textContent || '').trim().length === 0 &&
      rect.width >= 6 &&
      rect.height >= 6 &&
      (hasInlineBg || visualClassHint.test(cls));
    if (isLeafVisual) {
      const bg = cs.backgroundColor;
      const bgImg = cs.backgroundImage;
      const borderW =
        (parseFloat(cs.borderTopWidth) || 0) +
        (parseFloat(cs.borderRightWidth) || 0) +
        (parseFloat(cs.borderBottomWidth) || 0) +
        (parseFloat(cs.borderLeftWidth) || 0);
      const transparentBg = (!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') && bgImg === 'none';
      if (transparentBg && borderW === 0) invisibleVisualElements++;
    }

    // 短标签/数字/按钮异常折行检测（如 "0 / 57" 被压成 2 行）。
    if (
      (tag === 'SPAN' || tag === 'BUTTON' || tag === 'LABEL' || tag === 'A') &&
      el.children.length === 0
    ) {
      const txt = (el.textContent || '').trim();
      if (txt.length >= 2 && txt.length <= 12 && !txt.includes('\\n')) {
        const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 14) * 1.4;
        const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
        const contentH = rect.height - padY;
        if (lh > 0 && contentH > lh * 1.75 && wrappedShortLabels.length < 5) {
          wrappedShortLabels.push(txt);
        }
      }
    }
  }

  if (horizontalOverflowPx > 2) {
    layoutIssues.push('Horizontal overflow by ' + horizontalOverflowPx + 'px at viewport width ' + vw + 'px.');
  }
  if (clippedTopCount > 0) {
    layoutIssues.push(clippedTopCount + ' element(s) extend above the top edge (top < 0, clipped).');
  }
  if (clippedRightCount > 0) {
    layoutIssues.push(clippedRightCount + ' element(s) extend past the right edge of viewport (' + vw + 'px).');
  }
  if (invisibleVisualElements > 0) {
    layoutIssues.push(
      invisibleVisualElements +
        ' visual block element(s) rendered completely transparent (no fill/border/text; check CSS variables or background styles).'
    );
  }
  if (zeroSizeMediaCount > 0) {
    layoutIssues.push(zeroSizeMediaCount + ' <svg>/<canvas> element(s) rendered with 0 width or 0 height.');
  }
  if (wrappedShortLabels.length > 0) {
    layoutIssues.push(
      'Short label(s) wrapped onto multiple lines (consider white-space:nowrap or flex-shrink:0): ' +
        wrappedShortLabels.map((s) => JSON.stringify(s)).join(', ')
    );
  }
  for (const issue of gridImbalanceIssues) layoutIssues.push(issue);
  if (contentHeight === 0) {
    layoutIssues.push('Rendered content height is 0px (blank view).');
  }

  return {
    viewportWidth: vw,
    contentWidth,
    contentHeight,
    horizontalOverflowPx,
    runtimeErrors: Array.isArray(window.__zcodeInspectErrors) ? window.__zcodeInspectErrors.slice(0, 10) : [],
    layoutIssues: layoutIssues.slice(0, 20),
    undefinedCssVars: [...undefinedCssVars].slice(0, 20),
    invisibleVisualElements,
    zeroSizeMediaCount,
  };
})()`;

/**
 * 注入离屏 Chromium 内执行的只读交互冒烟探针脚本：
 * - 在首屏截图完成后执行，绝不污染初始画面；
 * - 按 DOM 顺序最多挑选 4 个可见且未禁用的交互控件（最多 2 个 button、1 个 select、1 个 range/checkbox），
 *   跳过禁用项与 <a href>；button 若会触发表单提交/重置，点击前阻止默认导航；
 * - 收集同步异常与 window.__zcodeInspectErrors 新增项（去重、截断 300 字符、最多 10 条），
 *   等待 rAF + ~50ms 后统计交互后横向溢出；
 * - 沙箱内 window.zcode 为冻结空桩且 will-navigate 已拦截，全程无外部副作用。
 */
function buildInteractionSmokeProbeScript(): string {
  return `(async () => {
  const beforeErrLen = Array.isArray(window.__zcodeInspectErrors) ? window.__zcodeInspectErrors.length : 0;
  const errors = [];
  const pushError = (raw) => {
    const clean = String(raw == null ? '' : raw).replace(/\\s+/g, ' ').trim().slice(0, 300);
    if (clean && errors.length < 10 && errors.indexOf(clean) < 0) errors.push(clean);
  };
  const controls = [];
  let buttonCount = 0;
  let selectCount = 0;
  let toggleCount = 0;
  const candidates = document.body ? document.body.querySelectorAll('button, select, input') : [];
  for (const el of candidates) {
    if (controls.length >= 4) break;
    const tag = el.tagName;
    let kind = '';
    if (tag === 'BUTTON') {
      if (buttonCount >= 2) continue;
      kind = 'button';
    } else if (tag === 'SELECT') {
      if (selectCount >= 1) continue;
      const usableOptions = Array.from(el.options || []).filter((opt) => !opt.disabled);
      if (usableOptions.length <= 1) continue;
      kind = 'select';
    } else if (tag === 'INPUT') {
      const inputType = (el.getAttribute('type') || 'text').toLowerCase();
      if (inputType !== 'range' && inputType !== 'checkbox') continue;
      if (toggleCount >= 1) continue;
      kind = inputType;
    } else {
      continue;
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    if (el.closest('a[href]')) continue;
    if (el.closest('[hidden], [inert]')) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || el.getClientRects().length === 0) continue;
    controls.push({ el, kind });
    if (kind === 'button') buttonCount += 1;
    else if (kind === 'select') selectCount += 1;
    else toggleCount += 1;
  }
  let testedControls = 0;
  for (const { el, kind } of controls) {
    try {
      if (kind === 'button') {
        if (el.type === 'submit' || el.type === 'reset') {
          el.addEventListener('click', (event) => event.preventDefault(), { capture: true, once: true });
        }
        el.click();
      } else if (kind === 'select') {
        const options = Array.from(el.options || []);
        const current = el.selectedIndex;
        const next = options.findIndex((opt, index) => index !== current && !opt.disabled);
        if (next >= 0) {
          el.selectedIndex = next;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } else if (kind === 'range') {
        const min = el.min !== '' && Number.isFinite(Number(el.min)) ? Number(el.min) : 0;
        const max = el.max !== '' && Number.isFinite(Number(el.max)) ? Number(el.max) : 100;
        let step = el.step && el.step !== 'any' ? Number(el.step) : 1;
        if (!Number.isFinite(step) || step <= 0) step = 1;
        const current = Number(el.value);
        let nextValue;
        if (Number.isFinite(current) && current < max) nextValue = Math.min(max, current + step);
        else if (Number.isFinite(current) && current > min) nextValue = Math.max(min, current - step);
        else nextValue = max > min ? (min + max) / 2 : min;
        el.value = String(nextValue);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (kind === 'checkbox') {
        el.checked = !el.checked;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      testedControls += 1;
    } catch (error) {
      pushError(error instanceof Error ? error.name + ': ' + error.message : String(error));
      testedControls += 1;
    }
  }
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50)));
  const allErrors = Array.isArray(window.__zcodeInspectErrors) ? window.__zcodeInspectErrors : [];
  for (let i = beforeErrLen; i < allErrors.length; i += 1) pushError(allErrors[i]);
  const postOverflowPx = Math.max(0, Math.ceil(document.documentElement.scrollWidth) - window.innerWidth);
  return {
    interactionProbe: {
      testedControls,
      errors: errors.slice(0, 10),
      postOverflowPx,
    },
  };
})()`;
}

let installedInspector: GenUiInspector | null = null;

export function getGenUiInspector(): GenUiInspector {
  if (!installedInspector) installedInspector = createGenUiInspector();
  return installedInspector;
}

export function createGenUiInspector(options?: {
  getIframeHost?: () => GenUiIframeHost | null;
  idleDisposeMs?: number;
}): GenUiInspector {
  const resolveHost = options?.getIframeHost ?? getGenUiIframeHost;
  const idleDisposeMs = options?.idleDisposeMs ?? INSPECTOR_IDLE_DISPOSE_MS;
  let win: BrowserWindow | null = null;
  let allowedUrl: string | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const destroyWindow = () => {
    clearIdleTimer();
    allowedUrl = null;
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
    win = null;
  };

  const scheduleIdleDispose = () => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      destroyWindow();
    }, idleDisposeMs);
    idleTimer.unref?.();
  };

  const ensureWindow = (width: number, height: number): BrowserWindow => {
    if (win && !win.isDestroyed()) {
      win.setContentSize(width, height);
      return win;
    }
    const created = new BrowserWindow({
      show: false,
      width,
      height,
      useContentSize: true,
      webPreferences: {
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    created.webContents.on("will-navigate", (event, url) => {
      if (url !== "about:blank" && url !== allowedUrl) {
        event.preventDefault();
      }
    });
    created.on("closed", () => {
      if (win === created) win = null;
    });
    win = created;
    return created;
  };

  app.once("before-quit", () => {
    disposed = true;
    destroyWindow();
  });

  const runInspect = async (input: GenUiInspectParams): Promise<GenUiInspectResult> => {
    const width = Math.max(
      GEN_UI_INSPECT_MIN_WIDTH,
      Math.min(GEN_UI_INSPECT_MAX_WIDTH, input.width ?? GEN_UI_INSPECT_DEFAULT_WIDTH),
    );
    const theme: "light" | "dark" =
      input.theme ?? (nativeTheme.shouldUseDarkColors ? "dark" : "light");
    const host = resolveHost();
    if (disposed || !host) {
      return {
        ok: false,
        viewportWidth: width,
        contentWidth: 0,
        contentHeight: 0,
        horizontalOverflowPx: 0,
        theme,
        runtimeErrors: [],
        layoutIssues: [],
        undefinedCssVars: [],
        invisibleVisualElements: 0,
        zeroSizeMediaCount: 0,
        error: "Gen UI sandbox inspector host is unavailable",
      };
    }

    clearIdleTimer();
    const shellHtml = buildInspectorShellHtml(input.html, theme);
    const registration = host.registerInspectorDocument({ html: shellHtml, theme });
    try {
      const targetWin = ensureWindow(width, 640);
      allowedUrl = registration.url;
      await Promise.race([
        targetWin.loadURL(registration.url),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Gen UI inspect load timed out")), INSPECTOR_LOAD_TIMEOUT_MS),
        ),
      ]);
      // 等待图标/首帧绘制和初始 setTimeout 逻辑完成。
      await new Promise((resolve) => setTimeout(resolve, INSPECTOR_SETTLE_MS));
      await targetWin.webContents.executeJavaScript(
        "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
      );

      const audit = (await targetWin.webContents.executeJavaScript(DOM_AUDIT_SCRIPT)) as Omit<
        GenUiInspectResult,
        "ok" | "theme" | "screenshotBase64" | "screenshotMimeType" | "error"
      >;

      let screenshotBase64: string | undefined;
      let screenshotMimeType: "image/jpeg" | undefined;
      if (input.includeScreenshot !== false && audit.contentHeight > 0) {
        const captureHeight = Math.min(
          INSPECTOR_MAX_SCREENSHOT_HEIGHT,
          Math.max(240, audit.contentHeight + 16),
        );
        targetWin.setContentSize(width, captureHeight);
        await targetWin.webContents.executeJavaScript(
          "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
        );
        await new Promise((resolve) => setTimeout(resolve, 60));
        let image = await captureWithRetry(targetWin);
        const size = image.getSize();
        if (size.width > INSPECTOR_MAX_SCREENSHOT_WIDTH) {
          image = image.resize({ width: INSPECTOR_MAX_SCREENSHOT_WIDTH, quality: "good" });
        }
        let jpeg = image.toJPEG(80);
        if (jpeg.byteLength > INSPECTOR_MAX_JPEG_BYTES) {
          jpeg = image.toJPEG(60);
        }
        if (jpeg.byteLength > 0) {
          screenshotBase64 = jpeg.toString("base64");
          screenshotMimeType = "image/jpeg";
        }
      }

      // 交互冒烟探针必须在首屏截图之后执行，避免点击/切换污染干净初始画面。
      const probe = (await targetWin.webContents.executeJavaScript(
        buildInteractionSmokeProbeScript(),
      )) as { interactionProbe: NonNullable<GenUiInspectResult["interactionProbe"]> };
      const layoutIssues = [...audit.layoutIssues];
      if (probe.interactionProbe.postOverflowPx > Math.max(2, audit.horizontalOverflowPx)) {
        layoutIssues.push(
          `Horizontal overflow increased after interaction smoke probe: ${probe.interactionProbe.postOverflowPx}px ` +
            `(initial ${audit.horizontalOverflowPx}px) at viewport width ${width}px.`,
        );
      }

      // 卸载到 about:blank 停止动画 timer，再启动 90s 闲置回收窗口。
      allowedUrl = "about:blank";
      await targetWin.loadURL("about:blank").catch(() => undefined);
      return {
        ok: true,
        theme,
        ...audit,
        layoutIssues: layoutIssues.slice(0, 20),
        interactionProbe: probe.interactionProbe,
        ...(screenshotBase64 ? { screenshotBase64, screenshotMimeType } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        viewportWidth: width,
        contentWidth: 0,
        contentHeight: 0,
        horizontalOverflowPx: 0,
        theme,
        runtimeErrors: [],
        layoutIssues: [],
        undefinedCssVars: [],
        invisibleVisualElements: 0,
        zeroSizeMediaCount: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      registration.dispose();
      scheduleIdleDispose();
    }
  };

  return {
    inspect(input) {
      const task = queue.then(() => runInspect(input));
      queue = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },
    dispose() {
      disposed = true;
      destroyWindow();
    },
  };
}

async function captureWithRetry(targetWin: BrowserWindow): Promise<Electron.NativeImage> {
  const startedAt = Date.now();
  while (true) {
    try {
      return await targetWin.webContents.capturePage();
    } catch (error) {
      const transient = String(error).includes("UnknownVizError");
      if (!transient || Date.now() - startedAt >= 1_500) throw error;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }
}
