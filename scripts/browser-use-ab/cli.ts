// Browser Use A/B 基准入口（docs/browser-use/2026-12-20-browser-use-ab-benchmark-spec.md §3）。
// 用法：pnpm exec tsx scripts/browser-use-ab/cli.ts --model <provider/model> [--runs 3] [--out <dir>]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { measureHostPreload } from "./preload.ts";
import { buildBenchmarkReport, renderMarkdown } from "./report.ts";
import { runBenchmark } from "./runner.ts";
import { listTaskIds, startTaskFixtureServer, TASKS, TASK_BY_ID } from "./tasks.ts";
import {
  BROWSER_USE_PROFILES,
  type BrowserUseProfileName,
  type ExtensionTaskResult,
  type PreloadProbeResult,
  type RunRecord,
  type TaskDefinition,
} from "./types.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const DEFAULT_CLI_PATH = join(REPO_ROOT, "apps/zcode-cli/packages/cli/dist/zcode.cjs");
const HELP = `Usage:
  pnpm exec tsx scripts/browser-use-ab/cli.ts --model <provider/model> [options]
  pnpm exec tsx scripts/browser-use-ab/cli.ts --list-tasks

Options:
  --model <provider/model>      Pinned model (required unless --list-tasks)
  --profiles <list>             baseline,compact (default: baseline,compact)
  --tasks <list>                t1,t2,... (default: t1..t9)
  --runs <n>                    Runs per task per profile (default: 3, 1-10)
  --out <dir>                   Report output directory (default: tmp)
  --cli <path>                  Built CLI entry (default: apps/zcode-cli/packages/cli/dist/zcode.cjs)
  --provider-config <path>      Personal provider config for isolated runs (default: ~/.zcode/v2/provider_config.json)
  --browser-executable <path>   Passed through to --browser-executable
  --timeout-ms <ms>             Per-run timeout (default: 180000)
  --preload-samples <n>         Host preload probe samples (default: 5)
  --no-preload-probe            Skip host preload probe (hostPreloadMs reported as unavailable)
  --resume <jsonl>              Resume from a previous records.jsonl; skip completed runs
  --extension-result <json>     Merge T10 extension task result file into the report
  --mock                        Label report as mock/deterministic provider (plumbing self-test only)
  --keep-runs                   Keep isolated run directories (debug)
  --list-tasks                  List T1-T9 task ids and exit
`;

