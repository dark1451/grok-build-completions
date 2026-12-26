import { describe, expect, it } from "vitest";
import { scanToolEnvelope } from "./json-text-stream.js";

describe("scanToolEnvelope", () => {
  it("stays pending until the envelope key is known", () => {
    expect(scanToolEnvelope("").kind).toBe("pending");
    expect(scanToolEnvelope("  {").kind).toBe("pending");
    expect(scanToolEnvelope('{"te').kind).toBe("pending");
    expect(scanToolEnvelope('{"to').kind).toBe("pending");
  });

  it("decodes a partial text envelope", () => {
    expect(scanToolEnvelope('{"text":"Hel')).toEqual({ kind: "text", text: "Hel", closed: false });
    expect(scanToolEnvelope('{"text": "Hello"}')).toEqual({
      kind: "text",
      text: "Hello",
      closed: true,
    });
  });

  it("decodes escapes and waits for incomplete escapes", () => {
    expect(scanToolEnvelope('{"text":"a\\nb\\"c').text).toBe('a\nb"c');
    expect(scanToolEnvelope('{"text":"ab' + "\\").text).toBe("ab");
    expect(scanToolEnvelope('{"text":"x\\u0041y').text).toBe("xAy");
    expect(scanToolEnvelope('{"text":"x\\u00').text).toBe("x");
  });

  it("classifies tool envelopes and plain text", () => {
    expect(scanToolEnvelope('{"tool":"get_weather","arguments":{}}').kind).toBe("tool");
    expect(scanToolEnvelope("안녕하세요").kind).toBe("plain");
    expect(scanToolEnvelope('```json\n{"text":"hi').text).toBe("hi");
  });
});
