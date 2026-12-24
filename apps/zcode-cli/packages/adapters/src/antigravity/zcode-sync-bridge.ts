import { createHash } from "node:crypto";
import type {
  CollaborationMode,
  CustomCommandRoot,
  Logger,
  McpServerConfig,
  PluginMetadata,
  SessionId,
  TraceContext,
} from "@zcode/contracts";
import {
  AntigravityHookSyncBridge,
  type AntigravityHooksSyncResult,
  type AntigravityHooksSyncSnapshot,
} from "./hook-sync-bridge.js";
import {
  AntigravityPlainMcpSync,
  type AntigravityAcpMcpServer,
  type AntigravityPlainMcpSyncHooks,
} from "./plain-mcp-sync.js";
import {
  syncAntigravityPluginAgents,
  type AntigravityPluginAgentsSyncResult,
} from "./plugin-agents-sync.js";
import {
  syncAntigravitySkills,
  type AntigravitySkillSyncCandidate,
  type AntigravitySkillsSyncResult,
} from "./skills-sync.js";

export interface AntigravityZcodeSyncLoadInput {
  readonly profileDir: string;
  readonly workingDirectory: string;
  readonly signal?: AbortSignal;
}

export interface AntigravityZcodeSyncSnapshot {
  readonly skills?: readonly AntigravitySkillSyncCandidate[];
  readonly commandRoots?: readonly CustomCommandRoot[];
  readonly plugins?: readonly PluginMetadata[];
  readonly mcp?: {
    readonly enabled: boolean;
    readonly servers: Readonly<Record<string, McpServerConfig>>;
  };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowsWorkspaceServer?: (
    name: string,
    config: McpServerConfig,
  ) => Promise<boolean> | boolean;
  /** Live hooks configuration inputs for native-first hook sync & targeted shim bridge. */
  readonly hooks?: AntigravityHooksSyncSnapshot;
}

export interface AntigravityZcodeSyncSource {
  load(
    input: AntigravityZcodeSyncLoadInput,
  ): Promise<AntigravityZcodeSyncSnapshot> | AntigravityZcodeSyncSnapshot;
}

export interface AntigravityZcodeSyncBridgeOptions {
  readonly profileDir: string;
  readonly source?: AntigravityZcodeSyncSource;
  readonly hooks?: AntigravityPlainMcpSyncHooks;
  readonly logger?: Logger;
}

export interface AntigravityZcodeSyncSyncInput {
  readonly workingDirectory: string;
  readonly signal?: AbortSignal;
  readonly snapshot?: AntigravityZcodeSyncSnapshot;
  readonly sessionId?: SessionId;
  readonly traceContext?: TraceContext;
  readonly mode?: CollaborationMode;
}

export interface AntigravityZcodeSyncResult {
  readonly skills: AntigravitySkillsSyncResult;
  readonly agents: AntigravityPluginAgentsSyncResult;
  readonly mcpServers: readonly AntigravityAcpMcpServer[];
  readonly mcpSignature: string;
  readonly hooks: AntigravityHooksSyncResult;
}

/**
 * Coordinates ZCode skills/commands manifests, translated plugin agents and
 * plain MCP servers for one isolated Antigravity profile/session.
 */
export class AntigravityZcodeSyncBridge {
  readonly profileDir: string;
  readonly #source: AntigravityZcodeSyncSource | undefined;
  readonly #logger: Logger | undefined;
  readonly #plainMcp: AntigravityPlainMcpSync;
  readonly #hookSync: AntigravityHookSyncBridge;
  #lastResult: AntigravityZcodeSyncResult | undefined;
  #disposed = false;

  constructor(options: AntigravityZcodeSyncBridgeOptions) {
    this.profileDir = options.profileDir;
    this.#source = options.source;
    this.#logger = options.logger;
    this.#plainMcp = new AntigravityPlainMcpSync({
      hooks: options.hooks,
      logger: options.logger,
      profileDir: options.profileDir,
    });
    this.#hookSync = new AntigravityHookSyncBridge({
      logger: options.logger,
      profileDir: options.profileDir,
    });
  }

  get lastResult(): AntigravityZcodeSyncResult | undefined {
    return this.#lastResult;
  }

  async sync(input: AntigravityZcodeSyncSyncInput): Promise<AntigravityZcodeSyncResult> {
    if (this.#disposed) {
      throw new Error("Antigravity ZCode sync bridge has been disposed");
    }
    const snapshot =
      input.snapshot ??
      (this.#source
        ? await this.#source.load({
            profileDir: this.profileDir,
            signal: input.signal,
            workingDirectory: input.workingDirectory,
          })
        : undefined);
    if (!snapshot) {
      throw new Error("Antigravity ZCode sync bridge requires a snapshot or source");
    }

    const skills = await syncAntigravitySkills({
      commandRoots: snapshot.commandRoots,
      logger: this.#logger,
      profileDir: this.profileDir,
      skills: snapshot.skills ?? [],
      workingDirectory: input.workingDirectory,
    });
    const agents = await syncAntigravityPluginAgents({
      logger: this.#logger,
      plugins: snapshot.plugins ?? [],
      profileDir: this.profileDir,
    });
    const plainMcp = await this.#plainMcp.sync({
      ...(snapshot.allowsWorkspaceServer
        ? { allowsWorkspaceServer: snapshot.allowsWorkspaceServer }
        : {}),
      enabled: snapshot.mcp?.enabled ?? false,
      env: snapshot.env ?? process.env,
      ...(snapshot.plugins ? { plugins: snapshot.plugins } : {}),
      servers: snapshot.mcp?.servers ?? {},
    });
    const hooks = await this.#hookSync.sync({
      snapshot: {
        ...snapshot.hooks,
        plugins: snapshot.hooks?.plugins ?? snapshot.plugins ?? [],
      },
      ...(input.sessionId && input.traceContext && input.mode
        ? {
            sessionContext: {
              mode: input.mode,
              sessionId: input.sessionId,
              traceContext: input.traceContext,
              workingDirectory: input.workingDirectory,
            },
          }
        : {}),
    });
    const mcpSignature = createHash("sha256")
      .update(JSON.stringify(plainMcp.servers))
      .digest("hex");
    const result: AntigravityZcodeSyncResult = {
      agents,
      hooks,
      mcpServers: plainMcp.servers,
      mcpSignature,
      skills,
    };
    this.#lastResult = result;
    return result;
  }

  drainAdditionalContexts(): string[] {
    return this.#hookSync.drainAdditionalContexts();
  }

  async waitForMcpReady(
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<{ readonly timedOut: boolean }> {
    return await this.#plainMcp.waitForReady(options);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await Promise.all([this.#plainMcp.dispose(), this.#hookSync.dispose()]);
  }
}
