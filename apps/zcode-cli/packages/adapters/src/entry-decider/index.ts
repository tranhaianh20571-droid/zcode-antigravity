// ============================================================
// Entry Decider HTTP Adapter - protocol-agnostic remote decision port
// ============================================================

import type {
  EntryDeciderFacts,
  EntryDeciderOutput,
  EntryDeciderPort,
  EntryDeciderRequest,
  EntryDeciderWorkerSnapshot,
  HttpClientPort,
  HttpClientRequest,
  HttpClientResponse,
} from "@zcode/contracts";
import { DEFAULT_ENTRY_DECIDER_TIMEOUT_MS } from "@zcode/shared";

/**
 * Ticket 05 Pass 5A-2：入口 Decider HTTP 适配器。
 *
 * 默认使用 Decisions v1 的 state、questions 和 answers 字典。
 * 显式提供 requestShape 时使用自定义题目列表协议。
 * 凭据只经 Provider 配置解析器读取并写入请求头；API key 永不写入请求体或日志。
 */

export interface EntryDeciderProviderEndpoint {
  baseUrl: string;
  apiKey?: string;
  headers?: Readonly<Record<string, string>>;
}

export type EntryDeciderProviderResolver = (
  providerId: string,
) => EntryDeciderProviderEndpoint | undefined;

export interface EntryDeciderRequestShape {
  modelField?: string;
  questionsField?: string;
  questionIdField?: string;
  choiceField?: string;
  criteriaField?: string;
  instructionsField?: string;
  targetQuestionId?: string;
  intentQuestionId?: string;
  mainOption?: string;
  workerOptionPrefix?: string;
}

export interface EntryDeciderResponseShape {
  questionsPath?: string;
  questionIdField?: string;
  probabilitiesField?: string;
  optionField?: string;
  probabilityField?: string;
  rationalePath?: string;
}

export interface HttpEntryDeciderAdapterOptions {
  httpClient: HttpClientPort;
  resolveProvider: EntryDeciderProviderResolver;
  endpointPath?: string;
  timeoutMs?: number;
  requestShape?: EntryDeciderRequestShape;
  responseShape?: EntryDeciderResponseShape;
  maxUserTextChars?: number;
  maxWorkerDescriptionChars?: number;
  maxResponseBytes?: number;
}

const DEFAULT_ENDPOINT_PATH = "/api/v1/decisions";
const DEFAULT_MAX_USER_TEXT_CHARS = 2_000;
const DEFAULT_MAX_WORKER_DESCRIPTION_CHARS = 160;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

const DEFAULT_REQUEST_SHAPE: Required<EntryDeciderRequestShape> = {
  modelField: "model",
  questionsField: "questions",
  questionIdField: "id",
  choiceField: "choice",
  criteriaField: "criteria",
  instructionsField: "instructions",
  targetQuestionId: "target",
  intentQuestionId: "intent",
  mainOption: "main",
  workerOptionPrefix: "worker:",
};

const DEFAULT_RESPONSE_SHAPE: Required<EntryDeciderResponseShape> = {
  questionsPath: "questions",
  questionIdField: "id",
  probabilitiesField: "probabilities",
  optionField: "option",
  probabilityField: "probability",
  rationalePath: "rationale",
};

const INTENT_OPTIONS = ["reference", "execute", "correction"] as const;

export class HttpEntryDeciderAdapter implements EntryDeciderPort {
  private readonly requestShape: Required<EntryDeciderRequestShape>;
  private readonly responseShape: Required<EntryDeciderResponseShape>;
  private readonly endpointPath: string;
  private readonly timeoutMs: number;
  private readonly maxUserTextChars: number;
  private readonly maxWorkerDescriptionChars: number;
  private readonly maxResponseBytes: number;

