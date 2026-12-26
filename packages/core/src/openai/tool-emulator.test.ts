import { describe, expect, it } from "vitest";
import { extractJsonObject, parseModelOutput } from "./tool-emulator.js";

describe("tool-emulator", () => {
  it("extracts JSON from fenced blocks", () => {
    const raw = 'Here you go:\n```json\n{"text":"hello"}\n```';
    const obj = extractJsonObject(raw);
    expect(obj).toEqual({ text: "hello" });
  });

  it("parses desktop tool output", () => {
    const raw = JSON.stringify({
      tool: "desktop",
      arguments: {
        steps: [{ action: "click", coordinate: [100, 200], effect: "left" }],
      },
    });
    const parsed = parseModelOutput(raw, [{ function: { name: "desktop" } }]);
    expect(parsed).toMatchObject({ kind: "tool", name: "desktop" });
  });

  it("rejects coordinates outside 0-1000", () => {
    const raw = JSON.stringify({
      tool: "desktop",
      arguments: { steps: [{ coordinate: [2000, 0], effect: "x" }] },
    });
    const parsed = parseModelOutput(raw, [{ function: { name: "desktop" } }]);
    expect(parsed).toHaveProperty("error");
  });
});
