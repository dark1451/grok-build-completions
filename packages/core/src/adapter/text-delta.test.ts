import { describe, expect, it } from "vitest";
import { normalizeTextDelta } from "./text-delta.js";

describe("normalizeTextDelta", () => {
  it("treats append-only segments as deltas", () => {
    let full = "";
    for (const seg of ["He", "llo"]) {
      const next = normalizeTextDelta(full, seg);
      full = next.full;
      expect(next.delta).toBe(seg);
    }
    expect(full).toBe("Hello");
  });

  it("keeps an incremental delta that repeats a suffix of the text so far", () => {
    const a = normalizeTextDelta("Hello", "lo");
    expect(a).toEqual({ delta: "lo", full: "Hellolo" });
  });

  it("keeps an incremental delta that repeats the text so far", () => {
    const a = normalizeTextDelta("ha", "ha");
    expect(a).toEqual({ delta: "ha", full: "haha" });
    const b = normalizeTextDelta("ab", "abc");
    expect(b).toEqual({ delta: "abc", full: "ababc" });
  });

  it("keeps an empty delta empty", () => {
    expect(normalizeTextDelta("Hello", "")).toEqual({ delta: "", full: "Hello" });
  });
});
