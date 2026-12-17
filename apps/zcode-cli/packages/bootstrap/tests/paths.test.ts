import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { getModelIoDir } from "../src/app/paths.js";

describe("paths", () => {
  it("derives debug and rollout from the configured CLI storage root", () => {
    expect(getModelIoDir("/custom/storage/cli", true)).toBe(
      join("/custom/storage/cli", "debug"),
    );
    expect(getModelIoDir("/custom/storage/cli", false)).toBe(
      join("/custom/storage/cli", "rollout"),
    );
  });
});
