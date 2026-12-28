import { describe, expect, it } from "vitest";
import {
  coerceToSchema,
  matchDeclaredToolName,
  normalizeNativeArguments,
  validateAgainstSchema,
} from "./native-tool-calls.js";
import { messagesToPrompt } from "./prompt-builder.js";
import { parseModelOutput } from "./tool-emulator.js";

const schema = {
  type: "object",
  required: ["steps"],
  properties: {
    steps: {
      type: "array",
      minItems: 1,
      maxItems: 8,
      items: {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: ["click", "zoom"] },
          w: { type: "number", minimum: 0, maximum: 1000 },
          dy: { type: "integer" },
        },
      },
    },
  },
};

const tools = [{ type: "function", function: { name: "screen", parameters: schema } }];

describe("native tool call normalization", () => {
  it("parses a JSON-string property when the schema expects an array", () => {
    const args = normalizeNativeArguments({ steps: '[{"action": "zoom", "w": 280}]' }, schema);
    expect(args).toEqual({ ok: true, value: { steps: [{ action: "zoom", w: 280 }] } });
  });

  it("parses arguments delivered as a JSON string", () => {
    const args = normalizeNativeArguments('{"steps":[{"action":"click"}]}', schema);
    expect(args).toEqual({ ok: true, value: { steps: [{ action: "click" }] } });
  });

  it("leaves a string alone when the schema expects a string", () => {
    expect(coerceToSchema("[1]", { type: "string" })).toBe("[1]");
  });

  it("rejects arguments that are not an object", () => {
    expect(normalizeNativeArguments("[1,2]", schema)).toMatchObject({ ok: false });
    expect(normalizeNativeArguments("not json", schema)).toMatchObject({ ok: false });
  });

  it("treats missing arguments as an empty object", () => {
    expect(normalizeNativeArguments(undefined, undefined)).toEqual({ ok: true, value: {} });
  });

  it("keeps an argument property named error", () => {
    expect(normalizeNativeArguments({ error: "x" }, undefined)).toEqual({
      ok: true,
      value: { error: "x" },
    });
  });

  it("matches declared names exactly, so built-ins like Read are not captured", () => {
    const declared = new Set(["screen", "read"]);
    expect(matchDeclaredToolName("screen", declared)).toBe("screen");
    expect(matchDeclaredToolName("Screen", declared)).toBeUndefined();
    expect(matchDeclaredToolName("Read", declared)).toBeUndefined();
    expect(matchDeclaredToolName("read", declared)).toBe("read");
  });

  it("does not coerce a string when the schema also allows string", () => {
    expect(coerceToSchema("[1]", { type: ["string", "array"] })).toBe("[1]");
  });

  it("compares enum objects regardless of key order", () => {
    expect(validateAgainstSchema({ b: 2, a: 1 }, { enum: [{ a: 1, b: 2 }] })).toBeUndefined();
  });

  it("validates tuple item schemas and patternProperties", () => {
    expect(
      validateAgainstSchema([1, "a"], {
        type: "array",
        items: [{ type: "number" }, { type: "string" }],
      }),
    ).toBeUndefined();
    expect(
      validateAgainstSchema([1, 2], {
        type: "array",
        items: [{ type: "number" }, { type: "string" }],
      }),
    ).toContain("string");
    expect(
      validateAgainstSchema(
        { x1: "a" },
        {
          type: "object",
          properties: {},
          patternProperties: { "^x": { type: "string" } },
          additionalProperties: false,
        },
      ),
    ).toBeUndefined();
  });

  it("keeps an own __proto__ argument while coercing", () => {
    const input = JSON.parse('{"__proto__": {"steps": "[1]"}, "steps": "[2]"}');
    const out = coerceToSchema(input, {
      type: "object",
      properties: { steps: { type: "array" } },
    }) as Record<string, unknown>;
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(out.steps).toEqual([2]);
  });
});

