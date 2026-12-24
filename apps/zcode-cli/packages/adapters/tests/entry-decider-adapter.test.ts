// Ticket 05 Pass 5A-2：HTTP Decider 适配器单测（映射解析、凭据不进请求体、超时中断、异常回落）。
import { describe, expect, it, vi } from "vitest";
import type {
  EntryDeciderRequest,
  HttpClientPort,
  HttpClientRequest,
  HttpClientResponse,
  HttpClientRunOptions,
} from "@zcode/contracts";
import { createHttpEntryDeciderAdapter } from "../src/entry-decider/index.js";

function jsonResponse(body: unknown, status = 200): HttpClientResponse {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return {
    url: "https://decider.example.invalid/api/v1/decisions",
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: { "content-type": "application/json" },
    body: bytes,
    bytes: bytes.byteLength,
    durationMs: 1,
  };
}

function makeRequest(overrides: Partial<EntryDeciderRequest> = {}): EntryDeciderRequest {
  return {
    commandId: "cmd-1",
    sessionId: "s-1",
    providerId: "provider-a",
    model: "decider-model",
    userText: "change the port to 9543",
    facts: {
      entry: "user_submit",
      permissionMode: "build",
      readOnlyVerify: false,
      pendingInteractions: 0,
      inkAnchorPurpose: "target",
      runningWorkers: [
        { agentId: "agent-1", executionId: "exec-1", description: "update settings" },
        { agentId: "agent-2", executionId: "exec-2", description: "fix cli" },
      ],
    },
    ...overrides,
  };
}

