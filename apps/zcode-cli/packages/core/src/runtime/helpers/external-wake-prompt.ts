// 外部执行器（Antigravity）后台任务唤醒输入整形：
// 规范持久化的 <task-notification> 历史保持不变；只把发给外部 ACP 主会话的 prompt 文本
// 收敛为 [Subagent hand-back] 框架 + 有界 UTF-8 字节预算（默认 ≤ 8 KB），防止长报告灌爆上下文。
import { formatSubagentHandback } from "../../tool/handlers/agent.js";

/** 外部意图层单次唤醒续轮 prompt 的最大 UTF-8 字节数（8 KB）。 */
export const EXTERNAL_WORKER_WAKE_MAX_BYTES = 8192;

const TASK_NOTIFICATION_BLOCK_PATTERN = /<task-notification>[\s\S]*?<\/task-notification>/gu;
const SUMMARY_PREVIEW_MAX_CHARS = 240;

/**
 * 把 Zeno 后台任务通知批次文本转换为面向外部意图层的精简 [Subagent hand-back] 输入。
 * - 提取每条通知的 <task-id> / <status> / <summary> / <result>（并做 XML 反转义）；
 * - 报告正文统一走原生 `formatSubagentHandback` 框架与两格缩进，复用同一安全边界；
 * - 总 UTF-8 字节严格 ≤ maxBytes（默认 8192），多 Worker 合批时按均分预算截断单条报告。
 */
export function formatExternalBackgroundWakePrompt(
  input: string,
  maxBytes: number = EXTERNAL_WORKER_WAKE_MAX_BYTES,
): string {
  const budget = Math.max(256, Math.floor(maxBytes));
  const matches = input.match(TASK_NOTIFICATION_BLOCK_PATTERN);
  const blocks = matches && matches.length > 0 ? matches : [input];

  const headers = blocks.map((block, index) => {
    const taskId = extractTag(block, "task-id") || `worker-${index + 1}`;
    const status = extractTag(block, "status") || "unknown";
    const summary = extractTag(block, "summary");
    const summaryPreview = summary.slice(0, SUMMARY_PREVIEW_MAX_CHARS);
    return [
      `Background worker ${taskId} notification (status: ${status}). Do not poll zcode_worker_status for it; relay what matters to the user or dispatch follow-up work.`,
      summaryPreview ? `Summary: ${summaryPreview}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });
  const reports = blocks.map((block) => {
    const result = extractTag(block, "result");
    if (result.trim().length > 0) return result;
    const summary = extractTag(block, "summary");
    if (summary.trim().length > 0) return summary;
    return "(Worker completed without a text report.)";
  });

  const headersText = headers.join("\n\n");
  const fixedBytes = utf8ByteLength(headersText) + blocks.length * 48 + 64;
  const perReportBytes = Math.max(
    128,
    Math.floor((budget - fixedBytes) / Math.max(1, reports.length)),
  );
  const bodies = reports.map((report) =>
    formatSubagentHandback(truncateUtf8Bytes(report, perReportBytes)),
  );
  const sections = bodies.map((body, index) => `${headers[index]}\n${body}`);

  let combined = sections.join("\n\n");
  if (utf8ByteLength(combined) > budget) {
    // 多条 header 本身偏长时的兜底：按完整 section 逐个保留，避免把中间报告切在半句造成误解。
    const kept: string[] = [];
    let used = 0;
    for (const section of sections) {
      const size = utf8ByteLength(section) + (kept.length > 0 ? 2 : 0);
      if (used + size > budget) break;
      kept.push(section);
      used += size;
    }
    combined = kept.length > 0 ? kept.join("\n\n") : truncateUtf8Bytes(sections[0] ?? "", budget);
  }
  return utf8ByteLength(combined) <= budget ? combined : truncateUtf8Bytes(combined, budget);
}

function extractTag(block: string, tag: string): string {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "u").exec(block);
  const raw = match?.[1];
  return raw === undefined ? "" : unescapeXmlText(raw.trim());
}

// 只反转义 escapeXmlText 产出的 &lt; / &gt; / &amp;；&amp; 必须最后替换，避免把字面量 &amp;lt; 二次解码成 <。
function unescapeXmlText(value: string): string {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * 按 UTF-8 字节上限截断且绝不产生 U+FFFD 替换字符或孤立代理项：
 * 找到覆盖第 maxBytes 个字节的码点首字节，若该码点未完整落入预算则整体舍弃。
 */
export function truncateUtf8Text(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) return value;
  let leadIndex = maxBytes - 1;
  while (leadIndex > 0 && (bytes[leadIndex]! & 0xc0) === 0x80) {
    leadIndex -= 1;
  }
  const lead = bytes[leadIndex]!;
  const codePointBytes =
    lead < 0x80
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  const end = leadIndex + codePointBytes <= maxBytes ? leadIndex + codePointBytes : leadIndex;
  return bytes.subarray(0, end).toString("utf8");
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  return truncateUtf8Text(value, maxBytes);
}
