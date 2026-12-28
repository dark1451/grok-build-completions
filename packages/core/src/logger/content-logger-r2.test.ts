import { describe, expect, it } from "vitest";
import { redactString, sanitizeForContentLog } from "../logger/content-logger.js";

const B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";

describe("bugbot round 2 redaction", () => {
  it("redacts secrets embedded in prompt-like text, including escaped JSON", () => {
    const prompt =
      '[ASSISTANT]\n(tool_calls) [{"function":{"name":"login","arguments":"{\\"user\\":\\"a\\",\\"password\\":\\"hunter2\\"}"}}]\n';
    const out = redactString(prompt);
    expect(out).not.toContain("hunter2");
    expect(out).toContain('\\"user\\":\\"a\\"');
    const deeper = 'x {"arguments":"{\\\\"api_key\\\\":\\\\"sk-123\\\\"}"} y';
    expect(redactString(deeper)).not.toContain("sk-123");
    const fenced = '```json\n{"token": "abc123", "ok": true}\n```';
    const f = redactString(fenced);
    expect(f).not.toContain("abc123");
    expect(f).toContain('"ok": true');
  });

  it("keeps non-secret fields and plain quoted words intact", () => {
    expect(redactString('{"user":"a"}')).toBe('{"user":"a"}');
    expect(redactString('say "password" please')).toBe('say "password" please');
  });

  it("redacts two data URLs separated by a newline independently", () => {
    const out = redactString(`data:image/png;base64,${B64}\ndata:image/jpeg;base64,${B64}QQ`);
    expect(out).not.toContain("iVBOR");
    expect(out.match(/\[image omitted/g)?.length).toBe(2);
    expect(out).toContain("image/jpeg");
  });

  it("redacts data URLs wrapped with JSON-escaped line breaks", () => {
    const text = `x data:image/png;base64,${B64.slice(0, 20)}\\n${B64.slice(20)}\\nnext`;
    const out = redactString(text);
    expect(out).not.toContain(B64.slice(0, 20));
    expect(out).not.toContain(B64.slice(20));
  });

  it("does not swallow the next line after a padded data URL", () => {
    const out = redactString("data:image/png;base64,iVBORw0KGgo=\nAvailable tools follow");
    expect(out).toContain("\nAvailable tools follow");
  });

  it("sanitizes objects containing embedded secrets", () => {
    const out = JSON.stringify(
      sanitizeForContentLog({ sdkPrompt: 'text {"password":"hunter2"} end' }),
    );
    expect(out).not.toContain("hunter2");
  });
  it("redacts object and array values of embedded secret fields", () => {
    const a = redactString('before {"token": {"value": "abc123", "n": 1}, "ok": true} after');
    expect(a).not.toContain("abc123");
    expect(a).toContain('"ok": true');
    expect(a).toContain("after");
    const b = redactString('x {"password": ["p1", {"q": "p2"}], "user": "u"} y');
    expect(b).not.toContain("p1");
    expect(b).not.toContain("p2");
    expect(b).toContain('"user": "u"');
  });

  it("treats deeply escaped line breaks as wraps", () => {
    const bs = "\\\\";
    const text =
      `x data:image/png;base64,${B64.slice(0, 20)}${bs}${bs}${bs}${bs}${bs}n${B64.slice(20)}` +
      "\nend";
    const out = redactString(text);
    expect(out).not.toContain(B64.slice(20));
  });
  it("redacts escaped secret objects whose strings contain brackets", () => {
    const prompt =
      '(tool_calls) [{"function":{"arguments":"{\\"token\\":{\\"v\\":\\"a}b\\",\\"w\\":\\"SECRET2\\"},\\"ok\\":1}"}}]';
    const out = redactString(prompt);
    expect(out).not.toContain("SECRET2");
    expect(out).not.toContain("a}b");
    expect(out).toContain('\\"ok\\":1');
  });
  it("redacts compound secret field names", () => {
    const out = JSON.stringify(
      sanitizeForContentLog({
        refresh_token: "r1",
        client_secret: "c1",
        private_key: "p1",
        nested: { id_token: "i1" },
      }),
    );
    for (const s of ["r1", "c1", "p1", "i1"]) expect(out).not.toContain(s);
    expect(redactString('x {"refresh_token": "r2"} y')).not.toContain("r2");
  });

  it("ends a secret value that finishes with an escaped backslash at its closing quote", () => {
    const bs = String.fromCharCode(92);
    const text = '{"password": "abc' + bs + bs + '", "keep": "visible"}';
    const out = redactString("prefix " + text + " suffix");
    expect(out).not.toContain("abc");
    expect(out).toContain('"keep": "visible"');
    expect(out).toContain("suffix");
  });
  it("keeps short words after a space following an unpadded data URL", () => {
    const out = redactString(`"data:image/png;base64,${B64} ab cd" next`);
    expect(out).toContain(" ab cd");
    expect(out).toContain("next");
  });

  it("redacts escaped secret values that contain escaped quotes", () => {
    const bs = String.fromCharCode(92);
    const q1 = bs + '"'; // escaped delimiter at level 1
    const innerQuote = bs + bs + bs + '"'; // a quote inside the level-1 value
    const prompt =
      '(tool_calls) [{"arguments":"{' +
      q1 +
      "password" +
      q1 +
      ":" +
      q1 +
      "ab" +
      innerQuote +
      "cdSECRET" +
      q1 +
      "," +
      q1 +
      "ok" +
      q1 +
      ':1}"}]';
    expect(prompt).toContain("ab" + bs + bs + bs + '"cdSECRET');
    const out = redactString(prompt);
    expect(out).not.toContain("cdSECRET");
    expect(out).toContain(q1 + "ok" + q1 + ":1");
    const plain = 'x {"password": "ab' + bs + '"cdPLAIN", "ok": 2} y';
    const o2 = redactString(plain);
    expect(o2).not.toContain("cdPLAIN");
    expect(o2).toContain('"ok": 2');
  });

  it("does not redact token count fields", () => {
    const out = JSON.stringify(
      sanitizeForContentLog({
        max_tokens: 100,
        usage: { prompt_tokens: 7, total_tokens: 9 },
        refresh_token: "r9",
      }),
    );
    expect(out).toContain('"max_tokens":100');
    expect(out).toContain('"prompt_tokens":7');
    expect(out).toContain('"total_tokens":9');
    expect(out).not.toContain("r9");
    expect(redactString('schema {"max_tokens": 55, "api_token": "t55"}')).toContain(
      '"max_tokens": 55',
    );
    expect(redactString('schema {"max_tokens": 55, "api_token": "t55"}')).not.toContain("t55");
  });
  it("redacts plural secret field names but keeps token counts", () => {
    const out = JSON.stringify(
      sanitizeForContentLog({
        passwords: "pw1",
        api_keys: "ak1",
        credentials: "cr1",
        client_secrets: "cs1",
        refresh_tokens: "rt1",
        max_tokens: 42,
      }),
    );
    for (const s of ["pw1", "ak1", "cr1", "cs1", "rt1"]) expect(out).not.toContain(s);
    expect(out).toContain('"max_tokens":42');
    expect(redactString('x {"credentials": "cr2"} y')).not.toContain("cr2");
  });

  it("keeps prose after a secret value whose closing quote is followed by punctuation", () => {
    const out = redactString('the field "password": "hunter2". Then the user clicked OK (done)');
    expect(out).not.toContain("hunter2");
    expect(out).toContain("Then the user clicked OK (done)");
  });
  it("keeps text after a secret whose closing quote is followed by a space", () => {
    const out = redactString(
      'note "password": "hun ter2 tailSECRET" and more words\nnext line stays',
    );
    expect(out).not.toContain("tailSECRET");
    expect(out).toContain("more words");
    expect(out).toContain("next line stays");
  });
  it("does not end an escaped secret at the next escaped value that starts with a backslash", () => {
    const bs = String.fromCharCode(92);
    const q1 = bs + '"';
    const text =
      "{" +
      q1 +
      "password" +
      q1 +
      ":" +
      q1 +
      "first" +
      q1 +
      "." +
      "," +
      q1 +
      "token" +
      q1 +
      ":" +
      q1 +
      bs +
      bs +
      "tailSECRET" +
      q1 +
      "}";
    const out = redactString("prompt " + text);
    expect(out).not.toContain("tailSECRET");
  });
  it("does not end an escaped secret at the next escaped value that starts with a comma, brace, or bracket", () => {
    const bs = String.fromCharCode(92);
    const q1 = bs + '"';
    for (const start of [",", "}", "]"]) {
      const text =
        "{" +
        q1 +
        "password" +
        q1 +
        ":" +
        q1 +
        "first" +
        q1 +
        "." +
        "," +
        q1 +
        "token" +
        q1 +
        ":" +
        q1 +
        start +
        "tailSECRET" +
        q1 +
        "}";
      const out = redactString("prompt " + text);
      expect(out).not.toContain("tailSECRET");
    }
  });

  it("still keeps the field after an escaped secret that ends normally", () => {
    const bs = String.fromCharCode(92);
    const q1 = bs + '"';
    const text =
      "{" +
      q1 +
      "password" +
      q1 +
      ":" +
      q1 +
      "firstSECRET" +
      q1 +
      "," +
      q1 +
      "model" +
      q1 +
      ":" +
      q1 +
      "composer" +
      q1 +
      "}";
    const out = redactString("prompt " + text);
    expect(out).not.toContain("firstSECRET");
    expect(out).toContain("composer");
  });
  it("redacts escaped secrets whose value contains a quote followed by a comma", () => {
    const samples = [
      { password: 'ab",cdSECRET', model: "KEEP" },
      { password: 'ab\\",cdSECRET', model: "KEEP" },
    ];
    for (const sample of samples) {
      let text = JSON.stringify(sample);
      for (let depth = 0; depth < 4; depth++) {
        const out = redactString("prompt " + text);
        expect(out).not.toContain("cdSECRET");
        expect(out).toContain("KEEP");
        text = JSON.stringify(text);
      }
    }
  });

  it("keeps the next field when a secret value ends with a comma or colon", () => {
    for (const sample of [
      { password: "ends,", model: "KEEP" },
      { password: "ends:", model: "KEEP" },
    ]) {
      let text = JSON.stringify(sample);
      for (let depth = 0; depth < 3; depth++) {
        const out = redactString("prompt " + text);
        expect(out).not.toContain("ends");
        expect(out).toContain("KEEP");
        text = JSON.stringify(text);
      }
    }
  });

  it("redacts a later secret whose opening quote follows a line break", () => {
    const bs = String.fromCharCode(92);
    const q1 = bs + '"';
    const text =
      "prompt {" +
      q1 +
      "password" +
      q1 +
      ":" +
      q1 +
      "first" +
      q1 +
      ".," +
      q1 +
      "token" +
      q1 +
      ":\n" +
      q1 +
      ",tailSECRET" +
      q1 +
      "}";
    expect(text).toContain(":\n" + q1);
    expect(redactString(text)).not.toContain("tailSECRET");
  });

  it("keeps the next field when an escaped secret is followed by an escaped newline", () => {
    const bs = String.fromCharCode(92);
    const q1 = bs + '"';
    const text =
      "{" +
      q1 +
      "password" +
      q1 +
      ":" +
      q1 +
      "abcSECRET" +
      q1 +
      bs +
      "n" +
      q1 +
      "model" +
      q1 +
      ":" +
      q1 +
      "KEEP" +
      q1 +
      "}";
    const out = redactString(text);
    expect(out).not.toContain("abcSECRET");
    expect(out).toContain("KEEP");
  });
});