describe("HttpEntryDeciderAdapter 请求与响应映射", () => {
  it("请求体含多问题 choice/criteria/instructions，凭据只在 Authorization 头、不进请求体", async () => {
    let captured: { request?: HttpClientRequest; options?: HttpClientRunOptions } = {};
    const httpClient: HttpClientPort = {
      request: vi.fn(async (request, options) => {
        captured = { request, options };
        return jsonResponse({
          answers: {
            target: {
              type: "choice",
              choice: "worker:agent-1",
              probabilities: { main: 0.1, "worker:agent-1": 0.9, "worker:agent-2": 0 },
            },
            intent: {
              type: "choice",
              choice: "execute",
              probabilities: { reference: 0.05, execute: 0.85, correction: 0.1 },
            },
            actionable: { type: "noul", noul: 0.8 },
          },
          rationale: "user directs running worker",
        });
      }),
    };
    const adapter = createHttpEntryDeciderAdapter({
      httpClient,
      resolveProvider: (providerId) =>
        providerId === "provider-a"
          ? {
              baseUrl: "https://decider.example.invalid/api/v1",
              apiKey: "placeholder-key",
            }
          : undefined,
    });

    const result = await adapter.decide(makeRequest());

    expect(result).toEqual({
      target: { kind: "worker", agentId: "agent-1" },
      intent: "execute",
      confidence: 0.8,
      rationale: "user directs running worker",
    });
    expect(captured.request?.url).toBe("https://decider.example.invalid/api/v1/decisions");
    expect(captured.request?.method).toBe("POST");
    expect(captured.request?.headers?.Authorization).toBe("Bearer placeholder-key");
    expect(captured.request?.headers?.["Content-Type"]).toBe("application/json");
    const bodyText = new TextDecoder().decode(captured.request?.body);
    const body = JSON.parse(bodyText);
    expect(body.model).toBe("decider-model");
    expect(body.state).toContain("change the port to 9543");
    expect(body.questions.target.type).toBe("choice");
    expect(Object.keys(body.questions.target.criteria)).toEqual([
      "main",
      "worker:agent-1",
      "worker:agent-2",
    ]);
    expect(Object.keys(body.questions.intent.criteria)).toEqual([
      "reference",
      "execute",
      "correction",
    ]);
    expect(body.questions.actionable).toMatchObject({
      type: "noul",
      instructions: expect.any(String),
    });
    // 敏感内容边界：API key 不在请求体；不携带未提供的完整对话/文件内容字段。
    expect(bodyText).not.toContain("placeholder-key");
    expect(bodyText).not.toContain("fullConversation");
    expect(bodyText).not.toContain("fileContent");
    expect(bodyText.length).toBeLessThan(8_000);
  });

  it("可配置请求/响应映射兼容其他 JSON 决策端点（数组概率形态与自定义字段名）", async () => {
    const httpClient: HttpClientPort = {
      request: vi.fn(async (request) => {
        const body = JSON.parse(new TextDecoder().decode(request.body)) as {
          engine: string;
          items: Array<{ qid: string; options: string[]; rubric: string; prompt: string }>;
        };
        expect(body.engine).toBe("decider-model");
        expect(body.items[0]?.qid).toBe("t");
        expect(body.items[0]?.options).toEqual(["MAIN", "W:agent-1", "W:agent-2"]);
        expect(body.items[0]?.rubric.length).toBeGreaterThan(0);
        expect(body.items[0]?.prompt).toContain("change the port");
        return jsonResponse({
          answers: [
            {
              qid: "t",
              probs: [
                { label: "MAIN", score: 0.05 },
                { label: "W:agent-1", score: 0.15 },
                { label: "W:agent-2", score: 0.8 },
              ],
            },
            {
              qid: "i",
              probs: [
                { label: "reference", score: 0.1 },
                { label: "execute", score: 0.7 },
                { label: "correction", score: 0.2 },
              ],
            },
          ],
          meta: { note: "mapped endpoint" },
        });
      }),
    };
    const adapter = createHttpEntryDeciderAdapter({
      httpClient,
      resolveProvider: () => ({
        baseUrl: "https://mapped.example.invalid",
        apiKey: "placeholder-key",
      }),
      endpointPath: "/custom/decide",
      requestShape: {
        modelField: "engine",
        questionsField: "items",
        questionIdField: "qid",
        choiceField: "options",
        criteriaField: "rubric",
        instructionsField: "prompt",
        targetQuestionId: "t",
        intentQuestionId: "i",
        mainOption: "MAIN",
        workerOptionPrefix: "W:",
      },
      responseShape: {
        questionsPath: "answers",
        questionIdField: "qid",
        probabilitiesField: "probs",
        optionField: "label",
        probabilityField: "score",
        rationalePath: "meta.note",
      },
    });

    const result = await adapter.decide(makeRequest());

    expect(result).toEqual({
      target: { kind: "worker", agentId: "agent-2" },
      intent: "execute",
      confidence: 0.7,
      rationale: "mapped endpoint",
    });
  });

  it("请求体不含未提供的 API key；事实摘要中缺少上下文时不臆造对话/文件字段", async () => {
    let bodyText = "";
    let headers: Record<string, string> | undefined;
    const httpClient: HttpClientPort = {
      request: vi.fn(async (request) => {
        bodyText = new TextDecoder().decode(request.body);
        headers = request.headers;
        return jsonResponse({
          answers: {
            target: {
              type: "choice",
              choice: "main",
              probabilities: { main: 0.95, "worker:agent-1": 0.05 },
            },
            intent: {
              type: "choice",
              choice: "reference",
              probabilities: { reference: 0.9, execute: 0.05, correction: 0.05 },
            },
            actionable: { type: "noul", noul: 0.1 },
          },
        });
      }),
    };
    const adapter = createHttpEntryDeciderAdapter({
      httpClient,
      resolveProvider: () => ({
        baseUrl: "https://decider.example.invalid/api/v1",
        apiKey: "secret-placeholder-key",
      }),
    });

    const result = await adapter.decide(makeRequest());
    expect(result?.target).toEqual({ kind: "main" });
    expect(result?.confidence).toBe(0.1);
    expect(headers?.Authorization).toBe("Bearer secret-placeholder-key");
    expect(bodyText).not.toContain("secret-placeholder-key");
    expect(bodyText).not.toContain("history");
    expect(bodyText).not.toContain("attachment");
  });
});

