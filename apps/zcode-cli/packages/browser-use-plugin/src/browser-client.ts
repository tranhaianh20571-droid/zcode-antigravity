// 从 @zcode/core 根 barrel 导入会让 esbuild 追踪具有顶层副作用的 Agent/tool 模块，
// 把 Bash registry、subagent 和 runtime 一起打进官方插件。Browser 发布物只能依赖窄 subpath。
import {
  BROWSER_USE_PROFILE_ENV,
  resolveBrowserUseProfile,
  setupBrowserRuntime as setupCoreBrowserRuntime,
} from "@zcode/core/browser-client";
import { readNodeReplBrowserRuntimeBridge } from "@zcode/node-repl-host/runtime-bridge";

export async function setupBrowserRuntime(input: {
  globals: Record<PropertyKey, unknown>;
}): Promise<void> {
  const bridge = readNodeReplBrowserRuntimeBridge(input.globals);
  bridge.assertAvailable();
  // 环境变量来自宿主进程（node_repl MCP 子进程继承），每次 setup 重新解析；
  // 非法值按统一规则回退 baseline，不阻断模型代码。
  const { profile } = resolveBrowserUseProfile(process.env[BROWSER_USE_PROFILE_ENV]);
  setupCoreBrowserRuntime({
    globals: input.globals as Record<string, unknown>,
    transport: bridge,
    documentationRoot: bridge.documentationRoot,
    assertAvailable: bridge.assertAvailable,
    profile,
  });
}
