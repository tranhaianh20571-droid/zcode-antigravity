import { describe, expect, it, vi } from "vitest";
import { zcodeWorkspaceUpdateExecutionPreferencesResultSchema } from "@zcode/shared";
import { updateExecutionPreferences } from "../src/zcode-protocol/execution-preferences.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";
import { createFakeApp } from "./helpers/fake-zcode-app.js";

const workspace = {
  workspacePath: "/workspace/app",
  workspaceKey: "/workspace/app",
};

describe("Execution runtime preferences", () => {
  it("syncs Settings default permission policy to active sessions and caches new-session defaults", async () => {
    const setExecutionState = vi.fn(async () => undefined);
    const runtime = { setExecutionState };
    const traceContext = { traceId: "trace-exec-pref" };
    const context = {
      appRuntimePreferences: {
        askUserQuestionAutoResolutionEnabled: true,
        defaultPermissionMode: "build",
        defaultGovernanceMode: "native",
        modelIoFullRetentionEnabled: false,
        offPeakToolEnabled: false,
      },
      sessions: new Map([
        [
          "sess_exec_pref",
          {
            app: createFakeApp(undefined, { runtime, getMode: () => "build" }),
            defaultPermissionMode: "build",
            traceContext,
          },
        ],
      ]),
    } as unknown as ZCodeProtocolAgentServerContext;

    const result = zcodeWorkspaceUpdateExecutionPreferencesResultSchema.parse(
      await updateExecutionPreferences(context, {
        workspace,
        preferences: {
          defaultPermissionMode: "guarded",
          defaultGovernanceMode: "intent",
        },
      }),
    );

    expect(result).toEqual({
      workspace,
      defaultPermissionMode: "guarded",
      defaultGovernanceMode: "intent",
      updatedSessionCount: 1,
    });
    expect(context.appRuntimePreferences.defaultPermissionMode).toBe("guarded");
    expect(context.appRuntimePreferences.defaultGovernanceMode).toBe("intent");
    expect(setExecutionState).toHaveBeenCalledWith(
      { mode: "guarded", governanceMode: "native" },
      traceContext,
    );
  });

  it("does not rewrite an active session already on the requested execution policy", async () => {
    const setExecutionState = vi.fn(async () => undefined);
    const context = {
      appRuntimePreferences: {
        askUserQuestionAutoResolutionEnabled: true,
        defaultPermissionMode: "guarded",
        defaultGovernanceMode: "native",
        modelIoFullRetentionEnabled: false,
        offPeakToolEnabled: false,
      },
      sessions: new Map([
        [
          "sess_exec_pref_same",
          {
            app: createFakeApp(undefined, {
              runtime: { setExecutionState },
              getMode: () => "guarded",
            }),
            traceContext: { traceId: "trace-same" },
          },
        ],
      ]),
    } as unknown as ZCodeProtocolAgentServerContext;
    await updateExecutionPreferences(context, {
      workspace,
      preferences: { defaultPermissionMode: "guarded" },
    });
    expect(setExecutionState).not.toHaveBeenCalled();
  });

  it("preserves an active Intent session governanceMode when syncing the execution policy", async () => {
    const setExecutionState = vi.fn(async () => undefined);
    const context = {
      appRuntimePreferences: {
        askUserQuestionAutoResolutionEnabled: true,
        defaultPermissionMode: "build",
        defaultGovernanceMode: "native",
        modelIoFullRetentionEnabled: false,
        offPeakToolEnabled: false,
      },
      sessions: new Map([
        [
          "sess_exec_pref_intent",
          {
            app: createFakeApp(undefined, {
              runtime: {
                setExecutionState,
                getGovernanceMode: () => "intent",
                getPlanEnabled: () => true,
              },
              getMode: () => "build",
            }),
            defaultPermissionMode: "build",
            traceContext: { traceId: "trace-intent" },
          },
        ],
      ]),
    } as unknown as ZCodeProtocolAgentServerContext;
    await updateExecutionPreferences(context, {
      workspace,
      preferences: { defaultPermissionMode: "guarded", defaultGovernanceMode: "native" },
    });
    expect(setExecutionState).toHaveBeenCalledWith(
      { mode: "guarded", governanceMode: "intent" },
      { traceId: "trace-intent" },
    );
  });
});
