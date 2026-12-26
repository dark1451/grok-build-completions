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

  it("ignores repeated incremental suffix already in full text", () => {
    const a = normalizeTextDelta("Hello", "lo");
    expect(a).toEqual({ delta: "", full: "Hello" });
  });

  it("treats cumulative snapshots as deltas", () => {
    const a = normalizeTextDelta("", "Hello");
    expect(a).toEqual({ delta: "Hello", full: "Hello" });
    const b = normalizeTextDelta(a.full, "Hello world");
    expect(b).toEqual({ delta: " world", full: "Hello world" });
  });
});