function parsePositiveInt(
  name: string,
  value: string | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be an integer between 1 and ${max} (received: ${value}).`);
  }
  return parsed;
}

function parseList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

async function fileSha256(path: string): Promise<string | undefined> {
  try {
    const content = await readFile(path);
    return createHash("sha256").update(content).digest("hex");
  } catch {
    return undefined;
  }
}

function readGitHead(): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      model: { type: "string" },
      profiles: { type: "string" },
      tasks: { type: "string" },
      runs: { type: "string" },
      out: { type: "string" },
      cli: { type: "string" },
      "provider-config": { type: "string" },
      "browser-executable": { type: "string" },
      "timeout-ms": { type: "string" },
      "preload-samples": { type: "string" },
      "no-preload-probe": { type: "boolean" },
      resume: { type: "string" },
      "extension-result": { type: "string" },
      mock: { type: "boolean" },
      "keep-runs": { type: "boolean" },
      "list-tasks": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (values["list-tasks"]) {
    for (const task of TASKS) {
      process.stdout.write(
        `${task.code}\t${task.id}\t${task.critical ? "critical" : "normal"}\t${task.title}\t${task.description}\n`,
      );
    }
    return;
  }
  const model = values.model?.trim();
  if (!model) throw new Error(`--model <provider/model> is required.\n\n${HELP}`);

  const requestedProfiles = parseList(values.profiles) ?? [...BROWSER_USE_PROFILES];
  for (const profile of requestedProfiles) {
    if (!(BROWSER_USE_PROFILES as readonly string[]).includes(profile)) {
      throw new Error(`Unknown profile: ${profile}. Supported: ${BROWSER_USE_PROFILES.join(", ")}`);
    }
  }
  const profiles = requestedProfiles as BrowserUseProfileName[];
  const requestedTasks = parseList(values.tasks);
  let tasks: TaskDefinition[];
  if (requestedTasks && requestedTasks.length > 0) {
    tasks = requestedTasks.map((id) => {
      const task = TASK_BY_ID.get(id);
      if (!task) throw new Error(`Unknown task: ${id}. Available: ${listTaskIds().join(", ")}`);
      return task;
    });
  } else {
    tasks = [...TASKS];
  }
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) {
    throw new Error("Duplicate task ids in --tasks.");
  }
  const runs = parsePositiveInt("--runs", values.runs, 3, 10);
  const preloadSamples = parsePositiveInt("--preload-samples", values["preload-samples"], 5, 20);
  const timeoutMs = parsePositiveInt("--timeout-ms", values["timeout-ms"], 180_000, 1_800_000);

  const cliPath = resolve(values.cli ?? DEFAULT_CLI_PATH);
  if (!existsSync(cliPath)) {
    throw new Error(
      `Built CLI entry not found at ${cliPath}. Run \`pnpm --filter @zcode/cli build\` first or pass --cli.`,
    );
  }
  let providerConfigPath: string | undefined;
  if (values["provider-config"]) {
    providerConfigPath = resolve(values["provider-config"]);
    if (!existsSync(providerConfigPath)) {
      throw new Error(`Provider config not found: ${providerConfigPath}`);
    }
  } else {
    const defaultConfig = join(homedir(), ".zcode", "v2", "provider_config.json");
    if (existsSync(defaultConfig)) providerConfigPath = defaultConfig;
    else
      process.stderr.write(
        `[ab] warning: no personal provider config found at ${defaultConfig}; pass --provider-config\n`,
      );
  }

  let extensionTask: ExtensionTaskResult | undefined;
  if (values["extension-result"]) {
    const raw = JSON.parse(await readFile(resolve(values["extension-result"]), "utf8")) as unknown;
    if (!raw || typeof raw !== "object")
      throw new Error("--extension-result must contain a JSON object");
    extensionTask = raw as ExtensionTaskResult;
  }

  let completedRecords: RunRecord[] = [];
  if (values.resume) {
    const resumePath = resolve(values.resume);
    const raw = await readFile(resumePath, "utf8");
    const seen = new Set<string>();
    completedRecords = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as RunRecord)
      // 同一路径既作 resume 源又作 append 目标时，上一轮续跑会追加重复键；后者覆盖前者。
      .filter((record) => {
        const key = `${record.taskId}|${record.profile}|${record.runIndex}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    process.stderr.write(
      `[ab] resume: ${completedRecords.length} completed runs from ${resumePath}\n`,
    );
  }

  const startedAt = new Date().toISOString();
  const preloadProbe: PreloadProbeResult = values["no-preload-probe"]
    ? { status: "unavailable", samples: [], error: "disabled by --no-preload-probe" }
    : await measureHostPreload({ repoRoot: REPO_ROOT, samples: preloadSamples });
  if (preloadProbe.status !== "ready") {
    process.stderr.write(
      `[ab] host preload probe ${preloadProbe.status}: ${preloadProbe.error ?? ""}\n`,
    );
  }

  const outDir = resolve(values.out ?? join(tmpdir(), `zcode-browser-use-ab-${Date.now()}`));
  await mkdir(outDir, { recursive: true });
  const recordsPath = join(outDir, "records.jsonl");
  const keyOf = (r: RunRecord) => `${r.taskId}|${r.profile}|${r.runIndex}`;
  const completedKeys = new Set(completedRecords.map(keyOf));
  const records: RunRecord[] = [...completedRecords];
  if (completedRecords.length > 0) {
    process.stderr.write(
      `[ab] resuming: ${completedRecords.length} records already in ${recordsPath}\n`,
    );
  }

  const fixture = await startTaskFixtureServer();
  try {
    await runBenchmark({
      cliPath,
      model,
      profiles,
      tasks,
      runs,
      fixture,
      ...(providerConfigPath ? { providerConfigPath } : {}),
      ...(values["browser-executable"] ? { browserExecutable: values["browser-executable"] } : {}),
      timeoutMs,
      ...(values["keep-runs"] ? { keepRuns: true } : {}),
      preloadProbe,
      onProgress: (message) => process.stderr.write(`${message}\n`),
      ...(completedKeys.size > 0
        ? {
            skipRun: (taskId: string, profile: BrowserUseProfileName, runIndex: number) =>
              completedKeys.has(`${taskId}|${profile}|${runIndex}`),
          }
        : {}),
      onRun: (record) => {
        records.push(record);
        completedKeys.add(keyOf(record));
        // 每场结算即同步追加，后台进程被时限终止时也能从 records.jsonl 续跑。
        appendFileSync(recordsPath, `${JSON.stringify(record)}\n`, "utf8");
      },
    });
  } finally {
    await fixture.close();
  }

  const finishedAt = new Date().toISOString();
  const selectedTaskIds = new Set(tasks.map((task) => task.id));
  const skipped = TASKS.filter((task) => !selectedTaskIds.has(task.id)).map((task) => ({
    code: task.code,
    title: task.title,
    reason: "not selected in --tasks",
  }));
  for (const profile of BROWSER_USE_PROFILES) {
    if (!profiles.includes(profile)) {
      skipped.push({
        code: `PROFILE-${profile}`,
        title: `profile ${profile}`,
        reason: "not selected in --profiles (gates INCONCLUSIVE)",
      });
    }
  }

  const gitHead = readGitHead();
  const report = buildBenchmarkReport({
    environment: {
      platform: `${process.platform}/${process.arch}`,
      node: process.version,
      cliPath,
      cliSha256: await fileSha256(cliPath),
      ...(gitHead ? { gitHead } : {}),
      realModel: values.mock !== true,
      model,
      runsPerTask: runs,
      profiles,
      tasks: tasks.map((task) => task.code),
      startedAt,
      finishedAt,
    },
    preloadProbe,
    records,
    tasks,
    profiles,
    skipped,
    ...(extensionTask ? { extensionTask } : {}),
  });
  const markdown = renderMarkdown(report);
  const jsonPath = join(outDir, "report.json");
  const mdPath = join(outDir, "report.md");
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(mdPath, markdown, "utf8");
  process.stdout.write(markdown);
  process.stdout.write(`\nReport written:\n- ${mdPath}\n- ${jsonPath}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`[ab] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
