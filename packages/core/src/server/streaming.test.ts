import fs from "node:fs";
import http from "node:http";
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-stream-"));
  dirs.push(dir);
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        defaultProfile: "default",
        profiles: { default: { host: "127.0.0.1", port, model: "grok-4.7", logLevel: "error" } },
      },
      null,
      2,
    ),
  );
  process.env.GROK_BUILD_API_KEY = "test-key";
  const profile = loadDefaultProfile({ configPath, port });
  const store = new TokenStore(dir);
  const { plain } = store.create("default", "opensky", "12m");
  return { profile, store, token: plain };
}

interface SseChunk {
  delta?: { role?: string; content?: string };
  finish_reason: string | null;
}

function parseSsePayloads(raw: string): unknown[] {
  const out: unknown[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) {
      continue;
    }
    const data = line.slice(6);
    if (data === "[DONE]") {
      continue;
    }
    out.push(JSON.parse(data) as unknown);
  }
  return out;
}

function contentPieces(events: unknown[]): string[] {
  const pieces: string[] = [];
  for (const ev of events) {
    const chunk = ev as { choices?: Array<{ delta?: { content?: string } }> };
    const c = chunk.choices?.[0]?.delta?.content;
    if (typeof c === "string" && c.length > 0) {
      pieces.push(c);
    }
  }
  return pieces;
}

describe("streaming SSE", () => {
  it("emits multiple ordered content chunks without duplicating text", async () => {
    const port = 48_200 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter({
      responder: () => "HELLO",
      chunksFor: () => ["HE", "LL", "O"],
      chunkDelayMs: 30,
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          messages: [{ role: "user", content: "Hi" }],
        }),
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body.trimEnd().endsWith("data: [DONE]")).toBe(true);
      const events = parseSsePayloads(body);
      const pieces = contentPieces(events);
      expect(pieces).toEqual(["HE", "LL", "O"]);
      expect(pieces.join("")).toBe("HELLO");
      const roleIdx = events.findIndex(
        (e) => (e as { choices?: Array<{ delta?: { role?: string } }> }).choices?.[0]?.delta?.role,
      );
      expect(roleIdx).toBeGreaterThanOrEqual(0);
      const finish = events.at(-1) as SseChunk;
      expect(
        (finish as { choices: Array<{ finish_reason: string }> }).choices[0].finish_reason,
      ).toBe("stop");
    } finally {
      await handle.close();
    }
  });

  it("delivers the first content chunk before the mock finishes all chunks", async () => {
    const port = 48_300 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter({
      responder: () => "AB",
      chunksFor: () => ["A", "B"],
      chunkDelayMs: 80,
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const controller = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          messages: [{ role: "user", content: "Hi" }],
        }),
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (!reader) {
        throw new Error("missing response body");
      }
      const decoder = new TextDecoder();
      let buf = "";
      const deadline = Date.now() + 3000;
      while (!buf.includes('"content":"A"') && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buf += decoder.decode(value, { stream: true });
      }
      expect(buf).toContain('"content":"A"');
      expect(buf.includes('"content":"B"')).toBe(false);
      await reader.cancel();
      controller.abort();
    } finally {
      await handle.close();
    }
  });

  it("aborts the SDK run when the client disconnects mid-stream", async () => {
    const port = 48_400 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    let aborted = false;
    const adapter = new MockSdkAdapter({
      responder: () => "slow",
      chunksFor: () => ["s", "l", "o", "w"],
      chunkDelayMs: 150,
      onAbort: () => {
        aborted = true;
      },
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      await new Promise<void>((resolve) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method: "POST",
            path: "/v1/chat/completions",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            res.once("data", () => {
              req.destroy();
              resolve();
            });
          },
        );
        req.on("error", () => resolve());
        req.write(
          JSON.stringify({
            model: "grok-4.7",
            stream: true,
            messages: [{ role: "user", content: "go" }],
          }),
        );
        req.end();
      });
      const deadline = Date.now() + 2000;
      while (!aborted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(aborted).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it("streams decoded text incrementally when tools request a JSON text envelope", async () => {
    const port = 48_500 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const envelope = JSON.stringify({ text: "Hello world" });
    const adapter = new MockSdkAdapter({
      responder: () => envelope,
      chunksFor: (text) => [text.slice(0, 12), text.slice(12, 16), text.slice(16)],
      chunkDelayMs: 80,
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          messages: [{ role: "user", content: "Hi" }],
          tools: [
            {
              type: "function",
              function: { name: "get_weather", parameters: { type: "object", properties: {} } },
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (!reader) {
        throw new Error("missing response body");
      }
      const decoder = new TextDecoder();
      let buf = "";
      const deadline = Date.now() + 3000;
      while (!buf.includes('"content":"Hel"') && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buf += decoder.decode(value, { stream: true });
      }
      expect(buf).toContain('"content":"Hel"');
      expect(buf).not.toContain("world");
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buf += decoder.decode(value, { stream: true });
      }
      const pieces = contentPieces(parseSsePayloads(buf));
      expect(pieces.join("")).toBe("Hello world");
      expect(pieces.length).toBeGreaterThan(1);
      expect(buf.trimEnd().endsWith("data: [DONE]")).toBe(true);
    } finally {
      await handle.close();
    }
  });
});