describe("schema validation", () => {
  it("accepts valid arguments", () => {
    expect(validateAgainstSchema({ steps: [{ action: "zoom", w: 1000 }] }, schema)).toBeUndefined();
  });

  it("reports missing required properties, enum, type and bounds", () => {
    expect(validateAgainstSchema({}, schema)).toContain("required");
    expect(validateAgainstSchema({ steps: [{ action: "fly" }] }, schema)).toContain("one of");
    expect(validateAgainstSchema({ steps: [{ action: "zoom", w: 1001 }] }, schema)).toContain(
      "<= 1000",
    );
    expect(validateAgainstSchema({ steps: [{ action: "zoom", dy: 1.5 }] }, schema)).toContain(
      "integer",
    );
    expect(validateAgainstSchema({ steps: [] }, schema)).toContain("at least 1");
  });

  it("ignores unknown keywords and absent schemas", () => {
    expect(validateAgainstSchema({ a: 1 }, { type: "object", weird: true })).toBeUndefined();
    expect(validateAgainstSchema("anything", undefined)).toBeUndefined();
  });

  it("checks additionalProperties false", () => {
    expect(
      validateAgainstSchema(
        { b: 1 },
        { type: "object", properties: {}, additionalProperties: false },
      ),
    ).toContain("not allowed");
  });
});

describe("text tool calls against the client schema", () => {
  it("coerces a JSON-string array property in the text format too", () => {
    const raw = JSON.stringify({ tool: "screen", arguments: { steps: '[{"action":"click"}]' } });
    expect(parseModelOutput(raw, tools)).toEqual({
      kind: "tool",
      name: "screen",
      arguments: { steps: [{ action: "click" }] },
    });
  });

  it("rejects arguments that break the client schema so the repair path can retry", () => {
    const raw = JSON.stringify({
      tool: "screen",
      arguments: { steps: [{ action: "zoom", w: 5000 }] },
    });
    const parsed = parseModelOutput(raw, tools);
    expect(parsed).toHaveProperty("error");
    expect((parsed as { error: string }).error).toContain("schema");
  });

  it("does not validate when the client sent no parameters schema", () => {
    const raw = JSON.stringify({ tool: "screen", arguments: { anything: true } });
    expect(parseModelOutput(raw, [{ function: { name: "screen" } }])).toMatchObject({
      kind: "tool",
    });
  });
});

describe("prompt hardening", () => {
  it("tells the model client tools are not callable natively, without naming a client", () => {
    const { text } = messagesToPrompt([{ role: "user", content: "hi" }], JSON.stringify(tools));
    expect(text).toContain("not callable in your own environment");
    expect(text).toContain('{"tool":"<name>","arguments":{...}}');
  });

  it("tells the model not to use SDK built-in tools to inspect attachments", () => {
    const { text } = messagesToPrompt([{ role: "user", content: "hi" }], JSON.stringify(tools));
    expect(text).toContain("saved to disk and can be read with tools, ignore that note");
    expect(text).toContain("Built-in tools of your own runtime are not available here");
  });

  it("names no built-in tool, so a client tool with the same name is not discouraged", () => {
    const declared = [
      { type: "function", function: { name: "desktop", parameters: { type: "object" } } },
    ];
    const { text } = messagesToPrompt([{ role: "user", content: "hi" }], JSON.stringify(declared));
    const note = text.slice(text.indexOf("Runtime note:"));
    expect(note.length).toBeGreaterThan(0);
    for (const name of ["Read", "Grep", "Glob", "LS", "Shell", "Desktop", "Edit", "Write"]) {
      expect(note).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(text).toContain('"name":"desktop"');
  });

  it("adds no tool instructions when the request has no tools", () => {
    const { text } = messagesToPrompt([{ role: "user", content: "hi" }], null);
    expect(text).not.toContain("not callable");
    expect(text).not.toContain("built-in tools");
  });
});
