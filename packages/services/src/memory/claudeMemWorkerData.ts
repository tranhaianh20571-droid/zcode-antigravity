import type { ClaudeMemObservation, ClaudeMemProjectSummary } from "@zcode/shared";
import { asNonEmptyString, asPositiveInteger, asRecord } from "./claudeMemCommandRuntime.js";

export function normalizeWorkerObservation(value: unknown): ClaudeMemObservation | null {
  const record = asRecord(value);
  if (!record) return null;
  const id = asNonEmptyString(record.id ?? record.observationId ?? record.memory_id) ?? "";
  if (!id) return null;
  const text =
    asNonEmptyString(record.text) ??
    asNonEmptyString(record.content) ??
    asNonEmptyString(record.narrative) ??
    asNonEmptyString(record.summary) ??
    "";
  return {
    ...record,
    id,
    text,
    content: text,
    ...(asNonEmptyString(record.project) ? { project: asNonEmptyString(record.project) } : {}),
    ...(asNonEmptyString(record.type) ? { type: asNonEmptyString(record.type) } : {}),
    ...(asNonEmptyString(record.title) ? { title: asNonEmptyString(record.title) } : {}),
    ...(asNonEmptyString(record.subtitle)
      ? { subtitle: asNonEmptyString(record.subtitle) }
      : {}),
    ...(asPositiveInteger(record.createdAt ?? record.created_at) !== undefined
      ? { createdAt: asPositiveInteger(record.createdAt ?? record.created_at) }
      : {}),
  };
}

export function normalizeProjectSummary(value: unknown): ClaudeMemProjectSummary | null {
  if (typeof value === "string") {
    const project = value.trim();
    return project ? { project, name: project, observationCount: 0 } : null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const project = asNonEmptyString(
    record.project ?? record.name ?? record.id ?? record.projectName,
  );
  if (!project) return null;
  return {
    project,
    name: project,
    observationCount:
      asPositiveInteger(
        record.observationCount ?? record.count ?? record.observations ?? record.total,
      ) ?? 0,
    ...(asPositiveInteger(record.updatedAt ?? record.updated_at) !== undefined
      ? { updatedAt: asPositiveInteger(record.updatedAt ?? record.updated_at) }
      : {}),
  };
}

export function extractObservationList(data: unknown): readonly unknown[] {
  if (Array.isArray(data)) return data;
  const record = asRecord(data);
  if (!record) return [];
  for (const key of ["observations", "memories", "results", "items", "data"]) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

export function extractTotal(data: unknown, fallbackLength: number): number {
  const record = asRecord(data);
  if (!record) return fallbackLength;
  for (const key of ["total", "count", "totalCount", "total_count"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
  }
  return fallbackLength;
}
