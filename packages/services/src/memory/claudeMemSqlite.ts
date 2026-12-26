import { access, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type {
  ClaudeMemObservation,
  ClaudeMemObservationLookupOptions,
  ClaudeMemProjectSummary,
  ClaudeMemRecordKind,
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

const SELF_CHECK_PROJECT = "__zeno_self_check__";
const SUMMARY_TEXT_FIELDS = ["request", "investigated", "learned", "completed", "next_steps"] as const;

/** 读取某张表的所有行（`SELECT *` 保持原始列键，供动态列探测归一化；表不存在或查询失败返回 null）。 */
function selectRowsIfTableExists(
  db: DatabaseSync,
  tableName: string,
): { readonly table: string; readonly columns: readonly string[]; readonly rows: Record<string, unknown>[] } | null {
  const tables = listExistingTables(db);
  const table = findTableCaseInsensitive(tables, tableName);
  if (!table) return null;
  const columns = readColumnNames(db, table);
  if (columns.length === 0) return null;
  try {
    const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(table)}`).all() as unknown[];
    return {
      table,
      columns,
      rows: rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object"),
    };
  } catch {
    return null;
  }
}

function readRowString(row: Record<string, unknown>, column: string | undefined): string | undefined {
  return column ? toOptionalString(row[column]) : undefined;
}

function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const line = text
    .split(/\r?\n/gu)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return undefined;
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/**
 * user_prompts → 统一 ClaudeMemObservation（recordKind: "prompt", type: "prompt"）。
 * 文本优先取 prompt_text/prompt/text，标题取摘要首行。
 */
function normalizePromptRow(
  row: Record<string, unknown>,
  columns: readonly string[],
): ClaudeMemObservation | null {
  const idCol = findColumn(columns, ["id", "prompt_id", "rowid"]);
  const rawId = readRowString(row, idCol) ?? (row.rowid !== undefined ? String(row.rowid) : undefined);
  if (!rawId) return null;
  const projectCol = findColumn(columns, ["project", "project_name", "workspace"]);
  const textCol = findColumn(columns, ["prompt_text", "prompt", "text", "content"]);
  const titleCol = findColumn(columns, ["title", "subject"]);
  const createdCol = findColumn(columns, ["created_at", "created_at_epoch", "createdAt", "timestamp"]);
  const text = readRowString(row, textCol) ?? "";
  const title = readRowString(row, titleCol) ?? firstNonEmptyLine(text) ?? `Prompt #${rawId}`;
  const createdAt = toTimestampMs(createdCol ? row[createdCol] : undefined);
  return {
    ...row,
    id: rawId,
    recordKind: "prompt",
    type: "prompt",
    ...(readRowString(row, projectCol) ? { project: readRowString(row, projectCol) } : {}),
    title,
    text,
    content: text,
    ...(createdAt !== undefined ? { createdAt } : {}),
  } as ClaudeMemObservation;
}

/**
 * session_summaries → 统一 ClaudeMemObservation（recordKind: "summary", type: "summary"）。
 * 标题取 request 或摘要首行；正文按可读段落拼接 request/investigated/learned/completed/next_steps。
 */
function normalizeSummaryRow(
  row: Record<string, unknown>,
  columns: readonly string[],
): ClaudeMemObservation | null {
  const idCol = findColumn(columns, ["id", "summary_id", "rowid"]);
  const rawId = readRowString(row, idCol) ?? (row.rowid !== undefined ? String(row.rowid) : undefined);
  if (!rawId) return null;
  const projectCol = findColumn(columns, ["project", "project_name", "workspace"]);
  const requestCol = findColumn(columns, ["request"]);
  const summaryCol = findColumn(columns, ["summary", "text", "content", "body"]);
  const createdCol = findColumn(columns, ["created_at", "created_at_epoch", "createdAt", "timestamp"]);
  const parts: string[] = [];
  for (const key of SUMMARY_TEXT_FIELDS) {
    const col = findColumn(columns, [key]);
    const value = readRowString(row, col);
    if (value && !parts.some((part) => part.endsWith(value))) {
      parts.push(value);
    }
  }
  const fallbackText = readRowString(row, summaryCol);
  if (parts.length === 0 && fallbackText) parts.push(fallbackText);
  const text = parts.join("\n\n");
  const requestText = readRowString(row, requestCol);
  const title = firstNonEmptyLine(requestText) ?? firstNonEmptyLine(fallbackText) ?? `Summary #${rawId}`;
  const createdAt = toTimestampMs(createdCol ? row[createdCol] : undefined);
  return {
    ...row,
    id: rawId,
    recordKind: "summary",
    type: "summary",
    ...(readRowString(row, projectCol) ? { project: readRowString(row, projectCol) } : {}),
    title,
    text,
    content: text,
    ...(createdAt !== undefined ? { createdAt } : {}),
  } as ClaudeMemObservation;
}

/** 读取统一三表全部记录（observations 归一 recordKind/type，prompt 与 summary 各归各表）。 */
function selectAllUnifiedRecordsSync(db: DatabaseSync): ClaudeMemObservation[] {
  const records: ClaudeMemObservation[] = [];
  const obsTable = findObservationTable(db);
  const obsColumns = obsTable ? readColumnNames(db, obsTable) : [];
  if (obsTable && obsColumns.length > 0) {
    try {
      const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(obsTable)}`).all() as unknown[];
      const observationRecords = rows
        .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
        .map((row) => normalizeRow(row, obsColumns));
      const normalized = observationRecords.map((observation) => ({
        ...observation,
        recordKind: "observation" as const,
        type: observation.type ?? "observation",
      }));
      records.push(...normalized);
    } catch {
      // ignore observations read failure
    }
  }
  const prompts = selectRowsIfTableExists(db, "user_prompts");
  if (prompts) {
    for (const row of prompts.rows) {
      const record = normalizePromptRow(row, prompts.columns);
      if (record) records.push(record);
    }
  }
  const summaries = selectRowsIfTableExists(db, "session_summaries");
  if (summaries) {
    for (const row of summaries.rows) {
      const record = normalizeSummaryRow(row, summaries.columns);
      if (record) records.push(record);
    }
  }
  return records;
}

function readRecordKind(options?: ClaudeMemObservationLookupOptions): ClaudeMemRecordKind {
  return options?.recordKind ?? "observation";
}

function compareUnifiedRecordDesc(left: ClaudeMemObservation, right: ClaudeMemObservation): number {
  const leftTime = left.createdAt ?? left.updatedAt ?? 0;
  const rightTime = right.createdAt ?? right.updatedAt ?? 0;
  if (leftTime !== rightTime) return rightTime - leftTime;
  const kindOrder: Record<ClaudeMemRecordKind, number> = { observation: 0, prompt: 1, summary: 2 };
  const kindDiff = (kindOrder[left.recordKind ?? "observation"] ?? 0) - (kindOrder[right.recordKind ?? "observation"] ?? 0);
  if (kindDiff !== 0) return kindDiff;
  const leftId = Number(left.id);
  const rightId = Number(right.id);
  if (Number.isFinite(leftId) && Number.isFinite(rightId) && leftId !== rightId) {
    return rightId - leftId;
  }
  return right.id.localeCompare(left.id);
}

function filterUnifiedRecords(
  records: readonly ClaudeMemObservation[],
  input: { readonly project?: string; readonly query?: string },
): ClaudeMemObservation[] {
  const query = input.query?.trim().toLocaleLowerCase();
  const project = input.project?.trim().toLocaleLowerCase();
  return records
    .filter((record) => {
      if (project && (record.project ?? "").trim().toLocaleLowerCase() !== project) {
        return false;
      }
      if (!query) return true;
      const haystack = [
        record.title,
        record.subtitle,
        record.text,
        record.content,
        record.narrative,
        record.facts,
        record.concepts,
        record.project,
        record.type,
      ]
        .filter((value): value is string => typeof value === "string")
        .join("\n")
        .toLocaleLowerCase();
      return haystack.includes(query);
    })
    .sort(compareUnifiedRecordDesc);
}

function matchesSelectedType(record: ClaudeMemObservation, selectedType: string | undefined): boolean {
  const normalized = selectedType?.trim().toLocaleLowerCase();
  if (!normalized || normalized === "all") return true;
  const recordKind = record.recordKind ?? "observation";
  if (normalized === "prompt" || normalized === "summary" || normalized === "observation") {
    return recordKind === normalized;
  }
  return recordKind === "observation" && (record.type ?? "").trim().toLocaleLowerCase() === normalized;
}

function buildTypeCounts(records: readonly ClaudeMemObservation[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    const key = record.recordKind === "prompt" ? "prompt" : record.recordKind === "summary" ? "summary" : (record.type?.trim() || "observation");
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** 聚合某张表按 project 的条数与最近活跃时间；排除自检探针项目。 */
function collectProjectStatsFromTable(
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
  target: Map<string, { observationCount: number; promptCount: number; summaryCount: number; updatedAt?: number }>,
  kind: ClaudeMemRecordKind,
): void {
  const projectCol = findColumn(columns, ["project", "project_name", "workspace"]);
  if (!projectCol) return;
  const createdCol = findColumn(columns, ["created_at", "created_at_epoch", "createdAt", "timestamp"]);
  const updatedCol = findColumn(columns, ["updated_at", "updatedAt"]);
  for (const row of rows) {
    const project = toOptionalString(row[projectCol]);
    if (!project || project === SELF_CHECK_PROJECT) continue;
    const entry = target.get(project) ?? { observationCount: 0, promptCount: 0, summaryCount: 0 };
    if (kind === "observation") entry.observationCount += 1;
    else if (kind === "prompt") entry.promptCount += 1;
    else entry.summaryCount += 1;
    const timestamp =
      toTimestampMs(updatedCol ? row[updatedCol] : undefined) ??
      toTimestampMs(createdCol ? row[createdCol] : undefined);
    if (timestamp !== undefined && (entry.updatedAt === undefined || timestamp > entry.updatedAt)) {
      entry.updatedAt = timestamp;
    }
    target.set(project, entry);
  }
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


/**
 * 删除单条 prompt/summary 后的既有规则关联清理（存在才删，兼容任意 schema）。
 * 仅清理非 observation 记录自己的关联，不触碰其他表。
 */
async function cleanupPromptOrSummaryRelations(
  db: DatabaseSync,
  kind: "prompt" | "summary",
  id: string | number,
): Promise<void> {
  const tables = listExistingTables(db);
  const candidates =
    kind === "prompt"
      ? ["user_prompts_fts", "prompt_files", "prompt_embeddings"]
      : ["session_summaries_fts", "summary_files", "summary_embeddings"];
  for (const name of candidates) {
    const table = findTableCaseInsensitive(tables, name);
    if (!table) continue;
    const cols = readColumnNames(db, table);
    const idCol = findColumn(cols, ["id", "rowid"]);
    if (!idCol || findColumn(cols, ["content", "text", "body"])) continue;
    try {
      db.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(idCol)} = ?`).run(
        id as never,
      );
    } catch {
      // ignore relation cleanup failure
    }
  }
}