  constructor(private readonly options: HttpEntryDeciderAdapterOptions) {
    this.requestShape = { ...DEFAULT_REQUEST_SHAPE, ...options.requestShape };
    this.responseShape = { ...DEFAULT_RESPONSE_SHAPE, ...options.responseShape };
    this.endpointPath = options.endpointPath ?? DEFAULT_ENDPOINT_PATH;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ENTRY_DECIDER_TIMEOUT_MS;
    this.maxUserTextChars = options.maxUserTextChars ?? DEFAULT_MAX_USER_TEXT_CHARS;
    this.maxWorkerDescriptionChars =
      options.maxWorkerDescriptionChars ?? DEFAULT_MAX_WORKER_DESCRIPTION_CHARS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async decide(request: EntryDeciderRequest): Promise<EntryDeciderOutput | undefined> {
    try {
      if (request.signal?.aborted) return undefined;
      const endpoint = this.options.resolveProvider(request.providerId);
      if (!endpoint?.baseUrl.trim()) return undefined;
      const url = resolveEndpointUrl(endpoint.baseUrl, request.endpointPath ?? this.endpointPath);
      if (!url) return undefined;
      const timeoutMs = resolveTimeoutMs(request.timeoutMs, this.timeoutMs);
      const body = this.buildRequestBody(request);
      const controller = new AbortController();
      const response = await this.sendWithTimeout(
        {
          url,
          method: "POST",
          headers: buildRequestHeaders(endpoint),
          body: new TextEncoder().encode(JSON.stringify(body)),
          timeoutMs,
          maxResponseBytes: this.maxResponseBytes,
          redirect: "manual",
        },
        { controller, timeoutMs, externalSignal: request.signal },
      );
      if (!response || response.status < 200 || response.status >= 300) return undefined;
      const parsed = JSON.parse(new TextDecoder().decode(response.body)) as unknown;
      return this.parseResponse(parsed, request);
    } catch {
      // 适配器边界约定：无可用服务、超时、网络/映射异常一律 undefined，交调用方回落主模型。
      return undefined;
    }
  }

  private async sendWithTimeout(
    request: HttpClientRequest,
    options: {
      controller: AbortController;
      timeoutMs: number;
      externalSignal?: AbortSignal;
    },
  ): Promise<HttpClientResponse | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.externalSignal?.removeEventListener("abort", onExternalAbort);
    };
    const onExternalAbort = () => {
      options.controller.abort(options.externalSignal?.reason);
    };
    options.externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const timeoutPromise = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          options.controller.abort(new Error("entry decider timed out"));
          resolve(undefined);
        }, options.timeoutMs);
        timer.unref?.();
      });
      const requestPromise = this.options.httpClient
        .request(request, { signal: options.controller.signal })
        .then((response) => response)
        .catch(() => undefined);
      return await Promise.race([requestPromise, timeoutPromise]);
    } finally {
      cleanup();
    }
  }

  private buildRequestBody(request: EntryDeciderRequest): Record<string, unknown> {
    const shape = this.requestShape;
    const userText = clampText(request.userText, this.maxUserTextChars);
    const facts = request.facts;
    const workerOptions = facts.runningWorkers.map(
      (worker) => `${shape.workerOptionPrefix}${worker.agentId}`,
    );
    const targetOptions = [shape.mainOption, ...workerOptions];
    const targetInstructions = buildTargetInstructions(
      userText,
      facts,
      this.maxWorkerDescriptionChars,
    );
    // Decisions v1 用对象表达问题与选项，题目数组只适用于显式配置的其他端点。
    if (!this.options.requestShape) {
      return {
        model: request.model,
        state: targetInstructions,
        questions: {
          target: {
            type: "choice",
            instructions:
              "Select the intended recipient. Use main unless one running worker is clearly addressed.",
            criteria: {
              main: "Main assistant, questions, or unclear recipient",
              ...Object.fromEntries(
                workerOptions.map((option) => [option, "Instruction for " + option]),
              ),
            },
          },
          intent: {
            type: "choice",
            instructions: "Classify the user's intent.",
            criteria: {
              reference: "Explanation or reference only",
              execute: "Request for new work",
              correction: "Correction of work in progress",
            },
          },
          actionable: {
            type: "noul",
            instructions: "The user wants a running worker to take action now.",
          },
        },
      };
    }
    const intentInstructions = buildIntentInstructions(userText);
    const questions = [
      {
        [shape.questionIdField]: shape.targetQuestionId,
        [shape.choiceField]: targetOptions,
        [shape.criteriaField]:
          "Choose main when the message is for the main assistant or read-only context; choose a worker:<agentId> option only when the message is an execute or correction instruction for that running worker.",
        [shape.instructionsField]: targetInstructions,
      },
      {
        [shape.questionIdField]: shape.intentQuestionId,
        [shape.choiceField]: [...INTENT_OPTIONS],
        [shape.criteriaField]:
          "Classify the user's intent: reference asks for explanation/reference only, execute requests new work, correction corrects or redirects an ongoing worker.",
        [shape.instructionsField]: intentInstructions,
      },
    ];
    return {
      [shape.modelField]: request.model,
      [shape.questionsField]: questions,
    };
  }

  private parseResponse(
    raw: unknown,
    request: EntryDeciderRequest,
  ): EntryDeciderOutput | undefined {
    const shape = this.responseShape;
    const native = !this.options.requestShape && !this.options.responseShape;
    const questions = readQuestionResponses(
      raw,
      native ? { ...shape, questionsPath: "answers" } : shape,
    );
    if (!questions) return undefined;
    const targetId = this.requestShape.targetQuestionId;
    const intentId = this.requestShape.intentQuestionId;
    const targetQuestion = questions.get(targetId);
    const intentQuestion = questions.get(intentId);
    if (!targetQuestion || !intentQuestion) return undefined;

    const targetChoice = pickBestOption(targetQuestion);
    const intentChoice = pickBestOption(intentQuestion);
    if (!targetChoice || !intentChoice) return undefined;

    const intent = INTENT_OPTIONS.find((option) => option === intentChoice.option);
    if (!intent) return undefined;

    let target: EntryDeciderOutput["target"];
    if (targetChoice.option === this.requestShape.mainOption) {
      target = { kind: "main" };
    } else if (targetChoice.option.startsWith(this.requestShape.workerOptionPrefix)) {
      const agentId = targetChoice.option.slice(this.requestShape.workerOptionPrefix.length).trim();
      if (!agentId) return undefined;
      const running = request.facts.runningWorkers.some(
        (worker: EntryDeciderWorkerSnapshot) => worker.agentId === agentId,
      );
      if (!running) return undefined;
      target = { kind: "worker", agentId };
    } else {
      return undefined;
    }

    let confidence = Math.min(targetChoice.probability, intentChoice.probability);
    if (native) {
      // 只接受与选择结果一致的校准概率，避免缺失、矛盾或越界的响应触发直投。
      if (
        readPath(raw, "answers.target.type") !== "choice" ||
        readPath(raw, "answers.target.choice") !== targetChoice.option ||
        readPath(raw, "answers.intent.type") !== "choice" ||
        readPath(raw, "answers.intent.choice") !== intentChoice.option ||
        readPath(raw, "answers.actionable.type") !== "noul"
      )
        return undefined;
      const actionable = readPath(raw, "answers.actionable.noul");
      if (!isProbability(actionable)) return undefined;
      confidence = Math.min(confidence, actionable);
    }
    if (!Number.isFinite(confidence)) return undefined;
    const rationale = readPath(raw, shape.rationalePath);
    return {
      target,
      intent,
      confidence: Math.max(0, Math.min(1, confidence)),
      ...(typeof rationale === "string" && rationale.trim()
        ? { rationale: clampText(rationale, 500) }
        : {}),
    };
  }
}

