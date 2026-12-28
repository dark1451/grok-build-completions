import { describe, expect, it } from "vitest";
import {
  extractJsonObject,
  extractJsonObjects,
  parseModelOutput,
  recoverDeclaredToolCall,
} from "./tool-emulator.js";

describe("tool-emulator", () => {
  it("extracts JSON from fenced blocks", () => {
    const raw = 'Here you go:\n```json\n{"text":"hello"}\n```';
    const obj = extractJsonObject(raw);
    expect(obj).toEqual({ text: "hello" });
  });

  it("parses a declared tool call", () => {
    const raw = JSON.stringify({
      tool: "lookup",
      arguments: { query: "notes", limit: 3 },
    });
    const parsed = parseModelOutput(raw, [{ function: { name: "lookup" } }]);
    expect(parsed).toMatchObject({ kind: "tool", name: "lookup" });
  });

  it("enforces minimum and maximum bounds declared in the client schema", () => {
    const tools = [
      {
        function: {
          name: "lookup",
          parameters: {
            type: "object",
            properties: { limit: { type: "number", minimum: 1, maximum: 10 } },
          },
        },
      },
    ];
    const ok = JSON.stringify({ tool: "lookup", arguments: { limit: 10 } });
    expect(parseModelOutput(ok, tools)).toMatchObject({ kind: "tool", name: "lookup" });
    const high = JSON.stringify({ tool: "lookup", arguments: { limit: 11 } });
    expect(parseModelOutput(high, tools)).toHaveProperty("error");
    const low = JSON.stringify({ tool: "lookup", arguments: { limit: 0 } });
    expect(parseModelOutput(low, tools)).toHaveProperty("error");
  });

  it("does not apply rules for a tool name unless the client schema declares them", () => {
    const raw = JSON.stringify({ tool: "lookup", arguments: { point: [2000, -5] } });
    expect(parseModelOutput(raw, [{ function: { name: "lookup" } }])).toMatchObject({
      kind: "tool",
      name: "lookup",
    });
  });
});

describe("undeclared text tool calls", () => {
  const tools = [{ function: { name: "screen" } }];
  const declared = '{"tool":"screen","arguments":{"x":1}}';
  const undeclared = '{"tool":"Read","arguments":{"path":"/tmp/assets/a.jpg"}}';

  it("finds each top-level JSON object, ignoring braces inside strings", () => {
    const raw = 'note {"a":"}{"} then ' + declared;
    expect(extractJsonObjects(raw)).toEqual([{ a: "}{" }, { tool: "screen", arguments: { x: 1 } }]);
  });

  it("uses a valid declared call written next to an undeclared one", () => {
    const raw = "Checking.\n\n" + undeclared + "\n" + declared;
    expect(parseModelOutput(raw, tools)).toEqual({
      kind: "tool",
      name: "screen",
      arguments: { x: 1 },
    });
    expect(parseModelOutput(declared + "\n" + undeclared, tools)).toMatchObject({
      kind: "tool",
      name: "screen",
    });
  });

  it("still fails when the only tool call names an undeclared tool", () => {
    expect(parseModelOutput("Checking.\n\n" + undeclared, tools)).toEqual({
      error: "Tool Read is not in the request",
    });
    expect(recoverDeclaredToolCall(undeclared, tools)).toBeUndefined();
  });

  it("does not choose between different declared calls", () => {
    const other = '{"tool":"screen","arguments":{"x":2}}';
    const raw = undeclared + "\n" + declared + "\n" + other;
    expect(parseModelOutput(raw, tools)).toHaveProperty("error");
  });

  it("does not recover an invalid declared call", () => {
    const bad = '{"tool":"screen","arguments":"not an object"}';
    expect(parseModelOutput(undeclared + "\n" + bad, tools)).toHaveProperty("error");
  });

  it("leaves a valid single response unchanged", () => {
    expect(parseModelOutput(declared, tools)).toMatchObject({ kind: "tool", name: "screen" });
    expect(parseModelOutput('{"text":"hello"}', tools)).toEqual({ kind: "text", text: "hello" });
  });
});
