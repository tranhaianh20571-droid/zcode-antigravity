import { createHash } from "node:crypto";
import type { CustomCommandRoot, Logger, McpServerConfig, PluginMetadata } from "@zcode/contracts";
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
}

export interface AntigravityZcodeSyncSource {
  load(input: AntigravityZcodeSyncLoadInput): Promise<AntigravityZcodeSyncSnapshot> | AntigravityZcodeSyncSnapshot;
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
}

export interface AntigravityZcodeSyncResult {
  readonly skills: AntigravitySkillsSyncResult;
  readonly agents: AntigravityPluginAgentsSyncResult;
  readonly mcpServers: readonly AntigravityAcpMcpServer[];
  readonly mcpSignature: string;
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
    const mcpSignature = createHash("sha256")
      .update(JSON.stringify(plainMcp.servers))
      .digest("hex");
    const result: AntigravityZcodeSyncResult = {
      agents,
      mcpServers: plainMcp.servers,
      mcpSignature,
      skills,
    };
    this.#lastResult = result;
    return result;
  }

  async waitForMcpReady(options: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  } = {}): Promise<{ readonly timedOut: boolean }> {
    return await this.#plainMcp.waitForReady(options);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await this.#plainMcp.dispose();
  }
}
