import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockSdkAdapter } from "../adapter/mock-sdk-adapter.js";
import { loadDefaultProfile } from "../config/load-config.js";
import { TokenStore } from "../tokens/store.js";
import { createHttpServer } from "./http-server.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function tempProfile(port: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-native-"));
  dirs.push(dir);
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaultProfile: "default",
      profiles: { default: { host: "127.0.0.1", port, model: "grok-4.7", logLevel: "error" } },
    }),
  );
  process.env.GROK_BUILD_API_KEY = "test-key";
  const profile = loadDefaultProfile({ configPath, port });
  const store = new TokenStore(dir);
  const { plain } = store.create("default", "client", "12m");
  return { profile, store, token: plain };
}

const tools = [
  {
    type: "function",
    function: {
      name: "screen",
      parameters: {
        type: "object",
        required: ["steps"],
        properties: {
          steps: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: { w: { type: "number", minimum: 0, maximum: 1000 } },
            },
          },
        },
      },
    },
  },
];

async function post(port: number, token: string, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

function sseEvents(raw: string): Array<Record<string, unknown>> {
  return raw
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
}

type Choice = {
  delta?: {
    content?: string;
    tool_calls?: Array<{ function: { name: string; arguments: string } }>;
  };
  finish_reason: string | null;
};

describe("native tool calls from the SDK", () => {
  it("returns tool_calls with finish_reason tool_calls (non-streaming)", async () => {
    const port = 46_100 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    let seenTools: unknown;
    const adapter = new MockSdkAdapter({
      responder: (req) => {
        seenTools = req.tools;
        return '{"text":"the tool is unavailable"}';
      },
      nativeToolCallsFor: () => [{ name: "screen", arguments: { steps: '[{"w": 280}]' } }],
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r = await post(port, token, {
        messages: [{ role: "user", content: "go" }],
        tools,
      });
      expect(r.status).toBe(200);
      const json = JSON.parse(r.text);
      expect(json.choices[0].finish_reason).toBe("tool_calls");
      expect(json.choices[0].message.content).toBeNull();
      expect(json.choices[0].message.tool_calls[0].function).toEqual({
        name: "screen",
        arguments: JSON.stringify({ steps: [{ w: 280 }] }),
      });
      expect(seenTools).toEqual(tools);
    } finally {
      await handle.close();
    }
  });

  it("streams tool_calls with finish_reason tool_calls and drops the refusal text", async () => {
    const port = 46_250 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter({
      responder: () => '{"text":"the tool is unavailable"}',
      chunksFor: () => [],
      nativeToolCallsFor: () => [{ name: "screen", arguments: { steps: [{ w: 10 }] } }],
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r = await post(port, token, {
        stream: true,
        messages: [{ role: "user", content: "go" }],
        tools,
      });
      expect(r.status).toBe(200);
      const choices = sseEvents(r.text).map((e) => (e.choices as Choice[])[0]);
      const calls = choices.flatMap((c) => c.delta?.tool_calls ?? []);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.function.arguments).toBe(JSON.stringify({ steps: [{ w: 10 }] }));
      expect(choices.at(-1)?.finish_reason).toBe("tool_calls");
      expect(r.text).not.toContain("unavailable");
      expect(r.text).toContain("data: [DONE]");
    } finally {
      await handle.close();
    }
  });

  it("still returns tool_calls when a plain preamble was streamed before the native call", async () => {
    const port = 46_400 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter({
      responder: () => "Checking the screen first.",
      chunksFor: (t) => [t],
      nativeToolCallsFor: () => [{ name: "screen", arguments: { steps: [{ w: 10 }] } }],
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r = await post(port, token, {
        stream: true,
        messages: [{ role: "user", content: "go" }],
        tools,
      });
      expect(r.text).toContain('"tool_calls"');
      expect(r.text).toContain('"finish_reason":"tool_calls"');
    } finally {
      await handle.close();
    }
  });

  it("repairs invalid native arguments through the existing retry path", async () => {
    const port = 46_550 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter({
      responder: () =>
        adapter.calls === 1
          ? JSON.stringify({ text: "the tool is unavailable" })
          : JSON.stringify({ tool: "screen", arguments: { steps: [{ w: 5 }] } }),
      nativeToolCallsFor: (_req, i) =>
        i === 0 ? [{ name: "screen", arguments: { steps: [{ w: 5000 }] } }] : undefined,
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r = await post(port, token, {
        messages: [{ role: "user", content: "go" }],
        tools,
      });
      expect(r.status).toBe(200);
      const json = JSON.parse(r.text);
      expect(json.choices[0].message.tool_calls[0].function.arguments).toBe(
        JSON.stringify({ steps: [{ w: 5 }] }),
      );
      expect(adapter.calls).toBe(2);
    } finally {
      await handle.close();
    }
  });

  it("ignores native calls to tools the client did not declare", async () => {
    const port = 46_700 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter({
      responder: () => JSON.stringify({ text: "hello" }),
      nativeToolCallsFor: () => [{ name: "Read", arguments: { path: "x" } }],
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r = await post(port, token, {
        messages: [{ role: "user", content: "go" }],
        tools,
      });
      const json = JSON.parse(r.text);
      expect(json.choices[0].finish_reason).toBe("stop");
      expect(json.choices[0].message.content).toBe("hello");
    } finally {
      await handle.close();
    }
  });
});
