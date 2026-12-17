import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  type ClaudeMemHealth,
  type ClaudeMemObservation,
  type ClaudeMemProjectSummary,
  type ClaudeMemSearchInput,
  type ClaudeMemSearchResult,
} from "@zcode/shared";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import {
  asRecord,
  normalizePort,
  parsePidFile,
} from "./claudeMemCommandRuntime.js";
import type { ClaudeMemSqliteReader } from "./claudeMemSqlite.js";
import {
  extractObservationList,
  extractTotal,
  normalizeProjectSummary,
  normalizeWorkerObservation,
} from "./claudeMemWorkerData.js";

export interface ClaudeMemWorkerEndpointInfo {
  readonly preferredPort: number;
  readonly candidatePorts: readonly number[];
  readonly pid: number | null;
}

export interface ClaudeMemWorkerClientOptions {
  readonly workerPidPath: string;
  readonly workerPortPath: string;
  readonly defaultWorkerPort: number;
  readonly requestTimeoutMs: number;
  readonly fetchImpl: typeof fetch | undefined;
  readonly readSettingsRaw: () => Promise<Record<string, unknown> | null>;
  readonly sqlite: ClaudeMemSqliteReader;
}

export class ClaudeMemWorkerClient {
  readonly #options: ClaudeMemWorkerClientOptions;
  #lastHealthyPort: number | undefined;

  constructor(options: ClaudeMemWorkerClientOptions) {
    this.#options = options;
  }

  resetHealthyPort(): void {
    this.#lastHealthyPort = undefined;
  }