export interface ClaudeMemSqliteReader {
  listProjects(): Promise<ClaudeMemProjectSummary[] | null>;
  searchObservations(input: ClaudeMemSearchInput): Promise<ClaudeMemSearchResult | null>;
  getObservation(
    id: string | number,
    options?: ClaudeMemObservationLookupOptions,
  ): Promise<ClaudeMemObservation | null>;
  countObservations(): Promise<number>;
  deleteObservation(id: string | number, options?: ClaudeMemObservationLookupOptions): Promise<boolean>;
}

export function createClaudeMemSqliteReader(dbPath: string): ClaudeMemSqliteReader {
  return {
    async listProjects() {
      if (!(await fileExists(dbPath))) return null;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return null;
      try {
        // 修复原因：旧实现只读 observations 表，user_prompts / session_summaries 的条数被忽略；
        // 三表按实际 schema 动态列聚合，排除自检探针项目 __zeno_self_check__。
        const projects = new Map<
          string,
          { observationCount: number; promptCount: number; summaryCount: number; updatedAt?: number }
        >();
        const obsTable = findObservationTable(db);
        const obsColumns = obsTable ? readColumnNames(db, obsTable) : [];
        if (obsTable && obsColumns.length > 0) {
          try {
            const rows = db.prepare(`SELECT * FROM ${quoteIdentifier(obsTable)}`).all() as unknown[];
            const records = rows.filter(
              (row): row is Record<string, unknown> => Boolean(row) && typeof row === "object",
            );
            collectProjectStatsFromTable(records, obsColumns, projects, "observation");
          } catch {
            // ignore observations read failure
          }
        }
        const prompts = selectRowsIfTableExists(db, "user_prompts");
        if (prompts) collectProjectStatsFromTable(prompts.rows, prompts.columns, projects, "prompt");
        const summaries = selectRowsIfTableExists(db, "session_summaries");
        if (summaries) {
          collectProjectStatsFromTable(summaries.rows, summaries.columns, projects, "summary");
        }
        return [...projects.entries()]
          .map(([project, entry]) => ({
            project,
            name: project,
            observationCount: entry.observationCount,
            promptCount: entry.promptCount,
            summaryCount: entry.summaryCount,
            totalCount: entry.observationCount + entry.promptCount + entry.summaryCount,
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
        // 三表统一查询：先按 project + query 过滤并统计完整 typeCounts（不受选中 type 折叠），
        // 再按 type 过滤与分页。
        const unified = filterUnifiedRecords(selectAllUnifiedRecordsSync(db), input);
        const typeCounts = buildTypeCounts(unified);
        const allTypesTotal = unified.length;
        const filtered = unified.filter((record) => matchesSelectedType(record, input.type));
        const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
        const offset = Math.max(0, Math.floor(input.offset ?? 0));
        return {
          observations: filtered.slice(offset, offset + limit),
          total: filtered.length,
          limit,
          offset,
          typeCounts,
          allTypesTotal,
        };
      } finally {
        db.close();
      }
    },

    async getObservation(id, options) {
      if (!(await fileExists(dbPath))) return null;
      const db = openDatabaseSync(dbPath, true);
      if (!db) return null;
      try {
        const key = String(id);
        const kind = readRecordKind(options);
        if (kind !== "observation") {
          // 修复原因：prompt/summary 与 observations 存在数字主键撞号，必须按表精准读取。
          const tableName = kind === "prompt" ? "user_prompts" : "session_summaries";
          const table = selectRowsIfTableExists(db, tableName);
          if (!table) return null;
          for (const row of table.rows) {
            const record =
              kind === "prompt"
                ? normalizePromptRow(row, table.columns)
                : normalizeSummaryRow(row, table.columns);
            if (record && record.id === key) return record;
          }
          return null;
        }
        const observationRecords = selectAllUnifiedRecordsSync(db).filter(
          (record) => (record.recordKind ?? "observation") === "observation",
        );
        return observationRecords.find((record) => record.id === key) ?? null;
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

    async deleteObservation(id, options) {
      if (!(await fileExists(dbPath))) return false;
      const db = openDatabaseSync(dbPath, false);
      if (!db) return false;
      try {
        const kind = readRecordKind(options);
        // 修复原因：prompt/summary 只能删各自表，严禁发给 /api/observation/:id 或 observations 表误删同号主键观测。
        const table =
          kind === "prompt"
            ? findTableCaseInsensitive(listExistingTables(db), "user_prompts") ?? null
            : kind === "summary"
              ? findTableCaseInsensitive(listExistingTables(db), "session_summaries") ?? null
              : findObservationTable(db);
        if (!table) return false;
        const columns = readColumnNames(db, table);
        const idCandidates =
          kind === "prompt"
            ? ["id", "prompt_id", "rowid"]
            : kind === "summary"
              ? ["id", "summary_id", "rowid"]
              : ["id", "observation_id", "memory_id", "rowid"];
        const idCol = findColumn(columns, idCandidates);
        if (!idCol) return false;
        try {
          const result = db
            .prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(idCol)} = ?`)
            .run(id as never);
          if (readChanges(result) > 0) {
            if (kind !== "observation") await cleanupPromptOrSummaryRelations(db, kind, id);
            return true;
          }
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
            const deleted = readChanges(result) > 0;
            if (deleted && kind !== "observation") await cleanupPromptOrSummaryRelations(db, kind, id);
            return deleted;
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
  let deletedPrompts = 0;
  let deletedSummaries = 0;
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
            const changes = readChanges(
              db
                .prepare(
                  `DELETE FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(projCol)} = ?`,
                )
                .run(targetProject),
            );
            if (extraTableName === "session_summaries") deletedSummaries += changes;
            else deletedPrompts += changes;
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
    ...(options.project?.trim()
      ? { deletedPrompts, deletedSummaries }
      : {}),
    deletedToolUses,
    vacuumed,
    bytesBefore,
    bytesAfter,
    reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
    ...(options.project?.trim() ? { project: options.project.trim() } : {}),
  };
}
