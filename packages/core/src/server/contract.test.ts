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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-srv-"));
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

describe("HTTP contract", () => {
  it("Opensky connection test: models then image chat without tool_calls", async () => {
    const port = 47_900 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter([{ id: "grok-4.7" }], () =>
      JSON.stringify({ text: "red and blue" }),
    );
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const models = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(models.status).toBe(200);

      const tinyPng =
        "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAAIAAgDASIAAhEBAxEB/8QAFwABAQEBAAAAAAAAAAAAAAAAAAUGB//EABQBAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhADEAAAAfSP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAQUCf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Bf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEABj8Cf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8hf//aAAwDAQACAAMAAAAQn//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Qf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Qf//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAT8Qf//Z";

      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [
            {
              role: "user",
              content: [
                { type: "image_url", image_url: { url: tinyPng } },
                { type: "text", text: "describe" },
              ],
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        choices: Array<{ message: { content?: string; tool_calls?: unknown } }>;
      };
      expect(json.choices[0]?.message.tool_calls).toBeUndefined();
      expect(json.choices[0]?.message.content).toContain("red");
    } finally {
      await handle.close();
    }
  });

  it("returns plain text when no tools are requested", async () => {
    const port = 48_100 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter([{ id: "grok-4.7" }], () => "OK");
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
          messages: [{ role: "user", content: "Say OK" }],
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        choices: Array<{ message: { content?: string } }>;
      };
      expect(json.choices[0]?.message.content).toBe("OK");

      const streamed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          messages: [{ role: "user", content: "Say OK" }],
        }),
      });
      expect(streamed.status).toBe(200);
      const sse = await streamed.text();
      expect(sse).toContain('"content":"O"');
      expect(sse).toContain('"content":"K"');
      expect(sse.trimEnd().endsWith("data: [DONE]")).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it("returns one desktop tool_call", async () => {
    const port = 48_000 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter([{ id: "grok-4.7" }], () =>
      JSON.stringify({
        tool: "desktop",
        arguments: { steps: [{ action: "click", coordinate: [500, 500], effect: "left" }] },
      }),
    );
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
          messages: [{ role: "user", content: "go" }],
          tools: [
            { type: "function", function: { name: "desktop", parameters: { type: "object" } } },
          ],
        }),
      });
      const json = (await res.json()) as {
        choices: Array<{ message: { tool_calls?: Array<{ function: { name: string } }> } }>;
      };
      expect(json.choices[0]?.message.tool_calls?.length).toBe(1);
      expect(json.choices[0]?.message.tool_calls?.[0]?.function.name).toBe("desktop");
    } finally {
      await handle.close();
    }
  });
});
