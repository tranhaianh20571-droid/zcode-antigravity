import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface AgentSessionEventCounts {
  [sessionEventType: string]: number;
}

function readWorkerAgentLogDir(): string {
  const logDir = process.env.ZCODE_LOG_DIR;
  if (!logDir) throw new Error("缺少 worker 日志目录 ZCODE_LOG_DIR");
  return logDir;
}

async function readWorkerAgentLogLines(): Promise<string[]> {
  const logDir = readWorkerAgentLogDir();
  const lines: string[] = [];
  for (const file of (await readdir(logDir)).filter((name) => name.endsWith(".jsonl"))) {
    let content: string;
    try {
      content = await readFile(join(logDir, file), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    // 日志按行追加；只解析已完整写入的行，避免读取正在写入的末行。
    lines.push(...content.split("\n").slice(0, -1));
  }
  return lines;
}

/** 只读 worker 专属 agent 日志，核对真实运行记录中的会话事件。 */
export async function readAgentSessionEventCounts(
  sessionId: string,
): Promise<AgentSessionEventCounts> {
  const counts: AgentSessionEventCounts = {};
  for (const line of await readWorkerAgentLogLines()) {
    if (!line.includes('"event_store.appended"')) continue;
    const record = JSON.parse(line) as {
      event?: string;
      sessionId?: string;
      context?: { sessionEventType?: string };
    };
    if (record.event !== "event_store.appended" || record.sessionId !== sessionId) continue;
    const type = record.context?.sessionEventType;
    if (type) counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
}

export async function waitForAgentSessionEventCounts(
  sessionId: string,
  predicate: (counts: AgentSessionEventCounts) => boolean,
  timeoutMsg: string,
  timeout = 30000,
): Promise<AgentSessionEventCounts> {
  let latest: AgentSessionEventCounts = {};
  try {
    await browser.waitUntil(
      async () => {
        latest = await readAgentSessionEventCounts(sessionId);
        return predicate(latest);
      },
      { timeout, timeoutMsg },
    );
  } catch (error) {
    latest = await readAgentSessionEventCounts(sessionId).catch(() => latest);
    throw new Error(`${timeoutMsg}; latest=${JSON.stringify(latest)}`, { cause: error });
  }
  return latest;
}

/** 统计 worker agent 日志中指定结构化事件（如幂等重复决议的 interaction_already_resolved）。 */
export async function countAgentSessionLogEvents(
  sessionId: string,
  event: string,
): Promise<number> {
  let count = 0;
  for (const line of await readWorkerAgentLogLines()) {
    if (!line.includes(`"event":${JSON.stringify(event)}`)) continue;
    let record: { event?: string; sessionId?: string };
    try {
      record = JSON.parse(line) as { event?: string; sessionId?: string };
    } catch {
      continue;
    }
    if (record.event === event && record.sessionId === sessionId) count += 1;
  }
  return count;
}

export async function waitForAgentSessionLogEvent(
  sessionId: string,
  event: string,
  minimumCount: number,
  timeoutMsg: string,
  timeout = 30000,
): Promise<number> {
  let latest = 0;
  try {
    await browser.waitUntil(
      async () => {
        latest = await countAgentSessionLogEvents(sessionId, event);
        return latest >= minimumCount;
      },
      { timeout, timeoutMsg },
    );
  } catch (error) {
    latest = await countAgentSessionLogEvents(sessionId, event).catch(() => latest);
    throw new Error(`${timeoutMsg}; latest=${latest}`, { cause: error });
  }
  return latest;
}
