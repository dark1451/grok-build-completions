import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockSdkAdapter } from "../adapter/mock-sdk-adapter.js";
import type {
  CompletionRequest,
  CompletionResult,
  CompletionStreamDelta,
  CreateSessionOptions,
  SdkAdapter,
  SdkSession,
} from "../adapter/types.js";
import { resolveProfile } from "../config/defaults.js";
import { ADMIN_SECRET_HEADER } from "../lifecycle/admin-control.js";
import { TokenStore } from "../tokens/store.js";
import { createHttpServer, type HttpServerHandle } from "./http-server.js";
import {
  createInitialPinnedState,
  extractDeltaMessages,
  recordPinnedTurnSuccess,
} from "./pinned-session-store.js";

const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const dirs: string[] = [];
const servers: HttpServerHandle[] = [];

afterEach(async () => {
  for (const s of servers) {
    await s.close();
  }
  servers.length = 0;
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function createTestEnv(options?: {
  adapter?: SdkAdapter;
  pinnedSessionTtlMs?: number;
  now?: () => number;
  adminSecret?: string;
  maxConcurrent?: number;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-pin-"));
  dirs.push(dir);
  const profile = resolveProfile(
    "default",
    {
      port: 0,
      model: "grok-4.7",
      logLevel: "error",
      pinnedSessionTtlMs: options?.pinnedSessionTtlMs ?? 30 * 60 * 1000,
      maxConcurrent: options?.maxConcurrent ?? 4,
    },
    { dataDir: dir, configPath: path.join(dir, "config.json") },
  );
  process.env.GROK_BUILD_API_KEY = "test-api-key";
  const tokenStore = new TokenStore(dir);
  const pinned = tokenStore.create("default", "pinned-client", "12m", { pinSession: true });
  const unpinned = tokenStore.create("default", "regular-client", "12m");
  const adapter = options?.adapter ?? new MockSdkAdapter();
  return { dir, profile, tokenStore, pinned, unpinned, adapter };
}

async function postJson(
  port: number,
  urlPath: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: unknown; text: string }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            // SSE or plain text
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

describe("extractDeltaMessages", () => {
  it("extracts only messages after the agent's own last assistant reply", () => {
    const state = createInitialPinnedState();
    recordPinnedTurnSuccess(state, {
      assistantText: "Hello there!",
      issuedToolCallIds: [],
      deliveredToolCallIds: [],
      systemPrompt: "Be helpful",
      toolsSignature: null,
      responseFormatSignature: null,
      hadTools: false,
    });

    const { deltaMessages } = extractDeltaMessages(
      [
        { role: "system", content: "Be helpful" },
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello there!" },
        { role: "user", content: "What is 2+2?" },
      ],
      state,
    );

    expect(deltaMessages).toEqual([{ role: "user", content: "What is 2+2?" }]);
  });

  it("handles correction retry: drops already-delivered tool results reappearing after an older assistant call", () => {
    const state = createInitialPinnedState();
    // Turn 1: agent issued call_1
    recordPinnedTurnSuccess(state, {
      assistantText: null,
      issuedToolCallIds: ["call_1"],
      deliveredToolCallIds: [],
      systemPrompt: "Sys",
      toolsSignature: "[]",
      responseFormatSignature: null,
      hadTools: true,
    });
    // Turn 2: tool result call_1 delivered, agent issued call_2 (later rejected by client)
    recordPinnedTurnSuccess(state, {
      assistantText: null,
      issuedToolCallIds: ["call_2"],
      deliveredToolCallIds: ["call_1"],
      systemPrompt: "Sys",
      toolsSignature: "[]",
      responseFormatSignature: null,
      hadTools: true,
    });

    // Turn 3 (correction retry): client dropped assistant(call_2) and appended a user note
    const { deltaMessages, newToolCallIds } = extractDeltaMessages(
      [
        { role: "system", content: "Sys" },
        { role: "user", content: "Start" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "step", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "result-1" },
        { role: "user", content: "Your previous call was invalid; please fix the arguments." },
      ],
      state,
    );

    expect(newToolCallIds).toEqual([]);
    expect(deltaMessages).toEqual([
      { role: "user", content: "Your previous call was invalid; please fix the arguments." },
    ]);
  });

  it("handles a new task starting with trimmed history (verbatim or rewritten older assistant text)", () => {
    const state = createInitialPinnedState();
    recordPinnedTurnSuccess(state, {
      assistantText: "Task 1 finished with details.",
      issuedToolCallIds: [],
      deliveredToolCallIds: ["call_old"],
      systemPrompt: "Sys",
      toolsSignature: null,
      responseFormatSignature: null,
      hadTools: false,
    });

    // Case A: verbatim older assistant text
    const resVerbatim = extractDeltaMessages(
      [
        { role: "system", content: "Sys" },
        { role: "user", content: "Do task 1" },
        { role: "assistant", content: "Task 1 finished with details." },
        { role: "user", content: "Now do task 2" },
      ],
      state,
    );
    expect(resVerbatim.deltaMessages).toEqual([{ role: "user", content: "Now do task 2" }]);

    // Case B: summarized/trimmed older assistant text
    const resSummarized = extractDeltaMessages(
      [
        { role: "system", content: "Sys" },
        { role: "user", content: "Do task 1" },
        { role: "assistant", content: "Summary: task 1 done." },
        { role: "user", content: "Now do task 3" },
      ],
      state,
    );
    expect(resSummarized.deltaMessages).toEqual([{ role: "user", content: "Now do task 3" }]);
  });

  it("does not resend already-seen assistant or tool messages when delta is empty", () => {
    const state = createInitialPinnedState();
    recordPinnedTurnSuccess(state, {
      assistantText: null,
      issuedToolCallIds: ["call_1"],
      deliveredToolCallIds: ["call_1"],
      systemPrompt: "Sys",
      toolsSignature: null,
      responseFormatSignature: null,
      hadTools: true,
    });

    const { deltaMessages } = extractDeltaMessages(
      [
        { role: "system", content: "Sys" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "f", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "already-sent" },
      ],
      state,
    );
    expect(deltaMessages).toEqual([]);
  });

  it("captures unseen interleaved tool outputs appearing before the latest matching assistant call", () => {
    const state = createInitialPinnedState();
    recordPinnedTurnSuccess(state, {
      assistantText: null,
      issuedToolCallIds: ["call_a", "call_b"],
      deliveredToolCallIds: [],
      systemPrompt: "Sys",
      toolsSignature: null,
      responseFormatSignature: null,
      hadTools: true,
    });

    const { deltaMessages, newToolCallIds } = extractDeltaMessages(
      [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_a", type: "function", function: { name: "f", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_a", content: "out-a" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_b", type: "function", function: { name: "g", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_b", content: "out-b" },
      ],
      state,
    );
    expect(newToolCallIds).toEqual(["call_a", "call_b"]);
    expect(deltaMessages.map((m) => m.content)).toEqual(["out-a", "out-b"]);
  });
});

describe("pinned sessions over HTTP", () => {
  it("reuses one SDK session for pinned token and sends only new messages and new images", async () => {
    const adapter = new MockSdkAdapter({
      responder: (req) => `reply:${req.prompt.includes("turn 2") ? "second" : "first"}`,
    });
    const env = createTestEnv({ adapter });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
    });
    servers.push(srv);

    const r1 = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        messages: [
          { role: "system", content: "Always be brief" },
          {
            role: "user",
            content: [
              { type: "text", text: "turn 1" },
              { type: "image_url", image_url: { url: TINY_PNG } },
            ],
          },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r1.status).toBe(200);
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].turns.length).toBe(1);
    expect(adapter.sessions[0].turns[0].images.length).toBe(1);

    const r2 = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        messages: [
          { role: "system", content: "Always be brief" },
          {
            role: "user",
            content: [
              { type: "text", text: "turn 1" },
              { type: "image_url", image_url: { url: TINY_PNG } },
            ],
          },
          { role: "assistant", content: "reply:first" },
          { role: "user", content: "turn 2" },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r2.status).toBe(200);
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].turns.length).toBe(2);
    const turn2Req = adapter.sessions[0].turns[1];
    expect(turn2Req.prompt).toContain("turn 2");
    expect(turn2Req.prompt).not.toContain("turn 1");
    expect(turn2Req.prompt).not.toContain("Always be brief");
    expect(turn2Req.images.length).toBe(0);

    // Non-pinned token does NOT create or reuse a pinned session
    const rUnpinned = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        messages: [{ role: "user", content: "stateless" }],
      },
      { Authorization: `Bearer ${env.unpinned.plain}` },
    );
    expect(rUnpinned.status).toBe(200);
    expect(adapter.sessions.length).toBe(1);
  });

  it("handles tool calls, skips already-delivered tool results on correction retry, and passes system/tool updates", async () => {
    let callNum = 0;
    const adapter = new MockSdkAdapter({
      responder: () => {
        callNum++;
        if (callNum === 1) {
          return JSON.stringify({ tool: "lookup", arguments: { q: "a" } });
        }
        if (callNum === 2) {
          return JSON.stringify({ tool: "lookup", arguments: { q: "bad" } });
        }
        return JSON.stringify({ text: "fixed answer" });
      },
    });
    const env = createTestEnv({ adapter });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
    });
    servers.push(srv);

    const toolDef = [
      {
        type: "function",
        function: {
          name: "lookup",
          description: "Look up a value",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ];

    // Turn 1: agent emits tool call 1
    const r1 = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        tools: toolDef,
        messages: [
          { role: "system", content: "Sys v1" },
          { role: "user", content: "find a" },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r1.status).toBe(200);
    const tc1 = (r1.json as { choices: Array<{ message: { tool_calls: Array<{ id: string }> } }> })
      .choices[0].message.tool_calls[0];
    expect(tc1.id).toBeTruthy();

    // Turn 2: deliver tool result 1; agent emits tool call 2 (which client will reject)
    const r2 = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        tools: toolDef,
        messages: [
          { role: "system", content: "Sys v1" },
          { role: "user", content: "find a" },
          {
            role: "assistant",
            content: null,
            tool_calls: [tc1],
          },
          { role: "tool", tool_call_id: tc1.id, content: "secret-tool-result-1" },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r2.status).toBe(200);
    expect(adapter.sessions[0].turns[1].prompt).toContain("secret-tool-result-1");
    // Unchanged tools JSON schema should not be re-sent
    expect(adapter.sessions[0].turns[1].prompt).not.toContain("Available tools (JSON Schema):");

    // Turn 3: correction retry (dropped tc2, old tool result 1 reappears) + updated system prompt
    const r3 = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        tools: toolDef,
        messages: [
          { role: "system", content: "Sys v2" },
          { role: "user", content: "find a" },
          {
            role: "assistant",
            content: null,
            tool_calls: [tc1],
          },
          { role: "tool", tool_call_id: tc1.id, content: "secret-tool-result-1" },
          { role: "user", content: "Correction: please answer in text." },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r3.status).toBe(200);
    const turn3Prompt = adapter.sessions[0].turns[2].prompt;
    expect(turn3Prompt).toContain("Correction: please answer in text.");
    expect(turn3Prompt).toContain("Sys v2");
    expect(turn3Prompt).not.toContain("secret-tool-result-1");
  });

  it("resets pinned session when idle TTL expires", async () => {
    let fakeNow = 1_000_000;
    const adapter = new MockSdkAdapter({ responder: () => "ok" });
    const env = createTestEnv({ adapter, pinnedSessionTtlMs: 60_000 });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
      pinnedStoreOptions: { ttlMs: 60_000, sweepIntervalMs: 0, now: () => fakeNow },
    });
    servers.push(srv);

    await postJson(
      srv.port,
      "/v1/chat/completions",
      { model: "grok-4.7", messages: [{ role: "user", content: "first" }] },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].disposed).toBe(false);

    // Advance past 60s TTL
    fakeNow += 61_000;

    await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        messages: [
          { role: "user", content: "first" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "second" },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(adapter.sessions.length).toBe(2);
    expect(adapter.sessions[0].disposed).toBe(true);
    // Fresh session receives full history
    expect(adapter.sessions[1].turns[0].prompt).toContain("first");
    expect(adapter.sessions[1].turns[0].prompt).toContain("second");
  });

  it("recreates pinned session when requested model changes", async () => {
    const adapter = new MockSdkAdapter({ responder: () => "ok" });
    const env = createTestEnv({ adapter });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
    });
    servers.push(srv);

    await postJson(
      srv.port,
      "/v1/chat/completions",
      { model: "grok-4.7", messages: [{ role: "user", content: "hello" }] },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].turns[0].modelId).toBe("grok-4.7");

    await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "composer-2",
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "switch model" },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(adapter.sessions.length).toBe(2);
    expect(adapter.sessions[0].disposed).toBe(true);
    expect(adapter.sessions[1].turns[0].modelId).toBe("composer-2");
    expect(adapter.sessions[1].turns[0].prompt).toContain("hello");
    expect(adapter.sessions[1].turns[0].prompt).toContain("switch model");
  });

  it("falls back to a fresh session with full history and re-pins when pinned session errors", async () => {
    const created: Array<{ id: string; disposed: boolean; turns: CompletionRequest[] }> = [];
    let failNextSession1Call = false;

    const flakyAdapter: SdkAdapter = {
      async listModels() {
        return [{ id: "grok-4.7" }];
      },
      async complete() {
        return { text: "stateless" };
      },
      async *streamCompletion() {
        yield { delta: "stateless" };
        return { text: "stateless" };
      },
      async createSession(_opts: CreateSessionOptions): Promise<SdkSession> {
        const idx = created.length;
        const rec = { id: `sess_${idx}`, disposed: false, turns: [] as CompletionRequest[] };
        created.push(rec);
        return {
          id: rec.id,
          async complete(req: CompletionRequest): Promise<CompletionResult> {
            rec.turns.push(req);
            if (idx === 0 && failNextSession1Call) {
              throw new Error("Pinned agent crashed");
            }
            return { text: `from-${rec.id}-turn-${rec.turns.length}` };
          },
          async *streamCompletion(
            req: CompletionRequest,
          ): AsyncGenerator<CompletionStreamDelta, CompletionResult> {
            const res = await this.complete(req);
            yield { delta: res.text };
            return res;
          },
          async dispose() {
            rec.disposed = true;
          },
        };
      },
    };

    const env = createTestEnv({ adapter: flakyAdapter });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter: flakyAdapter,
      tokenStore: env.tokenStore,
    });
    servers.push(srv);

    // Turn 1 pins sess_0
    const r1 = await postJson(
      srv.port,
      "/v1/chat/completions",
      { model: "grok-4.7", messages: [{ role: "user", content: "turn 1" }] },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r1.status).toBe(200);
    expect(created.length).toBe(1);

    // Turn 2: sess_0 throws -> should dispose sess_0, create sess_1 with full history, and re-pin sess_1
    failNextSession1Call = true;
    const r2 = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        messages: [
          { role: "user", content: "turn 1" },
          { role: "assistant", content: "from-sess_0-turn-1" },
          { role: "user", content: "turn 2" },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r2.status).toBe(200);
    expect(created.length).toBe(2);
    expect(created[0].disposed).toBe(true);
    expect(created[1].disposed).toBe(false);
    expect(created[1].turns[0].prompt).toContain("turn 1");
    expect(created[1].turns[0].prompt).toContain("turn 2");

    // Turn 3: reuses re-pinned sess_1 with delta only
    const r3 = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        messages: [
          { role: "user", content: "turn 1" },
          { role: "assistant", content: "from-sess_0-turn-1" },
          { role: "user", content: "turn 2" },
          { role: "assistant", content: "from-sess_1-turn-1" },
          { role: "user", content: "turn 3" },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r3.status).toBe(200);
    expect(created.length).toBe(2);
    expect(created[1].turns.length).toBe(2);
    expect(created[1].turns[1].prompt).toContain("turn 3");
    expect(created[1].turns[1].prompt).not.toContain("turn 1");
  });

  it("serializes concurrent requests for the same pinned token", async () => {
    const events: string[] = [];
    const adapter = new MockSdkAdapter({
      chunkDelayMs: 25,
      responder: (req) => {
        const tag = req.prompt.includes("REQ_B") ? "B" : "A";
        events.push(`start:${tag}`);
        return `done:${tag}`;
      },
    });
    const env = createTestEnv({ adapter });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
    });
    servers.push(srv);

    const p1 = postJson(
      srv.port,
      "/v1/chat/completions",
      { model: "grok-4.7", messages: [{ role: "user", content: "REQ_A" }] },
      { Authorization: `Bearer ${env.pinned.plain}` },
    ).then((r) => {
      events.push("end:A");
      return r;
    });
    const p2 = postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        messages: [
          { role: "user", content: "REQ_A" },
          { role: "assistant", content: "done:A" },
          { role: "user", content: "REQ_B" },
        ],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    ).then((r) => {
      events.push("end:B");
      return r;
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].turns.length).toBe(2);
    // Turn B ran strictly after Turn A, so only REQ_B was sent on turn 2
    expect(adapter.sessions[0].turns[1].prompt).toContain("REQ_B");
    expect(adapter.sessions[0].turns[1].prompt).not.toContain("REQ_A");
  });

  it("supports streaming, stop, response_format, and usage in pinned mode", async () => {
    const adapter = new MockSdkAdapter({
      responder: () => '{"answer":"yes"}STOP_HERE_TAIL',
      usageFor: () => ({
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 15,
      }),
    });
    const env = createTestEnv({ adapter });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
    });
    servers.push(srv);

    const r = await postJson(
      srv.port,
      "/v1/chat/completions",
      {
        model: "grok-4.7",
        stream: true,
        stream_options: { include_usage: true },
        stop: ["STOP_HERE"],
        messages: [{ role: "user", content: "stream me" }],
      },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r.status).toBe(200);
    const streamedContent = r.text
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> })
      .map((c) => c.choices?.[0]?.delta?.content ?? "")
      .join("");
    expect(streamedContent).toBe('{"answer":"yes"}');
    expect(r.text).not.toContain("STOP_HERE_TAIL");
    expect(r.text).toContain('"total_tokens":15');
    expect(adapter.sessions.length).toBe(1);
  });

  it("reuses pinned session for /v1/responses without previous_response_id", async () => {
    const adapter = new MockSdkAdapter({
      responder: (req) => (req.prompt.includes("second") ? "resp-2" : "resp-1"),
    });
    const env = createTestEnv({ adapter });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
    });
    servers.push(srv);

    const r1 = await postJson(
      srv.port,
      "/v1/responses",
      { model: "grok-4.7", input: "first question" },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r1.status).toBe(200);
    expect(adapter.sessions.length).toBe(1);

    const r2 = await postJson(
      srv.port,
      "/v1/responses",
      { model: "grok-4.7", input: "second question" },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r2.status).toBe(200);
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].turns.length).toBe(2);
    expect(adapter.sessions[0].turns[1].prompt).toContain("second question");
  });

  it("resets pinned sessions via authenticated /_gbc/sessions/reset admin endpoint", async () => {
    const adapter = new MockSdkAdapter({ responder: () => "ok" });
    const env = createTestEnv({ adapter });
    const adminSecret = "test-admin-secret-value";
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
      adminSecret,
    });
    servers.push(srv);

    await postJson(
      srv.port,
      "/v1/chat/completions",
      { model: "grok-4.7", messages: [{ role: "user", content: "hi" }] },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].disposed).toBe(false);

    // Reject unauthenticated reset
    const unauth = await postJson(srv.port, "/_gbc/sessions/reset", {});
    expect(unauth.status).toBe(401);
    expect(adapter.sessions[0].disposed).toBe(false);

    // Authenticated reset disposes live session
    const resetRes = await postJson(
      srv.port,
      "/_gbc/sessions/reset",
      { tokenId: env.pinned.record.id },
      { [ADMIN_SECRET_HEADER]: adminSecret },
    );
    expect(resetRes.status).toBe(200);
    expect(resetRes.json).toEqual({ reset: 1, tokenId: env.pinned.record.id });
    expect(adapter.sessions[0].disposed).toBe(true);
  });
});

