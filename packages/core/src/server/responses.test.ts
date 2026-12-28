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

function tempProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-resp-"));
  dirs.push(dir);
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        defaultProfile: "default",
        profiles: {
          default: { host: "127.0.0.1", port: 47831, model: "grok-4.7", logLevel: "error" },
        },
      },
      null,
      2,
    ),
  );
  process.env.GROK_BUILD_API_KEY = "test-key";
  const profile = loadDefaultProfile({ configPath, port: 47831 });
  profile.port = 0;
  const store = new TokenStore(dir);
  const { plain } = store.create("default", "client", "12m");
  return { profile, store, token: plain };
}

function parseResponsesSse(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const out: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of raw.split("\n\n")) {
    const lines = block.trim().split("\n");
    let event = "";
    let data = "";
    for (const line of lines) {
      if (line.startsWith("event: ")) event = line.slice(7);
      if (line.startsWith("data: ")) data = line.slice(6);
    }
    if (event && data) {
      out.push({ event, data: JSON.parse(data) as Record<string, unknown> });
    }
  }
  return out;
}

describe("OpenAI Responses API (/v1/responses)", () => {
  it("creates text response, retrieves with GET, continues with previous_response_id on the SAME SDK session, and deletes with DELETE", async () => {
    const { profile, store, token } = tempProfile();
    let turn = 0;
    const adapter = new MockSdkAdapter({
      responder: () => (++turn === 1 ? "Hello first" : "Hello second"),
      usageFor: () => ({
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: 1,
        cacheWriteTokens: 0,
        totalTokens: 15,
        reasoningTokens: 0,
      }),
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r1 = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          instructions: "Be brief",
          input: "First message",
        }),
      });
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as {
        id: string;
        object: string;
        status: string;
        output: Array<{ type: string; content: Array<{ text: string }> }>;
        usage: { input_tokens: number; output_tokens: number; total_tokens: number };
      };
      expect(j1.id.startsWith("resp_")).toBe(true);
      expect(j1.object).toBe("response");
      expect(j1.status).toBe("completed");
      expect(j1.output[0]?.content[0]?.text).toBe("Hello first");
      expect(j1.usage.total_tokens).toBe(15);
      expect(adapter.sessions.length).toBe(1);
      expect(adapter.sessions[0]?.turns.length).toBe(1);

      const g1 = await fetch(`http://127.0.0.1:${handle.port}/v1/responses/${j1.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(g1.status).toBe(200);
      expect(((await g1.json()) as { id: string }).id).toBe(j1.id);

      const r2 = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          previous_response_id: j1.id,
          input: "Follow-up",
        }),
      });
      expect(r2.status).toBe(200);
      const j2 = (await r2.json()) as { id: string; previous_response_id: string };
      expect(j2.previous_response_id).toBe(j1.id);
      // Same SDK session reused!
      expect(adapter.sessions.length).toBe(1);
      expect(adapter.sessions[0]?.turns.length).toBe(2);
      expect(adapter.sessions[0]?.turns[1]?.prompt).toContain("Follow-up");
      expect(adapter.sessions[0]?.turns[1]?.prompt).not.toContain("First message");

      // Deleting j2 disposes the live session
      const del = await fetch(`http://127.0.0.1:${handle.port}/v1/responses/${j2.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(del.status).toBe(200);
      expect(await del.json()).toEqual({ id: j2.id, object: "response", deleted: true });
      expect(adapter.sessions[0]?.disposed).toBe(true);

      // Unknown previous_response_id returns 404
      const missing = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          previous_response_id: "resp_does_not_exist",
          input: "hi",
        }),
      });
      expect(missing.status).toBe(404);
      const mJson = (await missing.json()) as { error: { code: string; param: string } };
      expect(mJson.error.code).toBe("previous_response_not_found");
      expect(mJson.error.param).toBe("previous_response_id");
    } finally {
      await handle.close();
    }
  });

  it("streams semantic Responses SSE events for text and function_call items", async () => {
    const { profile, store, token } = tempProfile();
    let n = 0;
    const adapter = new MockSdkAdapter({
      responder: () =>
        ++n === 1 ? "Hello stream" : JSON.stringify({ tool: "lookup", arguments: { q: "abc" } }),
      chunksFor: (t) => [t.slice(0, 5), t.slice(5)],
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const rText = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "grok-4.7", stream: true, input: "hi" }),
      });
      expect(rText.status).toBe(200);
      const rawText = await rText.text();
      expect(rawText).not.toContain("[DONE]");
      const evs = parseResponsesSse(rawText);
      expect(evs.map((e) => e.event)).toEqual([
        "response.created",
        "response.in_progress",
        "response.output_item.added",
        "response.content_part.added",
        "response.output_text.delta",
        "response.output_text.delta",
        "response.output_text.done",
        "response.content_part.done",
        "response.output_item.done",
        "response.completed",
      ]);
      expect(evs.map((e) => e.data.sequence_number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

      const rTool = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          input: "search",
          tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
          tool_choice: { type: "function", name: "lookup" },
        }),
      });
      expect(rTool.status).toBe(200);
      const toolEvs = parseResponsesSse(await rTool.text());
      expect(toolEvs.map((e) => e.event)).toEqual([
        "response.created",
        "response.in_progress",
        "response.output_item.added",
        "response.function_call_arguments.delta",
        "response.function_call_arguments.done",
        "response.output_item.done",
        "response.completed",
      ]);
    } finally {
      await handle.close();
    }
  });

  it("honors store: false, text.format json_schema, idle TTL eviction, and rejects unsupported params with 400", async () => {
    const { profile, store, token } = tempProfile();
    const adapter = new MockSdkAdapter({
      responder: () => JSON.stringify({ ok: true }),
    });
    const handle = await createHttpServer({
      profile,
      adapter,
      tokenStore: store,
      responseStoreOptions: { idleTtlMs: 50, maxEntries: 2, sweepIntervalMs: 0 },
    });
    try {
      const rNoStore = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          input: "hi",
          store: false,
          text: {
            format: {
              type: "json_schema",
              name: "flag",
              strict: true,
              schema: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
              },
            },
          },
        }),
      });
      expect(rNoStore.status).toBe(200);
      const jNoStore = (await rNoStore.json()) as { id: string; store: boolean };
      expect(jNoStore.store).toBe(false);
      // Not stored, so GET returns 404
      const gMissing = await fetch(`http://127.0.0.1:${handle.port}/v1/responses/${jNoStore.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(gMissing.status).toBe(404);

      // Stored response expires after idleTtlMs and disposes its session
      const rStored = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "grok-4.7", input: "keep" }),
      });
      const jStored = (await rStored.json()) as { id: string };
      await new Promise((r) => setTimeout(r, 80));
      const gExpired = await fetch(`http://127.0.0.1:${handle.port}/v1/responses/${jStored.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(gExpired.status).toBe(404);
      expect(adapter.sessions[0]?.disposed).toBe(true);

      // Unsupported parameters -> 400
      for (const [extra, param] of [
        [{ background: true }, "background"],
        [{ top_logprobs: 2 }, "top_logprobs"],
        [{ tools: [{ type: "web_search" }] }, "tools"],
      ] as Array<[Record<string, unknown>, string]>) {
        const bad = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: "grok-4.7", input: "hi", ...extra }),
        });
        expect(bad.status).toBe(400);
        expect(((await bad.json()) as { error: { param: string } }).error.param).toBe(param);
      }
    } finally {
      await handle.close();
    }
  });

  it("enforces token ownership on GET, DELETE, and previous_response_id", async () => {
    const { profile, store, token } = tempProfile();
    const { plain: otherToken } = store.create("default", "other-client", "12m");
    const adapter = new MockSdkAdapter({ responder: () => "secret" });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r1 = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "grok-4.7", input: "hello" }),
      });
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as { id: string };

      const gOther = await fetch(`http://127.0.0.1:${handle.port}/v1/responses/${j1.id}`, {
        headers: { Authorization: `Bearer ${otherToken}` },
      });
      expect(gOther.status).toBe(404);

      const dOther = await fetch(`http://127.0.0.1:${handle.port}/v1/responses/${j1.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${otherToken}` },
      });
      expect(dOther.status).toBe(404);

      const cOther = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${otherToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "grok-4.7", previous_response_id: j1.id, input: "hijack" }),
      });
      expect(cOther.status).toBe(404);
      expect(adapter.sessions[0]?.disposed).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it("inherits session model when omitted, rejects model change, rejects store:false continuation and input_image file_id", async () => {
    const { profile, store, token } = tempProfile();
    const adapter = new MockSdkAdapter({ responder: () => JSON.stringify({ text: "ok" }) });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r1 = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "custom-session-model",
          instructions: "Stay concise",
          tools: [{ type: "function", name: "ping", parameters: { type: "object" } }],
          input: "turn 1",
        }),
      });
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as { id: string; model: string };
      expect(j1.model).toBe("custom-session-model");

      // Changing model on continuation returns 400 and leaves parent continuable
      const badModel = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "different-model",
          previous_response_id: j1.id,
          input: "turn 2",
        }),
      });
      expect(badModel.status).toBe(400);
      expect(((await badModel.json()) as { error: { param: string } }).error.param).toBe("model");

      // store: false + previous_response_id returns 400 and leaves parent intact
      const badStore = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          previous_response_id: j1.id,
          store: false,
          input: "turn 2",
        }),
      });
      expect(badStore.status).toBe(400);
      expect(((await badStore.json()) as { error: { param: string } }).error.param).toBe("store");

      // Omitting model inherits session model; repeated instructions are omitted; omitting tools sends plain-text note
      const r2 = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          previous_response_id: j1.id,
          instructions: "Stay concise",
          input: "turn 2 plain",
        }),
      });
      expect(r2.status).toBe(200);
      const j2 = (await r2.json()) as { model: string };
      expect(j2.model).toBe("custom-session-model");
      const turn2Prompt = adapter.sessions[0]?.turns[1]?.prompt ?? "";
      expect(turn2Prompt).not.toContain("Stay concise");
      expect(turn2Prompt).toContain("No tools are available for this turn");

      // input_image with file_id only -> 400
      const badImg = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          input: [
            {
              role: "user",
              content: [{ type: "input_image", file_id: "file-123" }],
            },
          ],
        }),
      });
      expect(badImg.status).toBe(400);
      expect(((await badImg.json()) as { error: { param: string } }).error.param).toBe("input");
    } finally {
      await handle.close();
    }
  });

  it("unwraps text envelope identically in no-tools streaming and JSON modes", async () => {
    const { profile, store, token } = tempProfile();
    const adapter = new MockSdkAdapter({
      responder: () => JSON.stringify({ text: "Unwrapped hello" }),
      chunksFor: (t) => [t.slice(0, 12), t.slice(12)],
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const rJson = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "grok-4.7", input: "hi" }),
      });
      const j = (await rJson.json()) as { output: Array<{ content: Array<{ text: string }> }> };
      expect(j.output[0]?.content[0]?.text).toBe("Unwrapped hello");

      const rStream = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "grok-4.7", stream: true, input: "hi" }),
      });
      const evs = parseResponsesSse(await rStream.text());
      const deltas = evs
        .filter((e) => e.event === "response.output_text.delta")
        .map((e) => String(e.data.delta))
        .join("");
      const doneEv = evs.find((e) => e.event === "response.output_text.done");
      expect(deltas).toBe("Unwrapped hello");
      expect(doneEv?.data.text).toBe("Unwrapped hello");
    } finally {
      await handle.close();
    }
  });

  it("shares maxConcurrent between /v1/chat/completions and /v1/responses", async () => {
    const { profile, store, token } = tempProfile();
    profile.maxConcurrent = 1;
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => {
      firstStarted = r;
    });
    const adapter = new MockSdkAdapter({ responder: () => "done" });
    const origComplete = adapter.complete.bind(adapter);
    adapter.complete = async (req) => {
      firstStarted();
      await firstHold;
      return origComplete(req);
    };
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const pChat = fetch(`http://127.0.0.1:${handle.port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "hold" }],
        }),
      });
      await firstStartedP;

      const rResp = await fetch(`http://127.0.0.1:${handle.port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "grok-4.7", input: "blocked" }),
      });
      expect(rResp.status).toBe(503);

      releaseFirst();
      const chatRes = await pChat;
      expect(chatRes.status).toBe(200);
    } finally {
      await handle.close();
    }
  });
});
