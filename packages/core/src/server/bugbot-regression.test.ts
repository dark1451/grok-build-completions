import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockSdkAdapter } from "../adapter/mock-sdk-adapter.js";
import { resolveModelId } from "../adapter/types.js";
import { runCheck } from "../check/run-check.js";
import { loadDefaultProfile } from "../config/load-config.js";
import { writeLock } from "../lifecycle/lock.js";
import { messagesToPrompt } from "../openai/prompt-builder.js";
import { isTokenExpiryOption } from "../tokens/expiry.js";
import { TokenStore } from "../tokens/store.js";
import { createHttpServer } from "./http-server.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function tempProfile(port: number, extra: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-bugbot-"));
  dirs.push(dir);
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
  const { plain } = store.create("default", "test", "12m");
  return { dir, configPath, profile, store, token: plain };
}

function nextPort(base: number): number {
  return base + Math.floor(Math.random() * 90);
}

const tools = [
  {
    type: "function",
    function: { name: "get_weather", parameters: { type: "object", properties: {} } },
  },
];

async function streamChat(port: number, token: string, body: unknown): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return res.text();
}

function contentOf(raw: string): string {
  let out = "";
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const ev = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> };
    out += ev.choices?.[0]?.delta?.content ?? "";
  }
  return out;
}

describe("Bugbot regression", () => {
  it("includes tool_call_id in the prompt", () => {
    const { text } = messagesToPrompt(
      [
        { role: "assistant", tool_calls: [{ id: "call_1" }] },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
      ],
      null,
    );
    expect(text).toContain("(tool_call_id) call_1");
  });

  it("does not resolve prototype property names through modelMap", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(resolveModelId(name, "grok-4.7", {}).id).toBe(name);
    }
    expect(resolveModelId("fast", "grok-4.7", { fast: { id: "grok-fast" } }).id).toBe("grok-fast");
  });

  it("accepts only known token expiry options", () => {
    for (const v of ["3m", "6m", "12m", "never"]) expect(isTokenExpiryOption(v)).toBe(true);
    for (const v of ["1y", "", "12M", "forever"]) expect(isTokenExpiryOption(v)).toBe(false);
  });

  it("rejects unsupported image URL schemes with 400", async () => {
    const port = nextPort(48_600);
    const { profile, store, token } = tempProfile(port);
    let called = false;
    const adapter = new MockSdkAdapter({
      responder: () => {
        called = true;
        return JSON.stringify({ text: "x" });
      },
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      for (const url of ["file:///tmp/a.png", "blob:abc", "images/a.png"]) {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
          }),
        });
        expect(res.status).toBe(400);
      }
      expect(called).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it("answers 400 for a malformed Host header and keeps serving", async () => {
    const port = nextPort(48_700);
    const { profile, store, token } = tempProfile(port);
    const handle = await createHttpServer({
      profile,
      adapter: new MockSdkAdapter(),
      tokenStore: store,
    });
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(port, "127.0.0.1", () => {
          sock.write("GET /v1/models HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n");
        });
        let buf = "";
        sock.on("data", (c) => {
          buf += c.toString();
        });
        sock.on("close", () => resolve(buf));
        sock.on("error", reject);
        setTimeout(() => {
          sock.destroy();
          resolve(buf);
        }, 3000);
      });
      expect(raw.startsWith("HTTP/1.1 400")).toBe(true);
      const ok = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(ok.status).toBe(200);
    } finally {
      await handle.close();
    }
  });

  it("bounds GET /v1/models by modelsTimeoutMs even if the SDK call ignores the signal", async () => {
    const port = nextPort(48_800);
    const { profile, store, token } = tempProfile(port, { modelsTimeoutMs: 100 });
    const adapter = new MockSdkAdapter();
    adapter.listModels = () =>
      new Promise((resolve) => setTimeout(() => resolve([{ id: "late" }]), 1500));
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const started = Date.now();
      const res = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(504);
      expect(Date.now() - started).toBeLessThan(1200);
    } finally {
      await handle.close();
    }
  });

  it("gbc check passes the port item while this profile's server is running", async () => {
    const port = nextPort(48_900);
    const { dir, configPath, profile, store } = tempProfile(port);
    const adapter = new MockSdkAdapter();
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      writeLock(dir, profile.name, port);
      const running = await runCheck({ configPath }, adapter);
      const portItem = running.items.find((i) => i.name === "port");
      expect(portItem?.ok).toBe(true);
      expect(running.ok).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it("does not append a repair answer after streamed content", async () => {
    const port = nextPort(49_000);
    const { profile, store, token } = tempProfile(port);
    let calls = 0;
    const adapter = new MockSdkAdapter({
      responder: () => {
        calls++;
        return calls === 1 ? '{"text":"Hello' : JSON.stringify({ text: "Hello repaired" });
      },
      chunksFor: (text) => [text],
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const raw = await streamChat(port, token, {
        stream: true,
        messages: [{ role: "user", content: "Hi" }],
        tools,
      });
      expect(contentOf(raw)).toBe("Hello");
      expect(raw).not.toContain("repaired");
      expect(raw).toContain('"error"');
      expect(calls).toBe(1);
    } finally {
      await handle.close();
    }
  });

  it("does not emit tool_calls after plain text was streamed", async () => {
    const port = nextPort(49_100);
    const { profile, store, token } = tempProfile(port);
    const mixed = `Sure. ${JSON.stringify({ tool: "get_weather", arguments: {} })}`;
    const adapter = new MockSdkAdapter({ responder: () => mixed, chunksFor: (text) => [text] });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const raw = await streamChat(port, token, {
        stream: true,
        messages: [{ role: "user", content: "Hi" }],
        tools,
      });
      expect(raw).not.toContain('"tool_calls"');
      expect(raw).toContain('"error"');
    } finally {
      await handle.close();
    }
  });

  it("does not emit a recovered tool call after text envelope content was streamed", async () => {
    const port = nextPort(49_300);
    const { profile, store, token } = tempProfile(port);
    const mixed = [
      JSON.stringify({ text: "Checking the screen." }),
      JSON.stringify({ tool: "Read", arguments: { path: "/tmp/a.jpg" } }),
      JSON.stringify({ tool: "get_weather", arguments: {} }),
    ].join("\n");
    const adapter = new MockSdkAdapter({ responder: () => mixed, chunksFor: (text) => [text] });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const raw = await streamChat(port, token, {
        stream: true,
        messages: [{ role: "user", content: "Hi" }],
        tools,
      });
      expect(contentOf(raw)).toBe("Checking the screen.");
      expect(raw).not.toContain('"tool_calls"');
      expect(raw).toContain('"error"');
    } finally {
      await handle.close();
    }
  });
});
