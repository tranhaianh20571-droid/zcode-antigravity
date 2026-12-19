// 本地确定性 OpenAI Chat Completions 兼容 mock 提供者：仅用于基准框架接线自测（--mock），
// 不参与真实模型 A/B 结论（docs/browser-use/2026-12-20-browser-use-ab-benchmark-spec.md §5 AB-07）。
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface MockUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface MockToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface MockReply {
  text?: string;
  toolCalls?: MockToolCall[];
  finishReason?: string;
  usage?: MockUsage;
}

export interface MockProviderRequest {
  body: Record<string, unknown>;
  index: number;
}

export type MockProviderHandler = (request: MockProviderRequest) => MockReply | Promise<MockReply>;

export interface MockProvider {
  baseUrl: string;
  close(): Promise<void>;
  requests: Array<{ url: string; body: Record<string, unknown> }>;
}

const DEFAULT_USAGE: MockUsage = { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 };

export async function startMockProvider(
  options: {
    handler?: MockProviderHandler;
    defaultText?: string;
    model?: string;
  } = {},
): Promise<MockProvider> {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let count = 0;
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "invalid JSON body" } }));
        return;
      }
      requests.push({ url: request.url ?? "", body });
      const index = count;
      count += 1;
      const reply: MockReply = options.handler
        ? await options.handler({ body, index })
        : { text: options.defaultText ?? '{"status":"OK"}' };
      const model = typeof body.model === "string" ? body.model : (options.model ?? "mock-model");
      const usage = { ...DEFAULT_USAGE, ...reply.usage };
      const toolCalls = reply.toolCalls?.map((call, callIndex) => ({
        id: call.id ?? `call_${index}_${callIndex}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }));
      const finishReason =
        reply.finishReason ?? (toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop");
      const text = reply.text ?? "";

      if (body.stream === true) {
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const base = {
          id: `chatcmpl-mock-${index}`,
          object: "chat.completion.chunk",
          created: 1,
          model,
        };
        const delta: Record<string, unknown> = { role: "assistant" };
        if (text.length > 0) delta.content = text;
        if (toolCalls && toolCalls.length > 0) {
          delta.tool_calls = toolCalls.map((call, callIndex) => ({
            index: callIndex,
            id: call.id,
            type: call.type,
            function: call.function,
          }));
        }
        response.write(
          `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
        );
        response.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            usage,
          })}\n\n`,
        );
        response.end("data: [DONE]\n\n");
        return;
      }

      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(
        JSON.stringify({
          id: `chatcmpl-mock-${index}`,
          object: "chat.completion",
          created: 1,
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: text.length > 0 ? text : null,
                ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
              },
              finish_reason: finishReason,
            },
          ],
          usage,
        }),
      );
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: error instanceof Error ? error.message : String(error) },
        }),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("mock provider did not bind a port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function createMockPersonalProviderConfig(input: {
  providerId: string;
  modelId: string;
  baseUrl: string;
  apiKey?: string;
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: input.providerId,
            providerName: "Browser Use AB Mock Provider",
            config: {
              group: "standard-personal",
              access: { type: "api-key", apiKey: input.apiKey ?? "ab-mock-key" },
              api: {
                type: "openai-chat-completions",
                baseUrl: `${input.baseUrl.replace(/\/$/, "")}/v1`,
              },
              personalModelIds: [input.modelId],
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: [
          {
            providerId: input.providerId,
            modelId: input.modelId,
            config: {
              enabled: true,
              properties: { inputFormat: { supportsImage: true } },
              optionSpecs: { reasoningLevel: { values: ["disabled"] } },
            },
          },
        ],
        manualProviderModelRules: [],
      },
    },
  };
}

export async function writeMockPersonalProviderConfig(
  filePath: string,
  input: Parameters<typeof createMockPersonalProviderConfig>[0],
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    JSON.stringify(createMockPersonalProviderConfig(input), null, 2),
    "utf8",
  );
}
