// 宿主预注入固定开销探针（规格 §3.5）：加载构建后的 node-repl-host MCP runtime，带假 browser broker
// 执行只做 1+1 的 js 调用，读取 _meta["zcode/nodeReplBrowserPreload"] 的 durationMs/importMs/setupMs。
// 预注入是 Ticket 08 的宿主行为，两种 Profile 都会发生；本探针只测量宿主侧成本，与模型侧收益分开报告。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { median } from "./stats.ts";
import type { PreloadProbeResult } from "./types.ts";

const PRELOAD_META_KEY = "zcode/nodeReplBrowserPreload";

interface PreloadTelemetry {
  status?: string;
  durationMs?: number;
  importMs?: number;
  setupMs?: number;
  applications?: number;
}

interface McpCallResult {
  isError?: boolean;
  _meta?: Record<string, unknown>;
  content?: Array<{ type?: string; text?: string }>;
}

interface McpClientLike {
  connect(transport: unknown): Promise<void>;
  callTool(input: { name: string; arguments: Record<string, unknown> }): Promise<McpCallResult>;
  close(): Promise<void>;
}

interface InMemoryTransportStatic {
  createLinkedPair(): [unknown, unknown];
}

interface NodeReplRuntimeLike {
  server: { connect(transport: unknown): Promise<void> };
  dispose(): void;
}

export interface PreloadProbeOptions {
  repoRoot: string;
  samples?: number;
  timeoutMs?: number;
}

const numberValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function measureHostPreload(
  options: PreloadProbeOptions,
): Promise<PreloadProbeResult> {
  const samples = Math.max(1, Math.min(20, Math.trunc(options.samples ?? 5)));
  const timeoutMs = options.timeoutMs ?? 15_000;
  const serverPath = join(
    options.repoRoot,
    "apps/zcode-cli/packages/node-repl-host/dist/mcp/server.js",
  );
  const pluginRoot = join(options.repoRoot, "apps/zcode-cli/packages/browser-use-plugin");
  const clientScript = join(pluginRoot, "scripts", "browser-client.mjs");
  if (!existsSync(serverPath)) {
    return {
      status: "unavailable",
      samples: [],
      error: `built node-repl-host MCP runtime not found at ${serverPath}; run pnpm --filter @zcode/node-repl-host build`,
    };
  }
  if (!existsSync(clientScript)) {
    return {
      status: "unavailable",
      samples: [],
      error: `built browser-use plugin client not found at ${clientScript}`,
    };
  }

  const previousPluginRoot = process.env.ZCODE_PLUGIN_ROOT;
  process.env.ZCODE_PLUGIN_ROOT = pluginRoot;
  let runtime: NodeReplRuntimeLike | undefined;
  let client: McpClientLike | undefined;
  try {
    const serverModule = (await import(pathToFileURL(serverPath).href)) as {
      createNodeReplMcpRuntime?: (input?: Record<string, unknown>) => NodeReplRuntimeLike;
      createInProcessNodeReplExecutor?: () => unknown;
    };
    const clientModule = (await import("@modelcontextprotocol/client")) as {
      Client?: new (info: { name: string; version: string }) => McpClientLike;
      InMemoryTransport?: InMemoryTransportStatic;
      default?: { Client?: new (info: { name: string; version: string }) => McpClientLike };
    };
    const InMemoryTransport = clientModule.InMemoryTransport;
    const ClientCtor = clientModule.Client ?? clientModule.default?.Client;
    if (!serverModule.createNodeReplMcpRuntime || !InMemoryTransport || !ClientCtor) {
      return {
        status: "failed",
        samples: [],
        error: "node-repl-host runtime or MCP client exports are missing",
      };
    }
    runtime = serverModule.createNodeReplMcpRuntime({
      // 假上游地址不会被访问（探针代码只做 1+1）；存在即触发带 broker 调用的预注入路径。
      // 不传 executeJs：使用生产默认的一次性 Worker 路径，每次调用都是新模块图（与 Ticket 08 实测口径一致）。
      browserBrokerUpstream: {
        socketPath:
          process.platform === "win32"
            ? `\\\\.\\pipe\\zcode-ab-preload-probe-${process.pid}`
            : `/tmp/zcode-ab-preload-probe-${process.pid}.sock`,
        token: "preload-probe-token",
      },
    });
    client = new ClientCtor({ name: "browser-use-ab-preload-probe", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await withTimeout(runtime.server.connect(serverTransport), timeoutMs, "MCP server connect");
    await withTimeout(client.connect(clientTransport), timeoutMs, "MCP client connect");

    const sampleTelemetry: PreloadTelemetry[] = [];
    for (let index = 0; index < samples; index += 1) {
      const result = await withTimeout(
        client.callTool({ name: "js", arguments: { code: "1 + 1" } }),
        timeoutMs,
        `preload probe call ${index + 1}`,
      );
      if (result.isError) {
        throw new Error(
          `probe js call returned isError: ${result.content?.[0]?.text?.slice(0, 200) ?? ""}`,
        );
      }
      const telemetry = result._meta?.[PRELOAD_META_KEY] as PreloadTelemetry | undefined;
      if (!telemetry || typeof telemetry !== "object") {
        return {
          status: "failed",
          samples: [],
          error: `MCP result is missing _meta[${PRELOAD_META_KEY}]`,
        };
      }
      if (telemetry.status !== "ready") {
        return {
          status: telemetry.status === "unavailable" ? "unavailable" : "failed",
          samples: [],
          error: `preload telemetry status=${String(telemetry.status)}`,
        };
      }
      sampleTelemetry.push(telemetry);
    }

    const durations = sampleTelemetry
      .map((entry) => numberValue(entry.durationMs))
      .filter((value): value is number => value !== undefined);
    const importDurations = sampleTelemetry
      .map((entry) => numberValue(entry.importMs))
      .filter((value): value is number => value !== undefined);
    const setupDurations = sampleTelemetry
      .map((entry) => numberValue(entry.setupMs))
      .filter((value): value is number => value !== undefined);
    if (durations.length === 0) {
      return { status: "failed", samples: [], error: "preload telemetry durationMs missing" };
    }
    return {
      status: "ready",
      samples: durations,
      medianMs: median(durations)!,
      ...(importDurations.length > 0 ? { importMsMedian: median(importDurations)! } : {}),
      ...(setupDurations.length > 0 ? { setupMsMedian: median(setupDurations)! } : {}),
      ...(typeof sampleTelemetry[0]?.applications === "number"
        ? { applications: sampleTelemetry[0].applications }
        : {}),
    };
  } catch (error) {
    return {
      status: "failed",
      samples: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await client?.close().catch(() => undefined);
    runtime?.dispose();
    if (previousPluginRoot === undefined) delete process.env.ZCODE_PLUGIN_ROOT;
    else process.env.ZCODE_PLUGIN_ROOT = previousPluginRoot;
  }
}