  async resolveEndpoint(
    rawSettings: Record<string, unknown> | null,
    preferHealth: boolean,
  ): Promise<ClaudeMemWorkerEndpointInfo> {
    let pid: number | null = null;
    let pidFilePort: number | undefined;
    try {
      const pidText = await readFile(this.#options.workerPidPath, "utf8");
      const parsed = parsePidFile(pidText);
      pid = parsed.pid;
      pidFilePort = parsed.port;
    } catch {
      // missing pid file is expected before the worker starts
    }
    let portFilePort: number | undefined;
    try {
      portFilePort = normalizePort(
        (await readFile(this.#options.workerPortPath, "utf8")).trim(),
      );
    } catch {
      // optional worker.port file
    }
    const settingsEnv = asRecord(rawSettings?.env);
    const settingsPort =
      normalizePort(rawSettings?.workerPort) ??
      normalizePort(rawSettings?.CLAUDE_MEM_WORKER_PORT) ??
      normalizePort(settingsEnv?.CLAUDE_MEM_WORKER_PORT);
    const candidates: number[] = [];
    const add = (value: number | undefined) => {
      if (value !== undefined && value > 0 && value <= 65_535 && !candidates.includes(value)) {
        candidates.push(value);
      }
    };
    if (preferHealth && this.#lastHealthyPort !== undefined) add(this.#lastHealthyPort);
    add(pidFilePort);
    add(portFilePort);
    add(settingsPort);
    add(this.#options.defaultWorkerPort);
    add(this.#lastHealthyPort);
    return {
      preferredPort: candidates[0] ?? this.#options.defaultWorkerPort,
      candidatePorts: candidates,
      pid,
    };
  }

  async probeHealth(endpoint: ClaudeMemWorkerEndpointInfo): Promise<ClaudeMemHealth> {
    const fetchImpl = this.#options.fetchImpl;
    if (!fetchImpl) return { healthy: false, port: null, error: "fetch_unavailable" };
    const timeoutMs = this.#options.requestTimeoutMs;
    for (const port of endpoint.candidatePorts) {
      for (const path of ["/health", "/api/health"]) {
        try {
          const response = await fetchImpl(`http://127.0.0.1:${port}${path}`, {
            method: "GET",
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!response.ok) continue;
          const text = await response.text();
          let data: Record<string, unknown> | undefined;
          try {
            data = asRecord(JSON.parse(text));
          } catch {
            data = undefined;
          }
          this.#lastHealthyPort = port;
          const status =
            typeof data?.status === "string"
              ? data.status
              : typeof data?.state === "string"
                ? data.state
                : "healthy";
          const version = typeof data?.version === "string" ? data.version : undefined;
          return {
            healthy: true,
            port,
            status,
            ...(version ? { version } : {}),
          };
        } catch {
          // try next endpoint
        }
      }
    }
    return { healthy: false, port: null, error: "worker_unreachable" };
  }

  async writePidFile(pid: number | null, port: number): Promise<void> {
    await mkdir(dirname(this.#options.workerPidPath), { recursive: true });
    const payload = pid !== null ? { pid, port } : { port };
    await atomicWritePrivateTextFile(
      this.#options.workerPidPath,
      `${JSON.stringify(payload)}\n`,
    );
  }

  async requestJson(
    path: string,
    init: RequestInit = {},
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly data: unknown } | null> {
    const fetchImpl = this.#options.fetchImpl;
    if (!fetchImpl) return null;
    const endpoint = await this.resolveEndpoint(await this.#options.readSettingsRaw(), true);
    const timeoutMs = this.#options.requestTimeoutMs;
    for (const port of endpoint.candidatePorts) {
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}${path}`, {
          ...init,
          headers: {
            accept: "application/json",
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...(init.headers as Record<string, string> | undefined),
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          if (response.status === 404) {
            return { ok: false, status: response.status, data: null };
          }
          continue;
        }
        this.#lastHealthyPort = port;
        const text = await response.text();
        if (!text.trim()) return { ok: true, status: response.status, data: {} };
        try {
          return { ok: true, status: response.status, data: JSON.parse(text) as unknown };
        } catch {
          return { ok: true, status: response.status, data: text };
        }
      } catch {
        // try next candidate port
      }
    }
    return null;
  }

  async getJson(path: string): Promise<unknown | undefined> {
    const result = await this.requestJson(path, { method: "GET" });
    if (!result?.ok) return undefined;
    return result.data;
  }

  async listProjects(): Promise<readonly ClaudeMemProjectSummary[]> {
    const workerData = await this.getJson("/api/projects");
    if (workerData !== undefined) {
      const list = Array.isArray(workerData)
        ? workerData
        : extractObservationList(workerData);
      const normalized = list
        .map(normalizeProjectSummary)
        .filter((item): item is ClaudeMemProjectSummary => item !== null);
      if (normalized.length > 0 || (Array.isArray(workerData) && workerData.length === 0)) {
        return normalized;
      }
    }
    const fallback = await this.#options.sqlite.listProjects();
    return fallback ?? [];
  }

  async searchObservations(input: ClaudeMemSearchInput = {}): Promise<ClaudeMemSearchResult> {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const query = new URLSearchParams();
    if (input.project?.trim()) query.set("project", input.project.trim());
    if (input.query?.trim()) query.set("query", input.query.trim());
    query.set("limit", String(limit));
    query.set("offset", String(offset));
    const workerData = await this.getJson(`/api/search?${query.toString()}`);
    if (workerData !== undefined) {
      const rawList = extractObservationList(workerData);
      const observations = rawList
        .map(normalizeWorkerObservation)
        .filter((item): item is ClaudeMemObservation => item !== null);
      if (observations.length > 0 || Array.isArray(workerData) || rawList.length === 0) {
        return {
          observations,
          total: extractTotal(workerData, observations.length),
          limit,
          offset,
        };
      }
    }
    const fallback = await this.#options.sqlite.searchObservations({ ...input, limit, offset });
    return fallback ?? { observations: [], total: 0, limit, offset };
  }

  async getObservation(id: string | number): Promise<ClaudeMemObservation | null> {
    const key = String(id);
    const workerData = await this.getJson(`/api/observations/${encodeURIComponent(key)}`);
    if (workerData !== undefined) {
      const record = asRecord(workerData);
      const candidate = record && "observation" in record ? record.observation : workerData;
      const normalized = normalizeWorkerObservation(candidate);
      if (normalized) return normalized;
    }
    return await this.#options.sqlite.getObservation(key);
  }

  async deleteObservation(id: string | number): Promise<boolean> {
    const key = String(id);
    const encoded = encodeURIComponent(key);
    let workerDeleted = false;
    for (const path of [
      `/api/observations/${encoded}`,
      `/api/memories/${encoded}`,
      `/observations/${encoded}`,
    ]) {
      const result = await this.requestJson(path, { method: "DELETE" });
      if (result?.ok) {
        workerDeleted = true;
        break;
      }
    }
    const sqliteDeleted = await this.#options.sqlite.deleteObservation(key).catch(() => false);
    return workerDeleted || sqliteDeleted;
  }

  async countObservations(): Promise<number> {
    return await this.#options.sqlite.countObservations().catch(() => 0);
  }
}
