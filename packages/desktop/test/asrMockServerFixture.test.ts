import { describe, expect, it } from "vitest";

import { shouldPrepareVoiceInputFixture } from "#e2e/helpers/asr-mock-server";

describe("ASR mock fixture spec selection", () => {
  it.each([
    ["./test/e2e/ui-shell/composer/composer-voice-input.test.ts"],
    [".\\test\\e2e\\ui-shell\\composer\\composer-voice-input.test.ts"],
    [
      "./test/e2e/conversation-session/permissions/manual-review/pending/conversation-session-collapsed-permission-voice.test.ts",
    ],
    [
      ".\\test\\e2e\\conversation-session\\permissions\\manual-review\\pending\\conversation-session-collapsed-permission-voice.test.ts",
    ],
  ])("prepares the ASR mock for %s", (spec) => {
    expect(shouldPrepareVoiceInputFixture([spec])).toBe(true);
  });

  it.each([
    [
      "./test/e2e/conversation-session/manual-review/pending/conversation-session-collapsed-verify.test.ts",
    ],
    ["composer-voice-input-extra.test.ts"],
  ])("keeps other specs untouched: %s", (spec) => {
    expect(shouldPrepareVoiceInputFixture([spec])).toBe(false);
  });
});