describe("pinned sessions /v1/responses streaming and previous_response_id", () => {
  it("keeps pinned session alive on streaming /v1/responses (store: true and store: false) and allows previous_response_id continuation", async () => {
    const adapter = new MockSdkAdapter({
      responder: (req) => (req.prompt.includes("follow-up") ? "followed" : "initial"),
    });
    const env = createTestEnv({ adapter });
    const srv = await createHttpServer({
      profile: env.profile,
      adapter,
      tokenStore: env.tokenStore,
    });
    servers.push(srv);

    // Streaming with store: false must NOT dispose the pinned session
    const rStreamNoStore = await postJson(
      srv.port,
      "/v1/responses",
      { model: "grok-4.7", input: "hello", stream: true, store: false },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(rStreamNoStore.status).toBe(200);
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].disposed).toBe(false);

    // Non-streaming with store: true returns a response id that can be continued via previous_response_id
    const r1 = await postJson(
      srv.port,
      "/v1/responses",
      { model: "grok-4.7", input: "start", store: true },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r1.status).toBe(200);
    const respId = (r1.json as { id: string }).id;
    expect(respId).toBeTruthy();

    const r2 = await postJson(
      srv.port,
      "/v1/responses",
      { model: "grok-4.7", previous_response_id: respId, input: "follow-up" },
      { Authorization: `Bearer ${env.pinned.plain}` },
    );
    expect(r2.status).toBe(200);
    expect(adapter.sessions.length).toBe(1);
    expect(adapter.sessions[0].turns.length).toBe(3);
  });
});
