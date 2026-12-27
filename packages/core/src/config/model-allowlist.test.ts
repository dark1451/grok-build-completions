import { describe, expect, it } from "vitest";
import { isModelAllowed } from "./model-allowlist.js";

describe("isModelAllowed", () => {
  it("allows every model when the list is unset or empty", () => {
    expect(isModelAllowed("claude-opus", undefined)).toBe(true);
    expect(isModelAllowed("claude-opus", [])).toBe(true);
  });

  it("matches exact ids and allows multiple entries", () => {
    const allowed = ["composer-2.5", "grok-4.7"];
    expect(isModelAllowed("composer-2.5", allowed)).toBe(true);
    expect(isModelAllowed("grok-4.7", allowed)).toBe(true);
    expect(isModelAllowed("composer-2", allowed)).toBe(false);
    expect(isModelAllowed("claude-opus", allowed)).toBe(false);
  });

  it("supports * globs", () => {
    expect(isModelAllowed("composer-2.5", ["composer-*"])).toBe(true);
    expect(isModelAllowed("composer-", ["composer-*"])).toBe(true);
    expect(isModelAllowed("grok-4.7", ["composer-*"])).toBe(false);
    expect(isModelAllowed("aws/composer-x", ["*/composer-*"])).toBe(true);
    expect(isModelAllowed("anything", ["*"])).toBe(true);
  });

  it("treats other glob and regex characters literally", () => {
    expect(isModelAllowed("composer-2x5", ["composer-2?5"])).toBe(false);
    expect(isModelAllowed("composer-2?5", ["composer-2?5"])).toBe(true);
    expect(isModelAllowed("composer-2x5", ["composer-2.5"])).toBe(false);
    expect(isModelAllowed("composer-2.5-fast", ["composer-2.5"])).toBe(false);
  });

  it("is case-sensitive", () => {
    expect(isModelAllowed("Composer-2.5", ["composer-*"])).toBe(false);
    expect(isModelAllowed("COMPOSER-2.5", ["composer-2.5"])).toBe(false);
  });
});
