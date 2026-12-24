import { describe, expect, it } from "vitest";
import {
  createModelId,
  createModelProviderId,
  type ModelInputMessage,
  type ModelReasoningContentBlock,
} from "@zcode/contracts";
import {
  hasNonReplayableReasoningProvenance,
  normalizeGoogleReplayHistory,
  normalizeOpenAiCompatibleReasoningHistory,
  normalizeOpenAiReasoningHistory,
  normalizeReasoningHistory,
} from "../src/model/reasoning-history-normalization.js";
import { toAiSdkMessages } from "../src/model/index.js";

const MODEL_A = createModelId("deepseek-chat");
const MODEL_B = createModelId("deepseek-reasoner");
const RELAY_A = createModelProviderId("custom:relay-a");
const RELAY_B = createModelProviderId("custom:relay-b");

function reasoning(
  text: string,
  providerOptions?: Record<string, unknown>,
): ModelReasoningContentBlock {
  return {
    type: "reasoning",
    text,
    ...(providerOptions ? { providerOptions } : {}),
  };
}

function assistant(
  content: ModelInputMessage["content"],
  providerId?: string,
  modelId?: string,
  toolCalls?: NonNullable<ModelInputMessage["toolCalls"]>,
): ModelInputMessage {
  return {
    role: "assistant",
    content,
    ...(providerId ? { providerId: createModelProviderId(providerId) } : {}),
    ...(modelId ? { modelId: createModelId(modelId) } : {}),
    ...(toolCalls ? { toolCalls } : {}),
  };
}

function antigravityReasoning(): ModelReasoningContentBlock {
  return reasoning("Antigravity private chain of thought", {
    modelId: "gemini-3-pro",
    nonReplayable: true,
    providerApiType: "antigravity-acp",
    providerId: "antigravity-profile-acct-a",
  });
}

