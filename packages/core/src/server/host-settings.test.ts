import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockSdkAdapter } from "../adapter/mock-sdk-adapter.js";
import type { CompletionRequest } from "../adapter/types.js";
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

function tempProfile(profile: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-host-settings-"));
  dirs.push(dir);
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      defaultProfile: "default",
      profiles: { default: { model: "composer-2.5", logLevel: "error", ...profile } },
    }),
  );
  process.env.GROK_BUILD_API_KEY = "test-key";
  return { dir, configPath, profile: loadDefaultProfile({ configPath }) };
}

describe("includeHostSettings", () => {
  it("defaults to false and reads true from the config file", () => {
    expect(tempProfile({}).profile.includeHostSettings).toBe(false);
    expect(tempProfile({ includeHostSettings: true }).profile.includeHostSettings).toBe(true);
  });

  it("rejects a non-boolean value", () => {
    expect(() => tempProfile({ includeHostSettings: "yes" })).toThrow();
  });

  it("passes the profile setting to the SDK adapter", async () => {
    for (const [config, expected] of [
      [{}, false],
      [{ includeHostSettings: true }, true],
    ] as const) {
      const t = tempProfile(config);
      const seen: Array<boolean | undefined> = [];
      const adapter = new MockSdkAdapter({
        responder: (req: CompletionRequest) => {
          seen.push(req.includeHostSettings);
          return JSON.stringify({ text: "ok" });
        },
      });
      const store = new TokenStore(t.dir);
      const { plain } = store.create("default", "test", "12m");
      const server = await createHttpServer({
        profile: { ...t.profile, port: 0 },
        adapter,
        tokenStore: store,
      });
      try {
        const res = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${plain}` },
          body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
        });
        expect(res.status).toBe(200);
        expect(seen).toEqual([expected]);
      } finally {
        await server.close();
      }
    }
  });
});
