import { access, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type {
  ClaudeMemObservation,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
  ClaudeMemStorageMaintenanceResult,
} from "@zcode/shared";

const OBSERVATION_TABLE_CANDIDATES = [
  "observations",
  "memories",
  "memory",
  "claude_mem_observations",
] as const;

interface SqliteColumnInfo {
  readonly name?: unknown;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function openDatabaseSync(path: string, readOnly: boolean): DatabaseSync | null {
  try {
    return new DatabaseSync(path, readOnly ? { readOnly: true } : {});
  } catch {
    return null;
  }
}

function findObservationTable(db: DatabaseSync): string | null {
  let rows: unknown[];
  try {
    rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as unknown[];
  } catch {
    return null;
  }
  const names = rows
    .map((row) => (row && typeof row === "object" ? (row as { name?: unknown }).name : undefined))
    .filter((name): name is string => typeof name === "string" && name.trim().length > 0);
  for (const candidate of OBSERVATION_TABLE_CANDIDATES) {
    const matched = names.find((name) => name.toLowerCase() === candidate);
    if (matched) return matched;
  }
  return names[0] ?? null;
}

function readColumnNames(db: DatabaseSync, table: string): string[] {
  try {
    const rows = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as
      | readonly SqliteColumnInfo[]
      | SqliteColumnInfo[];
    return rows
      .map((row) => (typeof row?.name === "string" ? row.name : undefined))
      .filter((name): name is string => Boolean(name));
  } catch {
    return [];
  }
}

function findColumn(columns: readonly string[], candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    const matched = columns.find((name) => name.toLowerCase() === candidate.toLowerCase());
    if (matched) return matched;
  }
  return undefined;
}

function maybeParseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function toOptionalString(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  return String(value);
}

function toStringList(value: unknown): string[] | undefined {
  const parsed = maybeParseJson(value);
  if (Array.isArray(parsed)) {
    const items = parsed.flatMap((item) => {
      if (typeof item === "string") return item.trim() ? [item.trim()] : [];
      if (item && typeof item === "object") return [JSON.stringify(item)];
      if (item !== null && item !== undefined) return [String(item)];
      return [];
    });
    return items.length > 0 ? items : undefined;
  }
  if (typeof parsed === "string") {
    const items = parsed
      .split(/[,\n]/u)
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function toTimestampMs(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return undefined;
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return toTimestampMs(numeric);
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function normalizeRow(
  row: Record<string, unknown>,
  columns: readonly string[],
): ClaudeMemObservation {
  const idCol = findColumn(columns, ["id", "observation_id", "memory_id", "rowid"]);
  const projectCol = findColumn(columns, ["project", "project_name", "workspace"]);
  const textCol = findColumn(columns, [
    "text",
    "content",
    "narrative",
    "summary",
    "body",
    "memory",
  ]);
  const titleCol = findColumn(columns, ["title", "subject"]);
  const subtitleCol = findColumn(columns, ["subtitle", "description"]);
  const typeCol = findColumn(columns, ["type", "kind", "category"]);
  const createdCol = findColumn(columns, [
    "created_at",
    "created_at_epoch",
    "createdAt",
    "timestamp",
  ]);
  const updatedCol = findColumn(columns, ["updated_at", "updatedAt"]);
  const narrativeCol = findColumn(columns, ["narrative"]);
  const factsCol = findColumn(columns, ["facts"]);
  const conceptsCol = findColumn(columns, ["concepts"]);
  const filesReadCol = findColumn(columns, ["files_read", "filesRead"]);
  const filesModifiedCol = findColumn(columns, ["files_modified", "filesModified"]);
  const metadataCol = findColumn(columns, ["metadata"]);

  const read = (column: string | undefined): unknown => (column ? row[column] : undefined);
  const text =
    toOptionalString(read(textCol)) ??
    toOptionalString(read(narrativeCol)) ??
    toOptionalString(read(titleCol)) ??
    "";
  const rawMetadata = maybeParseJson(read(metadataCol));
  const metadata =
    rawMetadata && typeof rawMetadata === "object" && !Array.isArray(rawMetadata)
      ? (rawMetadata as Record<string, unknown>)
      : undefined;
  const rawId = read(idCol) ?? row.rowid;
  const id = rawId === null || rawId === undefined ? "" : String(rawId);
  const observation: ClaudeMemObservation = {
    ...row,
    id,
    ...(toOptionalString(read(projectCol)) ? { project: toOptionalString(read(projectCol)) } : {}),
    ...(toOptionalString(read(typeCol)) ? { type: toOptionalString(read(typeCol)) } : {}),
    ...(toOptionalString(read(titleCol)) ? { title: toOptionalString(read(titleCol)) } : {}),
    ...(toOptionalString(read(subtitleCol))
      ? { subtitle: toOptionalString(read(subtitleCol)) }
      : {}),
    text,
    content: text,
    ...(toOptionalString(read(narrativeCol))
      ? { narrative: toOptionalString(read(narrativeCol)) }
      : {}),
    ...(toOptionalString(read(factsCol)) ? { facts: toOptionalString(read(factsCol)) } : {}),
    ...(toOptionalString(read(conceptsCol))
      ? { concepts: toOptionalString(read(conceptsCol)) }
      : {}),
    ...(toStringList(read(filesReadCol)) ? { filesRead: toStringList(read(filesReadCol)) } : {}),
    ...(toStringList(read(filesModifiedCol))
      ? { filesModified: toStringList(read(filesModifiedCol)) }
      : {}),
    ...(toTimestampMs(read(createdCol)) !== undefined
      ? { createdAt: toTimestampMs(read(createdCol)) }
      : {}),
    ...(toTimestampMs(read(updatedCol)) !== undefined
      ? { updatedAt: toTimestampMs(read(updatedCol)) }
      : {}),
    ...(metadata ? { metadata } : {}),
  };
  return observation;
}

function selectAllObservationsSync(db: DatabaseSync): ClaudeMemObservation[] {
  const table = findObservationTable(db);
  if (!table) return [];
  const columns = readColumnNames(db, table);
  if (columns.length === 0) return [];
  let rows: unknown[];
  try {
    rows = db.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all() as unknown[];
  } catch {
    return [];
  }
  return rows
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
    .map((row) => normalizeRow(row, columns));
}

function compareObservationDesc(left: ClaudeMemObservation, right: ClaudeMemObservation): number {
  const leftTime = left.createdAt ?? left.updatedAt ?? 0;
  const rightTime = right.createdAt ?? right.updatedAt ?? 0;
  if (leftTime !== rightTime) return rightTime - leftTime;
  const leftId = Number(left.id);
  const rightId = Number(right.id);
  if (Number.isFinite(leftId) && Number.isFinite(rightId) && leftId !== rightId) {
    return rightId - leftId;
  }
  return right.id.localeCompare(left.id);
}

function filterObservations(
  observations: readonly ClaudeMemObservation[],
  input: ClaudeMemSearchInput,
): ClaudeMemObservation[] {
  const query = input.query?.trim().toLocaleLowerCase();
  const project = input.project?.trim().toLocaleLowerCase();
  return observations
    .filter((observation) => {
      if (project && (observation.project ?? "").trim().toLocaleLowerCase() !== project) {
        return false;
      }
      if (!query) return true;
      const haystack = [
        observation.title,
        observation.subtitle,
        observation.text,
        observation.content,
        observation.narrative,
        observation.facts,
        observation.concepts,
        observation.project,
        observation.type,
      ]
        .filter((value): value is string => typeof value === "string")
        .join("\n")
        .toLocaleLowerCase();
      return haystack.includes(query);
    })
    .sort(compareObservationDesc);
}

export interface ClaudeMemSqliteReader {
  listProjects(): Promise<ClaudeMemProjectSummary[] | null>;
  searchObservations(input: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult | null>;
  getObservation(id: string | number): Promise<ClaudeMemObservation | null>;
  countObservations(): Promise<number>;
  deleteObservation(id: string | number): Promise<boolean>;
}

export function createClaudeMemSqliteReader(dbPath: string): ClaudeMemSqliteReader {
  return {
    async listProjects() {
      if (!(await fileExists(dbPath))) return null;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return null;
      try {
        const observations = selectAllObservationsSync(db);
        const projects = new Map<string, { count: number; updatedAt?: number }>();
        for (const observation of observations) {
          const project = observation.project?.trim();
          if (!project) continue;
          const entry = projects.get(project) ?? { count: 0 };
          entry.count += 1;
          const timestamp = observation.updatedAt ?? observation.createdAt;
          if (
            timestamp !== undefined &&
            (entry.updatedAt === undefined || timestamp > entry.updatedAt)
          ) {
            entry.updatedAt = timestamp;
          }
          projects.set(project, entry);
        }
        return [...projects.entries()]
          .map(([project, entry]) => ({
            project,
            name: project,
            observationCount: entry.count,
            ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
          }))
          .sort(
            (left, right) =>
              (right.updatedAt ?? 0) - (left.updatedAt ?? 0) ||
              left.project.localeCompare(right.project, "en"),
          );
      } finally {
        db.close();
      }
    },

    async searchObservations(input) {
      if (!(await fileExists(dbPath))) return null;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return null;
      try {
        const filtered = filterObservations(selectAllObservationsSync(db), input);
        const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
        const offset = Math.max(0, Math.floor(input.offset ?? 0));
        return {
          observations: filtered.slice(offset, offset + limit),
          total: filtered.length,
          limit,
          offset,
        };
      } finally {
        db.close();
      }
    },

    async getObservation(id) {
      if (!(await fileExists(dbPath))) return null;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return null;
      try {
        const key = String(id);
        return selectAllObservationsSync(db).find((observation) => observation.id === key) ?? null;
      } finally {
        db.close();
      }
    },

    async countObservations() {
      if (!(await fileExists(dbPath))) return 0;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return 0;
      try {
        return selectAllObservationsSync(db).length;
      } finally {
        db.close();
      }
    },

    async deleteObservation(id) {
      if (!(await fileExists(dbPath))) return false;
      const db = openDatabaseSync(dbPath, false);
      if (!db) return false;
      try {
        const table = findObservationTable(db);
        if (!table) return false;
        const columns = readColumnNames(db, table);
        const idCol = findColumn(columns, ["id", "observation_id", "memory_id", "rowid"]);
        if (!idCol) return false;
        try {
          const result = db
            .prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(idCol)} = ?`)
            .run(id as never);
          const changes =
            typeof result.changes === "number"
              ? result.changes
              : typeof result.changes === "bigint"
                ? Number(result.changes)
                : 0;
          if (changes > 0) return true;
        } catch {
          // Fall through to rowid matching for tables keyed by implicit rowid.
        }
        const rowidCol = findColumn(columns, ["rowid"]);
        if (rowidCol) {
          try {
            const result = db
              .prepare(
                `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(rowidCol)} = ?`,
              )
              .run(id as never);
            const changes =
              typeof result.changes === "number"
                ? result.changes
                : typeof result.changes === "bigint"
                  ? Number(result.changes)
                  : 0;
            return changes > 0;
          } catch {
            return false;
          }
        }
        return false;
      } finally {
        db.close();
      }
    },
  };
}

const DEFAULT_AUTO_VACUUM_FREELIST_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function readChanges(result: { changes?: number | bigint }): number {
  if (typeof result.changes === "number") return result.changes;
  if (typeof result.changes === "bigint") return Number(result.changes);
  return 0;
}

function listExistingTables(db: DatabaseSync): Set<string> {
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name?: unknown }>;
    return new Set(
      rows
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter((name) => name.length > 0),
    );
  } catch {
    return new Set();
  }
}

function findTableCaseInsensitive(tables: ReadonlySet<string>, target: string): string | undefined {
  const lower = target.toLowerCase();
  for (const name of tables) {
    if (name.toLowerCase() === lower) return name;
  }
  return undefined;
}

export async function measureClaudeMemDatabaseSize(dbPath: string): Promise<number> {
  let total = 0;
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const info = await stat(path);
      if (info.isFile()) total += info.size;
    } catch {
      // missing companion file
    }
  }
  return total;
}

/**
 * 构建 SQL 表达式读取 observation 最近活跃时间（毫秒）：
 * 兼容 `last_reinforced` 为 `YYYY-MM-DD` 字符串或整数 epoch，近期被召回/去重强化的记忆自动续命。
 */
function buildActivityEpochSql(columns: readonly string[]): string | null {
  const createdEpochCol = findColumn(columns, ["created_at_epoch", "created_at_ms"]);
  const createdAtCol = findColumn(columns, ["created_at", "timestamp"]);
  const reinforcedCol = findColumn(columns, ["last_reinforced", "last_reinforced_at"]);
  const baseExpr = createdEpochCol
    ? `COALESCE(${quoteIdentifier(createdEpochCol)}, 0)`
    : createdAtCol
      ? `COALESCE(CASE WHEN typeof(${quoteIdentifier(createdAtCol)}) IN ('integer','real') THEN CAST(${quoteIdentifier(createdAtCol)} AS INTEGER) ELSE CAST(strftime('%s', ${quoteIdentifier(createdAtCol)}) AS INTEGER) * 1000 END, 0)`
      : null;
  if (!baseExpr) return null;
  if (!reinforcedCol) return baseExpr;
  const qReinforced = quoteIdentifier(reinforcedCol);
  const reinforcedMs = `COALESCE(CASE WHEN typeof(${qReinforced}) IN ('integer','real') THEN CAST(${qReinforced} AS INTEGER) WHEN ${qReinforced} IS NOT NULL AND length(trim(${qReinforced})) > 0 THEN CAST(strftime('%s', ${qReinforced}) AS INTEGER) * 1000 ELSE 0 END, 0)`;
  return `MAX(${baseExpr}, ${reinforcedMs})`;
}

export interface PruneClaudeMemDatabaseOptions {
  readonly observationRetentionDays?: number;
  readonly maxObservationsPerProject?: number;
  readonly toolUsesRetentionDays?: number;
  readonly project?: string;
  readonly forceVacuum?: boolean;
  readonly nowMs?: number;
  readonly autoVacuumFreelistThresholdBytes?: number;
}

/**
 * 在 Worker 停稳后独占裁剪 `claude-mem.db`（支持保留策略裁剪与按项目清空），
 * 并在实际删除记录、空闲页达标或 `forceVacuum` 时执行 `wal_checkpoint(TRUNCATE)` + `VACUUM` 真实缩容。
 */
export async function pruneClaudeMemDatabase(
  dbPath: string,
  options: PruneClaudeMemDatabaseOptions = {},
): Promise<ClaudeMemStorageMaintenanceResult> {
  const bytesBefore = await measureClaudeMemDatabaseSize(dbPath);
  if (!(await fileExists(dbPath))) {
    return {
      deletedObservations: 0,
      deletedToolUses: 0,
      vacuumed: false,
      bytesBefore,
      bytesAfter: bytesBefore,
      reclaimedBytes: 0,
      ...(options.project ? { project: options.project } : {}),
    };
  }
  const db = openDatabaseSync(dbPath, false);
  if (!db) {
    return {
      deletedObservations: 0,
      deletedToolUses: 0,
      vacuumed: false,
      bytesBefore,
      bytesAfter: bytesBefore,
      reclaimedBytes: 0,
      ...(options.project ? { project: options.project } : {}),
    };
  }

  let deletedObservations = 0;
  let deletedToolUses = 0;
  let vacuumed = false;
  const nowMs = options.nowMs ?? Date.now();

  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const tables = listExistingTables(db);
    const obsTable = findObservationTable(db);
    const obsColumns = obsTable ? readColumnNames(db, obsTable) : [];
    const obsIdCol = findColumn(obsColumns, ["id", "observation_id", "memory_id"]);
    const obsProjectCol = findColumn(obsColumns, ["project", "project_name", "workspace"]);
    const toolUsesTable = findTableCaseInsensitive(tables, "tool_uses");
    const toolUsesColumns = toolUsesTable ? readColumnNames(db, toolUsesTable) : [];
    const targetProject = options.project?.trim();

    db.exec("BEGIN IMMEDIATE");
    try {
      if (targetProject) {
        if (obsTable && obsProjectCol) {
          deletedObservations += readChanges(
            db
              .prepare(
                `DELETE FROM ${quoteIdentifier(obsTable)} WHERE ${quoteIdentifier(obsProjectCol)} = ?`,
              )
              .run(targetProject),
          );
        }
        for (const extraTableName of ["session_summaries", "user_prompts"]) {
          const table = findTableCaseInsensitive(tables, extraTableName);
          if (!table) continue;
          const cols = readColumnNames(db, table);
          const projCol = findColumn(cols, ["project", "project_name"]);
          if (projCol) {
            db.prepare(
              `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(projCol)} = ?`,
            ).run(targetProject);
          }
        }
        if (toolUsesTable) {
          const projCol = findColumn(toolUsesColumns, ["project", "project_name"]);
          if (projCol) {
            deletedToolUses += readChanges(
              db
                .prepare(
                  `DELETE FROM ${quoteIdentifier(toolUsesTable)} WHERE ${quoteIdentifier(projCol)} = ?`,
                )
                .run(targetProject),
            );
          }
        }
      } else {
        const activityExpr = obsTable ? buildActivityEpochSql(obsColumns) : null;
        const retentionDays = options.observationRetentionDays ?? 0;
        if (obsTable && obsIdCol && activityExpr && retentionDays > 0) {
          const cutoffMs = nowMs - retentionDays * MS_PER_DAY;
          deletedObservations += readChanges(
            db
              .prepare(
                `DELETE FROM ${quoteIdentifier(obsTable)} WHERE ${activityExpr} > 0 AND ${activityExpr} < ?`,
              )
              .run(cutoffMs),
          );
        }
        const maxPerProject = options.maxObservationsPerProject ?? 0;
        if (obsTable && obsIdCol && maxPerProject > 0) {
          const qTable = quoteIdentifier(obsTable);
          const qId = quoteIdentifier(obsIdCol);
          const partitionSql = obsProjectCol
            ? `COALESCE(${quoteIdentifier(obsProjectCol)}, '')`
            : "''";
          const relevanceCol = findColumn(obsColumns, ["relevance_count"]);
          const occurrenceCol = findColumn(obsColumns, ["occurrence_count"]);
          const orderParts: string[] = [];
          if (activityExpr) orderParts.push(`${activityExpr} DESC`);
          if (relevanceCol) orderParts.push(`COALESCE(${quoteIdentifier(relevanceCol)}, 0) DESC`);
          if (occurrenceCol) orderParts.push(`COALESCE(${quoteIdentifier(occurrenceCol)}, 0) DESC`);
          orderParts.push(`${qId} DESC`);
          deletedObservations += readChanges(
            db
              .prepare(
                `DELETE FROM ${qTable} WHERE ${qId} IN (SELECT id FROM (SELECT ${qId} AS id, ROW_NUMBER() OVER (PARTITION BY ${partitionSql} ORDER BY ${orderParts.join(", ")}) AS rn FROM ${qTable}) WHERE rn > ?)`,
              )
              .run(maxPerProject),
          );
        }
        const toolUsesDays = options.toolUsesRetentionDays ?? 0;
        if (toolUsesTable && toolUsesDays > 0) {
          const createdEpochCol = findColumn(toolUsesColumns, [
            "created_at_epoch",
            "created_at_ms",
          ]);
          if (createdEpochCol) {
            const cutoffMs = nowMs - toolUsesDays * MS_PER_DAY;
            deletedToolUses += readChanges(
              db
                .prepare(
                  `DELETE FROM ${quoteIdentifier(toolUsesTable)} WHERE ${quoteIdentifier(createdEpochCol)} > 0 AND ${quoteIdentifier(createdEpochCol)} < ?`,
                )
                .run(cutoffMs),
            );
          }
        }
      }

      // 清理指向已删除 observation 的孤立关联表行（存在才删，兼容任意版本 schema）。
      if (obsTable && obsIdCol && (deletedObservations > 0 || Boolean(targetProject))) {
        const qObs = quoteIdentifier(obsTable);
        const qObsId = quoteIdentifier(obsIdCol);
        for (const relName of [
          "observation_files",
          "committed_observation_tool_uses",
          "observation_dedup_candidates",
        ]) {
          const relTable = findTableCaseInsensitive(tables, relName);
          if (!relTable) continue;
          const relCols = readColumnNames(db, relTable);
          const fkCol = findColumn(relCols, ["observation_id"]);
          if (fkCol) {
            db.exec(
              `DELETE FROM ${quoteIdentifier(relTable)} WHERE ${quoteIdentifier(fkCol)} IS NOT NULL AND ${quoteIdentifier(fkCol)} NOT IN (SELECT ${qObsId} FROM ${qObs})`,
            );
          }
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }

    const freelistRow = db.prepare("PRAGMA freelist_count").get() as
      | { freelist_count?: number }
      | undefined;
    const pageSizeRow = db.prepare("PRAGMA page_size").get() as { page_size?: number } | undefined;
    const freelistBytes =
      Number(freelistRow?.freelist_count ?? 0) * Number(pageSizeRow?.page_size ?? 4096);
    const threshold =
      options.autoVacuumFreelistThresholdBytes ?? DEFAULT_AUTO_VACUUM_FREELIST_THRESHOLD_BYTES;
    const shouldVacuum =
      options.forceVacuum === true ||
      Boolean(targetProject) ||
      deletedObservations > 0 ||
      deletedToolUses > 0 ||
      freelistBytes >= threshold;
    if (shouldVacuum) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.exec("VACUUM");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      vacuumed = true;
    }
  } finally {
    db.close();
  }

  const bytesAfter = await measureClaudeMemDatabaseSize(dbPath);
  return {
    deletedObservations,
    deletedToolUses,
    vacuumed,
    bytesBefore,
    bytesAfter,
    reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
    ...(options.project?.trim() ? { project: options.project.trim() } : {}),
  };
}
