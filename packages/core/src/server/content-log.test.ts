import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockSdkAdapter } from "../adapter/mock-sdk-adapter.js";
import { loadDefaultProfile } from "../config/load-config.js";
import {
  base64ByteLength,
  ContentLogger,
  redactString,
  resolveContentLogPath,
  sanitizeForContentLog,
} from "../logger/content-logger.js";
import { TokenStore } from "../tokens/store.js";
import { createHttpServer } from "./http-server.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-content-"));
  dirs.push(dir);
  return dir;
}

function tempProfile(port: number, extra: Record<string, unknown> = {}) {
  const dir = tempDir();
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaultProfile: "default",
      profiles: {
        default: { host: "127.0.0.1", port, model: "grok-4.7", logLevel: "error", ...extra },
      },
    }),
  );
  process.env.GROK_BUILD_API_KEY = "test-key";
  const profile = loadDefaultProfile({ configPath, port });
  const store = new TokenStore(dir);
  const { plain } = store.create("default", "opensky", "12m");
  return { dir, profile, store, token: plain };
}

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_URL = `data:image/png;base64,${PNG_B64}`;

function readRecords(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function post(
  port: number,
  token: string,
  body: unknown,
): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

const desktopTools = [
  {
    type: "function",
    function: {
      name: "desktop",
      description: "Control the desktop",
      parameters: { type: "object", properties: { steps: { type: "array" } } },
    },
  },
];

describe("content log redaction", () => {
  it("replaces base64 data URLs with mime type and byte length", () => {
    const out = redactString(`see ${PNG_URL} end`);
    const bytes = Buffer.from(PNG_B64, "base64").length;
    expect(out).toBe(`see [image omitted: image/png; ${bytes} bytes] end`);
    expect(out).not.toContain("iVBOR");
    expect(base64ByteLength(PNG_B64)).toBe(bytes);
  });

  it("redacts bearer tokens and key-looking strings", () => {
    expect(redactString("Authorization: Bearer abc.DEF-123")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactString("key crsr_abcdefghijklmnopqrstuvwxyz")).toBe("key [REDACTED]");
  });

  it("redacts base64 data URLs that contain whitespace or line breaks", () => {
    const wrapped = `data:image/png;base64, ${PNG_B64.slice(0, 20)}\n${PNG_B64.slice(20, 40)}\r\n${PNG_B64.slice(40)}`;
    const out = redactString(`before ${wrapped} after`);
    expect(out).not.toContain(PNG_B64.slice(0, 20));
    expect(out).not.toContain(PNG_B64.slice(40));
    expect(out).toContain("[image omitted: image/png;");
    expect(out.startsWith("before ")).toBe(true);
    expect(out.endsWith(" after")).toBe(true);
  });

  it("redacts bearer tokens that contain characters outside the base64url set", () => {
    expect(redactString("sent Bearer abc:def!ghi#jkl end")).toBe("sent Bearer [REDACTED] end");
  });

  it("redacts secret-named fields inside JSON strings such as tool call arguments", () => {
    const out = sanitizeForContentLog({
      tool_calls: [
        {
          function: { name: "login", arguments: '{"user":"a","password":"hunter2","api_key":"k"}' },
        },
      ],
    }) as { tool_calls: Array<{ function: { arguments: string } }> };
    const args = out.tool_calls[0]?.function.arguments ?? "";
    expect(args).not.toContain("hunter2");
    expect(args).not.toContain('"k"');
    expect(args).toContain('"user":"a"');
  });

  it("resolves off / default / explicit paths", () => {
    expect(resolveContentLogPath(undefined, "/s")).toBeNull();
    expect(resolveContentLogPath(false, "/s")).toBeNull();
    expect(resolveContentLogPath(true, "/s")).toBe(path.join("/s", "request-content.jsonl"));
    expect(resolveContentLogPath("x.jsonl", "/s")).toBe(path.resolve("x.jsonl"));
  });

  it("rotates when the size cap is reached", () => {
    const file = path.join(tempDir(), "c.jsonl");
    const logger = new ContentLogger(file, { maxBytes: 200 });
    for (let i = 0; i < 10; i++) {
      logger.write({ i, pad: "x".repeat(50) });
    }
    expect(fs.existsSync(`${file}.1`)).toBe(true);
    expect(fs.statSync(file).size).toBeLessThanOrEqual(200);
  });
});

it("does not throw when the error callback itself throws", () => {
  const dir = tempDir();
  const logger = new ContentLogger(dir, {
    onError: () => {
      throw new Error("callback failed");
    },
  });
  expect(() => logger.write({ a: 1 })).not.toThrow();
});

describe("content log via HTTP", () => {
  it("is off by default and writes no file", async () => {
    const port = 48_300 + Math.floor(Math.random() * 100);
    const { dir, profile, store, token } = tempProfile(port);
    expect(profile.logContentPath).toBeNull();
    const handle = await createHttpServer({
      profile,
      adapter: new MockSdkAdapter([{ id: "grok-4.7" }], () => "OK"),
      tokenStore: store,
    });
    try {
      const r = await post(port, token, { messages: [{ role: "user", content: "Say OK" }] });
      expect(r.status).toBe(200);
    } finally {
      await handle.close();
    }
    const found = fs
      .readdirSync(dir, { recursive: true })
      .map(String)
      .filter((f) => f.includes("request-content"));
    expect(found).toEqual([]);
  });

  it("logs request, SDK prompt with tool instructions, raw output and tool_calls", async () => {
    const port = 48_500 + Math.floor(Math.random() * 100);
    const logFile = path.join(tempDir(), "content.jsonl");
    const { profile, store, token } = tempProfile(port, { logContent: logFile });
    expect(profile.logContentPath).toBe(path.resolve(logFile));
    const raw = JSON.stringify({
      tool: "desktop",
      arguments: { steps: [{ action: "click", coordinate: [500, 500], effect: "left" }] },
    });
    const prompts: string[] = [];
    const adapter = new MockSdkAdapter([{ id: "grok-4.7" }], (req) => {
      prompts.push(req.prompt);
      return raw;
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r = await post(port, token, {
        model: "grok-4.7",
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: PNG_URL } },
              { type: "text", text: `click it, my token is Bearer ${token}` },
            ],
          },
        ],
        tools: desktopTools,
      });
      expect(r.status).toBe(200);
    } finally {
      await handle.close();
    }
    const text = fs.readFileSync(logFile, "utf8");
    expect(text).not.toContain(PNG_B64.slice(0, 40));
    expect(text).not.toContain(token);
    expect(text).not.toContain("test-key");
    const [rec] = readRecords(logFile);
    expect(typeof rec?.requestId).toBe("string");
    expect(rec?.requestedModel).toBe("grok-4.7");
    expect(rec?.tools).toEqual([
      {
        type: "function",
        name: "desktop",
        description: "Control the desktop",
        parameters: { type: "object", properties: { steps: { type: "array" } } },
      },
    ]);
    const messages = rec?.messages as Array<{ content: Array<Record<string, unknown>> }>;
    const img = messages[0]?.content[0] as { image_url: { url: string } };
    expect(img.image_url.url).toMatch(/^\[image omitted: image\/png; \d+ bytes\]$/);
    const attempts = rec?.attempts as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.sdkPrompt).toBe(prompts[0]?.replace(token, "[REDACTED]"));
    expect(String(attempts[0]?.sdkPrompt)).toContain("Available tools (JSON Schema):");
    expect(String(attempts[0]?.sdkPrompt)).toContain('{"tool":"<name>","arguments":{...}}');
    expect(attempts[0]?.sdkImages).toEqual([
      { mimeType: "image/png", bytes: Buffer.from(PNG_B64, "base64").length },
    ]);
    expect(attempts[0]?.rawOutput).toBe(raw);
    expect(rec?.result).toMatchObject({ kind: "tool_calls", finish_reason: "tool_calls" });
  });

  it("records repair retries and a plain-text answer to a tool request", async () => {
    const port = 48_700 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port, { logContent: true });
    expect(profile.logContentPath).toBe(path.join(profile.stateDir, "request-content.jsonl"));
    let calls = 0;
    const adapter = new MockSdkAdapter([{ id: "grok-4.7" }], () => {
      calls++;
      return calls === 1
        ? "not json at all"
        : JSON.stringify({ text: "desktop tool is not available" });
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r = await post(port, token, {
        messages: [{ role: "user", content: "do it" }],
        tools: desktopTools,
      });
      expect(r.status).toBe(200);
    } finally {
      await handle.close();
    }
    const [rec] = readRecords(profile.logContentPath as string);
    const attempts = rec?.attempts as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.repair).toBe(false);
    expect(attempts[0]?.rawOutput).toBe("not json at all");
    expect(attempts[0]?.error).toBe("Model output is not valid JSON");
    expect(attempts[1]?.repair).toBe(true);
    expect(String(attempts[1]?.sdkPrompt)).toContain("Previous response failed validation");
    expect(rec?.result).toMatchObject({
      kind: "text",
      content: "desktop tool is not available",
    });
  });

  it("logs streaming requests too", async () => {
    const port = 48_900 + Math.floor(Math.random() * 100);
    const logFile = path.join(tempDir(), "s.jsonl");
    const { profile, store, token } = tempProfile(port, { logContent: logFile });
    const handle = await createHttpServer({
      profile,
      adapter: new MockSdkAdapter([{ id: "grok-4.7" }], () => "hello"),
      tokenStore: store,
    });
    try {
      const r = await post(port, token, {
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      });
      expect(r.status).toBe(200);
    } finally {
      await handle.close();
    }
    const [rec] = readRecords(logFile);
    expect(rec?.stream).toBe(true);
    const attempts = rec?.attempts as Array<Record<string, unknown>>;
    expect(attempts[0]?.rawOutput).toBe("hello");
    expect(rec?.result).toMatchObject({ kind: "text", content: "hello" });
  });

  it("--log-content override enables logging and can turn a profile setting off", () => {
    const dir = tempDir();
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({ defaultProfile: "default", profiles: { default: { logContent: true } } }),
    );
    expect(loadDefaultProfile({ configPath, logContent: false }).logContentPath).toBeNull();
    fs.writeFileSync(
      configPath,
      JSON.stringify({ defaultProfile: "default", profiles: { default: {} } }),
    );
    const p = loadDefaultProfile({ configPath, logContent: true });
    expect(p.logContentPath).toBe(path.join(p.stateDir, "request-content.jsonl"));
  });
});
