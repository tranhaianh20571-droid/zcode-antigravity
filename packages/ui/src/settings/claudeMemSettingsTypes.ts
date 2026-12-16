import type { ClaudeMemObservation } from "@zcode/shared";

export const CLAUDE_MEM_MEMORY_PAGE_SIZE = 20;

export interface ClaudeMemModelOption {
  readonly providerId: string;
  readonly modelId: string;
  readonly providerLabel?: string;
  readonly modelLabel?: string;
  readonly label?: string;
  readonly providerName?: string;
  readonly modelName?: string;
}

export interface ClaudeMemModelSelection {
  readonly providerId: string;
  readonly modelId: string;
}

export function encodeClaudeMemModelValue(selection: ClaudeMemModelSelection): string {
  return `${selection.providerId}::${selection.modelId}`;
}

export function decodeClaudeMemModelValue(
  value: string | null | undefined,
): ClaudeMemModelSelection | null {
  if (!value) return null;
  const separator = value.indexOf("::");
  if (separator <= 0) return null;
  const providerId = value.slice(0, separator).trim();
  const modelId = value.slice(separator + 2).trim();
  if (!providerId || !modelId) return null;
  return { providerId, modelId };
}

export function getClaudeMemModelOptionValue(option: ClaudeMemModelOption): string {
  return encodeClaudeMemModelValue(option);
}

export function getClaudeMemModelOptionLabel(option: ClaudeMemModelOption): string {
  const provider = option.providerLabel ?? option.providerName ?? option.providerId;
  const model = option.modelLabel ?? option.modelName ?? option.modelId;
  return `${provider} / ${model}`;
}

export function readClaudeMemErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatClaudeMemObservationTime(timestamp: number | undefined): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "";
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return "";
  }
}

export function claudeMemObservationPreview(observation: ClaudeMemObservation): string {
  const text = observation.text ?? observation.content ?? observation.subtitle ?? "";
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= 140) return normalized;
  return `${normalized.slice(0, 137)}…`;
}
