import { expect, it, vi } from "vitest";
// 大型工厂模块在准备阶段加载，避免转换开销占用端口行为用例的超时预算。
import { createWorkspaceZCodeApp } from "../src/zcode-protocol/workspace-model-runtime.js";
import {
  ProtocolRequestError,
  type ZCodeProtocolAgentServerContext,
} from "../src/zcode-protocol/server-types.js";
import type { ZCodeAppOptions } from "../src/app/types.js";
import {
  ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
  zcodeProtocolMethods,
  zcodeSessionRuntimePreferencesResultSchema,
} from "@zcode/shared";

const workspace = {
  workspacePath: "/work",
  workspaceIdentity: "local:/work",
  workspaceKey: "local:/work",
};
const input = { sessionId: "session", traceContext: { traceId: "test-trace" } };

async function readerWith(
  requestClient: ReturnType<typeof vi.fn>,
  contextOverrides: Record<string, unknown> = {},
) {
  const createZCodeApp = vi.fn(async (_options: Omit<ZCodeAppOptions, "providerRegistry">) => ({}));
  await createWorkspaceZCodeApp(
    {
      deps: { createZCodeApp },
      requestClient,
      notify: vi.fn(),
      ...contextOverrides,
    } as unknown as ZCodeProtocolAgentServerContext,
    workspace,
    {},
  );
  return createZCodeApp.mock.calls[0]![0].readWorkerToolCancellationEnabled!;
}

it("reads the live Host worker tool cancellation preference with a bounded user-execution request", async () => {
  const requestClient = vi.fn(async () => ({ workerToolCancellationEnabled: true }));
  const read = await readerWith(requestClient);
  const controller = new AbortController();
  await expect(read({ ...input, signal: controller.signal })).resolves.toBe(true);
  expect(requestClient).toHaveBeenCalledWith(
    zcodeProtocolMethods.sessionRequestRuntimePreferences,
    { sessionId: "session", scope: "user-execution" },
    zcodeSessionRuntimePreferencesResultSchema,
    expect.objectContaining({
      signal: controller.signal,
      timeoutMs: ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
    }),
  );
});

it("passes the session workspace only while workspace routing is enabled", async () => {
  const routedClient = vi.fn(async () => ({ workerToolCancellationEnabled: true }));
  const routed = await readerWith(routedClient, { sessionWorkspaceRoutingEnabled: true });
  await expect(routed(input)).resolves.toBe(true);
  expect(routedClient).toHaveBeenCalledWith(
    zcodeProtocolMethods.sessionRequestRuntimePreferences,
    { sessionId: "session", scope: "user-execution", workspace },
    zcodeSessionRuntimePreferencesResultSchema,
    expect.objectContaining({
      timeoutMs: ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
    }),
  );

  const localClient = vi.fn(async () => ({ workerToolCancellationEnabled: true }));
  const local = await readerWith(localClient, { sessionWorkspaceRoutingEnabled: false });
  await expect(local(input)).resolves.toBe(true);
  expect(localClient.mock.calls[0]?.[1]).toEqual({
    sessionId: "session",
    scope: "user-execution",
  });
});

it("treats only an explicit true as enabled and defaults false/missing to false", async () => {
  const disabled = await readerWith(
    vi.fn(async () => ({ workerToolCancellationEnabled: false })),
  );
  await expect(disabled(input)).resolves.toBe(false);

  const missing = await readerWith(vi.fn(async () => ({})));
  await expect(missing(input)).resolves.toBe(false);
});

it("leaves old-Host and request failures to the runtime, which safely disables cancellation", async () => {
  for (const failure of [
    new ProtocolRequestError(-32601, "Method not found"),
    new ProtocolRequestError(-32020, "No client attached"),
  ]) {
    const read = await readerWith(
      vi.fn(async () => {
        throw failure;
      }),
    );
    await expect(read(input)).rejects.toBe(failure);
  }
});