describe("HttpEntryDeciderAdapter 超时与异常回落", () => {
  it.each([
    "https://other.example.invalid/path",
    "//other.example.invalid",
    "/\\other.example.invalid",
  ])("自定义路径不能把 Provider 凭据发往其他来源 %s", async (endpointPath) => {
    const request = vi.fn(async () => jsonResponse({}));
    const adapter = createHttpEntryDeciderAdapter({
      httpClient: { request },
      resolveProvider: () => ({
        baseUrl: "https://decider.example.invalid",
        apiKey: "placeholder",
      }),
    });
    expect(await adapter.decide(makeRequest({ endpointPath }))).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("拒绝缺失、越界、并列或与返回选择不一致的概率", async () => {
    for (const [probability, noul] of [
      [1.1, 0.9],
      [0.5, 1],
      [0.1, 1],
      [1, undefined],
      [1, -1],
    ]) {
      const adapter = createHttpEntryDeciderAdapter({
        httpClient: {
          request: async () =>
            jsonResponse({
              answers: {
                target: {
                  type: "choice",
                  choice: "worker:agent-1",
                  probabilities: { main: 0.5, "worker:agent-1": probability },
                },
                intent: { type: "choice", choice: "execute", probabilities: { execute: 1 } },
                actionable: { type: "noul", noul },
              },
            }),
        },
        resolveProvider: () => ({ baseUrl: "https://decider.example.invalid" }),
      });
      expect(await adapter.decide(makeRequest())).toBeUndefined();
    }
  });

  it("硬超时中断请求并返回 undefined（即使底层请求不响应 abort）", async () => {
    const request = vi.fn(
      (_req: HttpClientRequest, _options?: HttpClientRunOptions) =>
        new Promise<HttpClientResponse>(() => {
          // 永不 resolve 且故意忽略 signal，验证适配器自身的硬超时。
        }),
    );
    const adapter = createHttpEntryDeciderAdapter({
      httpClient: { request },
      resolveProvider: () => ({
        baseUrl: "https://decider.example.invalid/api/v1",
        apiKey: "placeholder-key",
      }),
      timeoutMs: 25,
    });

    const startedAt = Date.now();
    const result = await adapter.decide(makeRequest());
    const elapsed = Date.now() - startedAt;

    expect(result).toBeUndefined();
    expect(elapsed).toBeLessThan(1_000);
    expect(request).toHaveBeenCalledTimes(1);
    const options = request.mock.calls[0]?.[1];
    expect(options?.signal?.aborted).toBe(true);
  });

  it("外部 AbortSignal 已中止时不发请求；请求中中止返回 undefined", async () => {
    const request = vi.fn(
      (_req: HttpClientRequest, options?: HttpClientRunOptions) =>
        new Promise<HttpClientResponse>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const adapter = createHttpEntryDeciderAdapter({
      httpClient: { request },
      resolveProvider: () => ({
        baseUrl: "https://decider.example.invalid/api/v1",
        apiKey: "placeholder-key",
      }),
    });

    const preAborted = new AbortController();
    preAborted.abort();
    expect(await adapter.decide(makeRequest({ signal: preAborted.signal }))).toBeUndefined();
    expect(request).not.toHaveBeenCalled();

    const controller = new AbortController();
    const pending = adapter.decide(makeRequest({ signal: controller.signal, timeoutMs: 5_000 }));
    controller.abort();
    expect(await pending).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("Provider 缺失、非 2xx、非法 JSON、缺少题目或未知选项一律返回 undefined", async () => {
    const makeAdapter = (response: (() => HttpClientResponse) | undefined) =>
      createHttpEntryDeciderAdapter({
        httpClient: {
          request: vi.fn(async () => {
            if (!response) throw new Error("network down");
            return response();
          }),
        },
        resolveProvider: (providerId) =>
          providerId === "provider-a"
            ? { baseUrl: "https://decider.example.invalid/api/v1", apiKey: "k" }
            : undefined,
      });

    expect(
      await makeAdapter(undefined).decide(makeRequest({ providerId: "missing" })),
    ).toBeUndefined();
    expect(await makeAdapter(undefined).decide(makeRequest())).toBeUndefined();
    expect(await makeAdapter(() => jsonResponse({}, 500)).decide(makeRequest())).toBeUndefined();
    expect(
      await makeAdapter(() => ({
        ...jsonResponse({}),
        body: new TextEncoder().encode("not-json"),
      })).decide(makeRequest()),
    ).toBeUndefined();
    expect(
      await makeAdapter(() =>
        jsonResponse({
          questions: [{ id: "target", probabilities: { main: 1 } }],
        }),
      ).decide(makeRequest()),
    ).toBeUndefined();
    expect(
      await makeAdapter(() =>
        jsonResponse({
          questions: [
            { id: "target", probabilities: { "worker:unknown": 1 } },
            { id: "intent", probabilities: { execute: 1 } },
          ],
        }),
      ).decide(makeRequest()),
    ).toBeUndefined();
  });
});