export function createHttpEntryDeciderAdapter(
  options: HttpEntryDeciderAdapterOptions,
): EntryDeciderPort {
  return new HttpEntryDeciderAdapter(options);
}

function resolveEndpointUrl(baseUrl: string, endpointPath: string): string | undefined {
  // 此请求复用 Provider 凭据，路径配置不得改变请求来源。解析后再次检查，覆盖反斜杠等 URL 归一化。
  const base = new URL(baseUrl.trim());
  const path = endpointPath.trim();
  if (!["https:", "http:"].includes(base.protocol) || !path || /^[a-z][a-z0-9+.-]*:/i.test(path)) {
    return undefined;
  }
  if (path.includes("\\") || path.startsWith("//")) return undefined;
  const resolved = new URL(path.startsWith("/") ? path : "/" + path, base);
  if (resolved.origin !== base.origin || resolved.username || resolved.password) return undefined;
  return resolved.toString();
}

function resolveTimeoutMs(requested: number | undefined, fallback: number): number {
  if (requested !== undefined && Number.isFinite(requested) && requested > 0) {
    return Math.min(30_000, Math.max(1, Math.round(requested)));
  }
  return Number.isFinite(fallback) && fallback > 0
    ? Math.min(30_000, Math.max(1, Math.round(fallback)))
    : DEFAULT_ENTRY_DECIDER_TIMEOUT_MS;
}

