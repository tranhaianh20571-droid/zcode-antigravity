import { access } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type {
  ClaudeMemObservation,
  ClaudeMemProjectSummary,
  ClaudeMemSearchInput,
  ClaudeMemSearchResult,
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

function findColumn(
  columns: readonly string[],
  candidates: readonly string[],
): string | undefined {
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
    ...(toOptionalString(read(projectCol))
      ? { project: toOptionalString(read(projectCol)) }
      : {}),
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
          if (timestamp !== undefined && (entry.updatedAt === undefined || timestamp > entry.updatedAt)) {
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
        return (
          selectAllObservationsSync(db).find((observation) => observation.id === key) ?? null
        );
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
