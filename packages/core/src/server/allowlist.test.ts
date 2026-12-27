import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockSdkAdapter } from "../adapter/mock-sdk-adapter.js";
import type { CompletionRequest } from "../adapter/types.js";
import { loadDefaultProfile } from "../config/load-config.js";
import { prepareStart, StartError } from "../start/prepare-start.js";
import { TokenStore } from "../tokens/store.js";
import { createHttpServer } from "./http-server.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function tempProfile(profile: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-allow-"));
  dirs.push(dir);
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaultProfile: "default",
      profiles: {
        default: {
          host: "127.0.0.1",
          port: 47831,
          model: "composer-2.5",
          logLevel: "error",
          ...profile,
        },
      },
    }),
  );
  process.env.GROK_BUILD_API_KEY = "test-key";
  const resolved = loadDefaultProfile({ configPath });
  const store = new TokenStore(dir);
  const { plain } = store.create("default", "test", "12m");
  return { configPath, profile: resolved, store, token: plain };
}

const sdkModels = [
  { id: "composer-2.5" },
  { id: "composer-2" },
  { id: "grok-4.7" },
  { id: "claude-opus" },
];

async function startServer(profile: Record<string, unknown>) {
  const t = tempProfile(profile);
  const calls: string[] = [];
  const adapter = new MockSdkAdapter(sdkModels, (req: CompletionRequest) => {
    calls.push(req.modelId);
    return "OK";
  });
  const handle = await createHttpServer({
    profile: { ...t.profile, port: 0 },
    adapter,
    tokenStore: t.store,
  });
  const base = `http://127.0.0.1:${handle.port}/v1`;
  const headers = { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" };
  const listModels = async () => {
    const res = await fetch(`${base}/models`, { headers });
    const json = (await res.json()) as { data: Array<{ id: string }> };
    return json.data.map((m) => m.id);
  };
  const chat = (body: Record<string, unknown>) =>
    fetch(`${base}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }),
    });
  return { ...t, calls, handle, listModels, chat };
}

describe("model allowlist", () => {
  it("lists every model when allowedModels is unset or empty", async () => {
    for (const profile of [{}, { allowedModels: [] }]) {
      const s = await startServer(profile);
      try {
        expect(await s.listModels()).toEqual(sdkModels.map((m) => m.id));
        const res = await s.chat({ model: "claude-opus" });
        expect(res.status).toBe(200);
      } finally {
        await s.handle.close();
      }
    }
  });

  it("filters GET /v1/models by exact ids and globs", async () => {
    const s = await startServer({ allowedModels: ["composer-*", "grok-4.7"] });
    try {
      expect(await s.listModels()).toEqual(["composer-2.5", "composer-2", "grok-4.7"]);
    } finally {
      await s.handle.close();
    }
  });

  it("rejects a disallowed model with HTTP 400 before calling the SDK", async () => {
    const s = await startServer({ allowedModels: ["composer-*"] });
    try {
      const res = await s.chat({ model: "claude-opus" });
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { message: string; type: string } };
      expect(json.error.type).toBe("invalid_request_error");
      expect(json.error.message).toContain("claude-opus");
      expect(s.calls).toEqual([]);

      const streamed = await s.chat({ model: "claude-opus", stream: true });
      expect(streamed.status).toBe(400);
      expect(streamed.headers.get("content-type")).toContain("application/json");
      expect(s.calls).toEqual([]);

      const ok = await s.chat({ model: "composer-2" });
      expect(ok.status).toBe(200);
      expect(s.calls).toEqual(["composer-2"]);
    } finally {
      await s.handle.close();
    }
  });

  it("checks modelMap aliases by the requested name", async () => {
    const s = await startServer({
      allowedModels: ["composer-2.5", "fast"],
      modelMap: {
        fast: { id: "claude-opus" },
        blocked: { id: "composer-2.5" },
      },
    });
    try {
      const alias = await s.chat({ model: "fast" });
      expect(alias.status).toBe(200);
      expect(s.calls).toEqual(["claude-opus"]);

      const blocked = await s.chat({ model: "blocked" });
      expect(blocked.status).toBe(400);
      const target = await s.chat({ model: "claude-opus" });
      expect(target.status).toBe(400);
      expect(s.calls).toEqual(["claude-opus"]);
    } finally {
      await s.handle.close();
    }
  });

  it("falls back to the default model when the request has no model", async () => {
    const s = await startServer({ allowedModels: ["composer-*"] });
    try {
      const res = await s.chat({});
      expect(res.status).toBe(200);
      expect(s.calls).toEqual(["composer-2.5"]);
    } finally {
      await s.handle.close();
    }
  });

  it("rejects a missing model when the default model is not allowed", async () => {
    const s = await startServer({ model: "grok-4.7", allowedModels: ["composer-*"] });
    try {
      const res = await s.chat({});
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: { message: string } };
      expect(json.error.message).toContain("grok-4.7");
      expect(s.calls).toEqual([]);
    } finally {
      await s.handle.close();
    }
  });

  it("fails at startup when the default model is not allowed", () => {
    const t = tempProfile({ model: "grok-4.7", allowedModels: ["composer-*"] });
    expect(() => prepareStart({ configPath: t.configPath })).toThrow(StartError);
    expect(() => prepareStart({ configPath: t.configPath })).toThrow(/grok-4\.7/);

    const ok = tempProfile({ allowedModels: ["composer-*"] });
    expect(prepareStart({ configPath: ok.configPath }).profile.allowedModels).toEqual([
      "composer-*",
    ]);
  });

  it("lets the allowedModels override replace the config list", () => {
    const t = tempProfile({ allowedModels: ["grok-*"] });
    expect(() => prepareStart({ configPath: t.configPath })).toThrow(StartError);
    const prep = prepareStart({ configPath: t.configPath, allowedModels: ["composer-*"] });
    expect(prep.profile.allowedModels).toEqual(["composer-*"]);
  });
});