function buildRequestHeaders(endpoint: EntryDeciderProviderEndpoint): Record<string, string> {
  const headers: Record<string, string> = {
    ...(endpoint.headers ? { ...endpoint.headers } : {}),
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const hasAuthorization = Object.keys(headers).some(
    (name) => name.toLowerCase() === "authorization",
  );
  if (endpoint.apiKey && !hasAuthorization) {
    headers.Authorization = `Bearer ${endpoint.apiKey}`;
  }
  return headers;
}

function buildTargetInstructions(
  userText: string,
  facts: EntryDeciderFacts,
  maxWorkerDescriptionChars: number,
): string {
  const workers = facts.runningWorkers.map((worker) => ({
    agentId: worker.agentId,
    ...(worker.description
      ? { description: clampText(worker.description, maxWorkerDescriptionChars) }
      : {}),
    ...(worker.parked ? { parked: true } : {}),
  }));
  const summary = {
    userMessage: userText,
    runningWorkers: workers,
    ...(facts.selectedWorkerId ? { selectedWorkerId: facts.selectedWorkerId } : {}),
    ...(facts.inkAnchorPurpose ? { inkAnchorPurpose: facts.inkAnchorPurpose } : {}),
    pendingInteractions: facts.pendingInteractions,
    readOnlyVerify: facts.readOnlyVerify,
    ...(facts.permissionMode ? { permissionMode: facts.permissionMode } : {}),
  };
  return JSON.stringify(summary);
}

function buildIntentInstructions(userText: string): string {
  return JSON.stringify({ userMessage: userText });
}

function clampText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

function readPath(value: unknown, path: string): unknown {
  if (!path.trim()) return value;
  let current = value;
  for (const segment of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
    } else if (typeof current === "object") {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

interface ProbabilityEntry {
  option: string;
  probability: number;
}

function readQuestionResponses(
  raw: unknown,
  shape: Required<EntryDeciderResponseShape>,
): Map<string, ProbabilityEntry[]> | undefined {
  const container = readPath(raw, shape.questionsPath);
  const result = new Map<string, ProbabilityEntry[]>();
  if (Array.isArray(container)) {
    for (const entry of container) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const id = record[shape.questionIdField];
      if (typeof id !== "string" || !id) continue;
      const probabilities = normalizeProbabilities(record[shape.probabilitiesField], shape);
      if (probabilities) result.set(id, probabilities);
    }
  } else if (container && typeof container === "object") {
    for (const [id, entry] of Object.entries(container as Record<string, unknown>)) {
      const rawProbabilities =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? ((entry as Record<string, unknown>)[shape.probabilitiesField] ?? entry)
          : entry;
      const probabilities = normalizeProbabilities(rawProbabilities, shape);
      if (probabilities) result.set(id, probabilities);
    }
  }
  return result.size > 0 ? result : undefined;
}

function normalizeProbabilities(
  raw: unknown,
  shape: Required<EntryDeciderResponseShape>,
): ProbabilityEntry[] | undefined {
  if (Array.isArray(raw)) {
    const entries: ProbabilityEntry[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      const option = record[shape.optionField] ?? record.label ?? record.choice ?? record.option;
      const probabilityValue = record[shape.probabilityField] ?? record.probability ?? record.score;
      const probability = readProbability(probabilityValue);
      if (typeof option === "string" && probability !== undefined) {
        entries.push({ option, probability });
      }
    }
    return entries.length > 0 ? entries : undefined;
  }
  if (raw && typeof raw === "object") {
    const entries: ProbabilityEntry[] = [];
    for (const [option, value] of Object.entries(raw as Record<string, unknown>)) {
      const probabilityValue =
        value && typeof value === "object" && !Array.isArray(value)
          ? ((value as Record<string, unknown>)[shape.probabilityField] ?? value)
          : value;
      const probability = readProbability(probabilityValue);
      if (probability === undefined) return undefined;
      entries.push({ option, probability });
    }
    return entries.length > 0 ? entries : undefined;
  }
  return undefined;
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function readProbability(value: unknown): number | undefined {
  const probability = typeof value === "object" ? readPath(value, "probability") : value;
  return isProbability(probability) ? probability : undefined;
}

function pickBestOption(entries: readonly ProbabilityEntry[]): ProbabilityEntry | undefined {
  let best: ProbabilityEntry | undefined;
  for (const entry of entries) {
    if (!Number.isFinite(entry.probability)) continue;
    if (!best || entry.probability > best.probability) best = entry;
  }
  if (best && entries.filter((entry) => entry.probability === best.probability).length > 1)
    return undefined;
  return best;
}