describe("unified cross-model reasoning strip across native protocols", () => {
  describe("anthropic", () => {
    it("preserves signed reasoning and cache metadata for the same model/provider group", () => {
      const messages: ModelInputMessage[] = [
        { role: "user", content: "inspect" },
        {
          ...assistant(
            [
              reasoning("same-model thought", { anthropic: { signature: "sig_same" } }),
              { type: "text", text: "answer" },
            ],
            "builtin:zai-coding-plan",
            "GLM-5.3",
          ),
          cacheControl: { type: "ephemeral" },
        },
        { role: "user", content: "continue" },
      ];
      const projected = normalizeReasoningHistory(messages, {
        providerId: createModelProviderId("account:zai-team-coding-plan"),
        modelId: createModelId("GLM-5.3"),
      });
      expect(projected).toBe(messages);
    });

    it("strips unsigned plaintext cross-model reasoning before Anthropic without signature fallback", () => {
      const messages: ModelInputMessage[] = [
        { role: "user", content: "first" },
        assistant(
          [reasoning("plaintext thought from model A"), { type: "text", text: "answer" }],
          "custom:provider-a",
          "model-a",
        ),
        { role: "user", content: "second" },
      ];
      const projected = normalizeReasoningHistory(messages, {
        providerId: createModelProviderId("custom:provider-b"),
        modelId: createModelId("model-b"),
      });
      expect(projected[1]?.content).toEqual([{ type: "text", text: "answer" }]);
      const wire = toAiSdkMessages(projected, { providerKind: "anthropic" });
      expect(JSON.stringify(wire)).not.toContain("plaintext thought from model A");
      expect(JSON.stringify(wire)).not.toContain('"signature":""');
      // 原规范历史不被改写。
      expect(messages[1]?.content).toEqual([
        reasoning("plaintext thought from model A"),
        { type: "text", text: "answer" },
      ]);
    });
  });

  describe("openai responses", () => {
    it("preserves encrypted reasoning for same model+provider and strips it cross-model", () => {
      const sameMessages: ModelInputMessage[] = [
        { role: "user", content: "inspect" },
        assistant(
          [
            reasoning("enc", {
              openai: { itemId: "rs_1", reasoningEncryptedContent: "enc_1" },
            }),
            { type: "text", text: "answer" },
          ],
          "openai",
          "gpt-5",
        ),
        { role: "user", content: "continue" },
      ];
      expect(
        normalizeOpenAiReasoningHistory(sameMessages, {
          providerId: createModelProviderId("openai"),
          modelId: createModelId("gpt-5"),
        }),
      ).toBe(sameMessages);

      const cross = normalizeOpenAiReasoningHistory(sameMessages, {
        providerId: createModelProviderId("openai"),
        modelId: createModelId("gpt-5-mini"),
      });
      expect(cross[1]?.content).toEqual([{ type: "text", text: "answer" }]);
      expect(cross).toHaveLength(sameMessages.length);
    });

    it("strips unsigned plaintext reasoning cross-provider and leaves messages intact", () => {
      const messages: ModelInputMessage[] = [
        { role: "system", content: "sys" },
        assistant([reasoning("unsigned plaintext")], "custom:relay-a", "gpt-a"),
        { role: "user", content: "next" },
      ];
      const projected = normalizeOpenAiReasoningHistory(messages, {
        providerId: createModelProviderId("custom:relay-b"),
        modelId: createModelId("gpt-a"),
      });
      expect(projected).toHaveLength(3);
      expect(projected[1]).toMatchObject({ role: "assistant", content: [] });
      expect(projected.map((message) => message.role)).toEqual(["system", "assistant", "user"]);
    });
  });

  describe("google gemini", () => {
    it("preserves signed reasoning for same model/provider and strips reasoning + signatures cross-model", () => {
      const messages: ModelInputMessage[] = [
        { role: "user", content: "inspect" },
        assistant(
          [
            reasoning("gemini thought", {
              google: { thoughtSignature: "sig_thought" },
            }),
            {
              type: "text",
              text: "answer",
              providerReplay: { google: { thoughtSignature: "sig_text" } },
            },
          ],
          "custom:gemini",
          "gemini-a",
        ),
        { role: "user", content: "continue" },
      ];
      expect(
        normalizeGoogleReplayHistory(messages, {
          providerId: createModelProviderId("custom:gemini"),
          modelId: createModelId("gemini-a"),
        }),
      ).toBe(messages);

      const projected = normalizeGoogleReplayHistory(messages, {
        providerId: createModelProviderId("custom:gemini"),
        modelId: createModelId("gemini-b"),
      });
      expect(projected[1]?.content).toEqual([{ type: "text", text: "answer" }]);
      const wire = toAiSdkMessages(projected, { providerKind: "google" });
      expect(JSON.stringify(wire)).not.toContain("gemini thought");
      expect(JSON.stringify(wire)).not.toContain("sig_thought");
      expect(JSON.stringify(wire)).not.toContain("sig_text");
    });

    it("keeps a placeholder assistant instead of deleting it, so system never precedes user", () => {
      const messages: ModelInputMessage[] = [
        { role: "system", content: "sys" },
        assistant([reasoning("only thought")], "custom:gemini", "gemini-a"),
        { role: "user", content: "next" },
      ];
      const projected = normalizeGoogleReplayHistory(messages, {
        providerId: createModelProviderId("custom:gemini"),
        modelId: createModelId("gemini-b"),
      });
      expect(projected.map((message) => message.role)).toEqual(["system", "assistant", "user"]);
      expect(projected[1]?.content).toEqual([{ type: "text", text: "(no content)" }]);
    });
  });

  describe("openai-compatible relay (DeepSeek)", () => {
    it("preserves reasoning and cache for same model + same relay provider", () => {
      const messages: ModelInputMessage[] = [
        { role: "user", content: "first" },
        {
          ...assistant(
            [reasoning("deepseek thought"), { type: "text", text: "answer" }],
            RELAY_A,
            MODEL_A,
          ),
          cacheControl: { type: "ephemeral" },
        },
        { role: "user", content: "second" },
      ];
      expect(
        normalizeOpenAiCompatibleReasoningHistory(messages, {
          providerId: RELAY_A,
          modelId: MODEL_A,
        }),
      ).toBe(messages);
    });

    it("strips cross-channel (relay A ↔ relay B) and cross-model reasoning", () => {
      const messages: ModelInputMessage[] = [
        { role: "user", content: "first" },
        assistant(
          [reasoning("deepseek plaintext"), { type: "text", text: "answer" }],
          RELAY_A,
          MODEL_A,
        ),
        { role: "user", content: "second" },
      ];
      const crossChannel = normalizeOpenAiCompatibleReasoningHistory(messages, {
        providerId: RELAY_B,
        modelId: MODEL_A,
      });
      expect(crossChannel[1]?.content).toEqual([{ type: "text", text: "answer" }]);

      const crossModel = normalizeOpenAiCompatibleReasoningHistory(messages, {
        providerId: RELAY_A,
        modelId: MODEL_B,
      });
      expect(crossModel[1]?.content).toEqual([{ type: "text", text: "answer" }]);

      const wire = toAiSdkMessages(crossChannel, {
        providerKind: "openai-compatible",
        providerOptions: { apiFormat: "openai-chat-completions" },
      });
      expect(JSON.stringify(wire)).not.toContain("deepseek plaintext");
    });

    it("keeps messages intact with placeholder when cross-model stripping empties a reply", () => {
      const messages: ModelInputMessage[] = [
        { role: "system", content: "sys" },
        assistant([reasoning("only thought")], RELAY_A, MODEL_A),
        { role: "user", content: "next" },
      ];
      const projected = normalizeOpenAiCompatibleReasoningHistory(messages, {
        providerId: RELAY_B,
        modelId: MODEL_B,
      });
      expect(projected.map((message) => message.role)).toEqual(["system", "assistant", "user"]);
      expect(projected[1]?.content).toEqual([{ type: "text", text: "(no content)" }]);
    });
  });

  it("strips Antigravity nonReplayable reasoning on every native protocol", () => {
    const block = antigravityReasoning();
    expect(hasNonReplayableReasoningProvenance(block)).toBe(true);
    const message = assistant(
      [block, { type: "text", text: "visible answer" }],
      "antigravity-profile-acct-a",
      "gemini-3-pro",
    );
    const history: ModelInputMessage[] = [
      { role: "user", content: "question" },
      message,
      { role: "user", content: "follow up" },
    ];
    const target = {
      providerId: createModelProviderId("antigravity-profile-acct-a"),
      modelId: createModelId("gemini-3-pro"),
    };
    expect(normalizeReasoningHistory(history, target)[1]?.content).toEqual([
      { type: "text", text: "visible answer" },
    ]);
    expect(normalizeOpenAiReasoningHistory(history, target)[1]?.content).toEqual([
      { type: "text", text: "visible answer" },
    ]);
    expect(normalizeGoogleReplayHistory(history, target)[1]?.content).toEqual([
      { type: "text", text: "visible answer" },
    ]);
    expect(normalizeOpenAiCompatibleReasoningHistory(history, target)[1]?.content).toEqual([
      { type: "text", text: "visible answer" },
    ]);
  });

  it("never drops an assistant message that becomes empty after cross-model stripping (all protocols)", () => {
    const history: ModelInputMessage[] = [
      { role: "system", content: "sys" },
      assistant([reasoning("plain")], "custom:a", "model-a"),
      { role: "user", content: "next" },
    ];
    const target = {
      providerId: createModelProviderId("custom:b"),
      modelId: createModelId("model-b"),
    };
    const anthropic = normalizeReasoningHistory(history, target);
    const openai = normalizeOpenAiReasoningHistory(history, target);
    const google = normalizeGoogleReplayHistory(history, target);
    const compat = normalizeOpenAiCompatibleReasoningHistory(history, target);
    for (const projected of [anthropic, openai, google, compat]) {
      expect(projected).toHaveLength(3);
      expect(projected.map((message) => message.role)).toEqual(["system", "assistant", "user"]);
    }
    expect(anthropic[1]?.content).toEqual([{ type: "text", text: "(no content)" }]);
    expect(google[1]?.content).toEqual([{ type: "text", text: "(no content)" }]);
    expect(compat[1]?.content).toEqual([{ type: "text", text: "(no content)" }]);
    expect(openai[1]?.content).toEqual([]);
  });
});
