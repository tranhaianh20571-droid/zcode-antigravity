/** 官方套餐完整名 → 精简徽章文案（hover 仍展示原始完整名）；无名称时不渲染。 */
export function normalizeAntigravityPlanTierLabel(planTierName?: string): string | null {
  const trimmed = planTierName?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (/\bultra\b/u.test(lower)) return "Ultra";
  if (/\benterprise\b/u.test(lower)) return "Enterprise";
  if (/\bteam\b/u.test(lower)) return "Team";
  if (/\bpro\b/u.test(lower)) return "Pro";
  if (/\bfree\b/u.test(lower)) return "Free";
  return trimmed;
}

/** 配额组展示简写：`Gemini Models` → `Gemini`，`Claude and GPT models` → `Claude / GPT`，其余原样。 */
export function shortAntigravityQuotaGroupName(name: string): string {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (/^gemini(?:\s+models?)?$/u.test(lower)) return "Gemini";
  if (lower.includes("claude") && (lower.includes("gpt") || lower.includes("openai"))) {
    return "Claude / GPT";
  }
  return trimmed;
}

/**
 * 将 `resetsAt`（ISO 时间戳）格式化为紧凑相对倒计时（`23m`、`4h 20m`、`4d 14h`）。
 * 无重置时间或非法时间返回 `null`，由调用方决定是否省略。
 */
export function formatAntigravityQuotaResetCountdown(
  resetsAt: string | undefined,
  nowMs: number,
): string | null {
  if (!resetsAt) return null;
  const resetMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const remainingMs = resetMs - nowMs;
  if (remainingMs <= 0) return "0m";
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) return "<1m";
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

/**
 * 将配额检查的 ISO 时间戳格式化为当前时区与语言的可读本地时间（同一天显示 HH:mm:ss，跨天附带月/日）。
 * 避免直接把原始 UTC ISO 串（如 `2026-12-24T03:30:38.535Z`）暴露给用户。
 */
export function formatAntigravityQuotaCheckedAt(
  checkedAt: string,
  locale?: string,
  nowMs: number = Date.now(),
): string {
  const parsedMs = Date.parse(checkedAt);
  if (!Number.isFinite(parsedMs)) return checkedAt;
  const date = new Date(parsedMs);
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  try {
    return new Intl.DateTimeFormat(
      locale || undefined,
      sameDay
        ? { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }
        : { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false },
    ).format(date);
  } catch {
    return date.toLocaleTimeString();
  }
}
