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

function tempProfile(port: number, allowedModels?: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-compat-"));
  dirs.push(dir);
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        defaultProfile: "default",
        profiles: {
          default: {
            host: "127.0.0.1",
            port,
            model: "grok-4.7",
            logLevel: "error",
            ...(allowedModels ? { allowedModels } : {}),
          },
        },
      },
      null,
      2,
    ),
  );
  process.env.GROK_BUILD_API_KEY = "test-key";
  const profile = loadDefaultProfile({ configPath, port });
  const store = new TokenStore(dir);
  const { plain } = store.create("default", "client", "12m");
  return { profile, store, token: plain };
}

function parseSsePayloads(raw: string): unknown[] {
  const out: unknown[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6);
    if (data === "[DONE]") continue;
    out.push(JSON.parse(data) as unknown);
  }
  return out;
}

describe("OpenAI API compatibility (models + chat/completions)", () => {
  it("supports GET /v1/models/{id}, returns 404 for unknown/disallowed models and unknown endpoints, and 405 for wrong method", async () => {
    const port = 49_000 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port, ["grok-*"]);
    const adapter = new MockSdkAdapter([{ id: "grok-4.7" }, { id: "other-1" }]);
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const ok = await fetch(`http://127.0.0.1:${port}/v1/models/grok-4.7`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        id: "grok-4.7",
        object: "model",
        created: 0,
        owned_by: "gbc",
      });

      const disallowed = await fetch(`http://127.0.0.1:${port}/v1/models/other-1`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(disallowed.status).toBe(404);
      const disJson = (await disallowed.json()) as { error: { code: string; param: string } };
      expect(disJson.error.code).toBe("model_not_found");
      expect(disJson.error.param).toBe("model");

      const unknownEndpoint = await fetch(`http://127.0.0.1:${port}/v1/images/generations`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "cat" }),
      });
      expect(unknownEndpoint.status).toBe(404);
      const unkJson = (await unknownEndpoint.json()) as {
        error: { type: string; code: string };
      };
      expect(unkJson.error.type).toBe("invalid_request_error");
      expect(unkJson.error.code).toBe("unknown_url");

      const wrongMethod = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(wrongMethod.status).toBe(405);
    } finally {
      await handle.close();
    }
  });

  it("enforces tool_choice: none, required, and named function", async () => {
    const port = 49_100 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    let callNum = 0;
    const seenTools: number[] = [];
    const adapter = new MockSdkAdapter({
      responder: (req: CompletionRequest) => {
        seenTools.push(req.tools?.length ?? 0);
        callNum++;
        if (callNum === 1) {
          return "plain answer";
        }
        if (callNum === 2) {
          // First attempt for required: returns text (should repair)
          return JSON.stringify({ text: "no tool" });
        }
        if (callNum === 3) {
          return JSON.stringify({ tool: "alpha", arguments: { x: 1 } });
        }
        if (callNum === 4) {
          // First attempt for named beta: calls alpha (should repair)
          return JSON.stringify({ tool: "alpha", arguments: { x: 1 } });
        }
        return JSON.stringify({ tool: "beta", arguments: { y: "ok" } });
      },
    });
    const tools = [
      { type: "function", function: { name: "alpha", parameters: { type: "object" } } },
      { type: "function", function: { name: "beta", parameters: { type: "object" } } },
    ];
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const rNone = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "hi" }],
          tools,
          tool_choice: "none",
        }),
      });
      expect(rNone.status).toBe(200);
      const jNone = (await rNone.json()) as { choices: Array<{ message: { content: string } }> };
      expect(jNone.choices[0]?.message.content).toBe("plain answer");
      expect(seenTools[0]).toBe(0);

      const rReq = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "hi" }],
          tools,
          tool_choice: "required",
        }),
      });
      expect(rReq.status).toBe(200);
      const jReq = (await rReq.json()) as {
        choices: Array<{
          finish_reason: string;
          message: { tool_calls?: Array<{ function: { name: string } }> };
        }>;
      };
      expect(jReq.choices[0]?.finish_reason).toBe("tool_calls");
      expect(jReq.choices[0]?.message.tool_calls?.[0]?.function.name).toBe("alpha");

      const rNamed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "hi" }],
          tools,
          tool_choice: { type: "function", function: { name: "beta" } },
        }),
      });
      expect(rNamed.status).toBe(200);
      const jNamed = (await rNamed.json()) as {
        choices: Array<{ message: { tool_calls?: Array<{ function: { name: string } }> } }>;
      };
      expect(jNamed.choices[0]?.message.tool_calls?.[0]?.function.name).toBe("beta");

      const rBad = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "hi" }],
          tools,
          tool_choice: { type: "function", function: { name: "missing" } },
        }),
      });
      expect(rBad.status).toBe(400);
      const jBad = (await rBad.json()) as { error: { param: string } };
      expect(jBad.error.param).toBe("tool_choice");
    } finally {
      await handle.close();
    }
  });

  it("supports parallel_tool_calls (true vs false) in non-streaming and streaming", async () => {
    const port = 49_200 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const multiReply = JSON.stringify({
      tool_calls: [
        { name: "alpha", arguments: { a: 1 } },
        { name: "beta", arguments: { b: 2 } },
      ],
    });
    const adapter = new MockSdkAdapter({ responder: () => multiReply });
    const tools = [
      { type: "function", function: { name: "alpha", parameters: { type: "object" } } },
      { type: "function", function: { name: "beta", parameters: { type: "object" } } },
    ];
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const rMulti = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "both" }],
          tools,
        }),
      });
      const jMulti = (await rMulti.json()) as {
        choices: Array<{ message: { tool_calls?: Array<{ function: { name: string } }> } }>;
      };
      expect(jMulti.choices[0]?.message.tool_calls?.map((c) => c.function.name)).toEqual([
        "alpha",
        "beta",
      ]);

      const rSingle = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "one" }],
          tools,
          parallel_tool_calls: false,
        }),
      });
      const jSingle = (await rSingle.json()) as {
        choices: Array<{ message: { tool_calls?: Array<{ function: { name: string } }> } }>;
      };
      expect(jSingle.choices[0]?.message.tool_calls?.map((c) => c.function.name)).toEqual([
        "alpha",
      ]);

      const rStream = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          messages: [{ role: "user", content: "both" }],
          tools,
        }),
      });
      const events = parseSsePayloads(await rStream.text());
      const tcEvent = events.find((e) =>
        Array.isArray(
          (e as { choices?: Array<{ delta?: { tool_calls?: unknown[] } }> }).choices?.[0]?.delta
            ?.tool_calls,
        ),
      ) as {
        choices: Array<{
          delta: { tool_calls: Array<{ index: number; function: { name: string } }> };
        }>;
      };
      expect(tcEvent.choices[0]?.delta.tool_calls.map((c) => [c.index, c.function.name])).toEqual([
        [0, "alpha"],
        [1, "beta"],
      ]);
    } finally {
      await handle.close();
    }
  });

  it("enforces stop sequences in non-streaming and across streaming chunk boundaries", async () => {
    const port = 49_300 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter({
      responder: () => "hello<<STOP>>world",
      chunksFor: () => ["hel", "lo<<", "STOP>>", "world"],
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "say" }],
          stop: "<<STOP>>",
        }),
      });
      const j1 = (await r1.json()) as { choices: Array<{ message: { content: string } }> };
      expect(j1.choices[0]?.message.content).toBe("hello");

      const r2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          messages: [{ role: "user", content: "say" }],
          stop: ["<<STOP>>"],
        }),
      });
      const events = parseSsePayloads(await r2.text());
      const text = events
        .map(
          (e) =>
            (e as { choices?: Array<{ delta?: { content?: string } }> }).choices?.[0]?.delta
              ?.content ?? "",
        )
        .join("");
      expect(text).toBe("hello");

      // Short text shorter than stop sequence must not duplicate on flush
      const rShort = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          messages: [{ role: "user", content: "say" }],
          stop: ["<<<VERY_LONG_STOP_SEQUENCE>>>"],
        }),
      });
      const shortEvents = parseSsePayloads(await rShort.text());
      const shortText = shortEvents
        .map(
          (e) =>
            (e as { choices?: Array<{ delta?: { content?: string } }> }).choices?.[0]?.delta
              ?.content ?? "",
        )
        .join("");
      expect(shortText).toBe("hello<<STOP>>world");
    } finally {
      await handle.close();
    }
  });

  it("enforces response_format json_object and json_schema with repair", async () => {
    const port = 49_400 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    let n = 0;
    const adapter = new MockSdkAdapter({
      responder: () => {
        n++;
        if (n === 1) return "not json";
        if (n === 2) return JSON.stringify({ ok: true });
        if (n === 3) return JSON.stringify({ age: "wrong" });
        return JSON.stringify({ age: 30 });
      },
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const rObj = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "json" }],
          response_format: { type: "json_object" },
        }),
      });
      expect(rObj.status).toBe(200);
      const jObj = (await rObj.json()) as { choices: Array<{ message: { content: string } }> };
      expect(JSON.parse(jObj.choices[0]?.message.content ?? "")).toEqual({ ok: true });

      const rSchema = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          messages: [{ role: "user", content: "age" }],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "person",
              strict: true,
              schema: {
                type: "object",
                properties: { age: { type: "integer" } },
                required: ["age"],
                additionalProperties: false,
              },
            },
          },
        }),
      });
      expect(rSchema.status).toBe(200);
      const events = parseSsePayloads(await rSchema.text());
      const content = events
        .map(
          (e) =>
            (e as { choices?: Array<{ delta?: { content?: string } }> }).choices?.[0]?.delta
              ?.content ?? "",
        )
        .join("");
      expect(JSON.parse(content)).toEqual({ age: 30 });
    } finally {
      await handle.close();
    }
  });

  it("reports usage, stream_options.include_usage, max_completion_tokens, and finish_reason length", async () => {
    const port = 49_500 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const seenMax: Array<number | undefined> = [];
    const adapter = new MockSdkAdapter({
      responder: (req) => {
        seenMax.push(req.maxOutputTokens);
        return "short";
      },
      usageFor: () => ({
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        cacheWriteTokens: 0,
        totalTokens: 17,
        reasoningTokens: 1,
      }),
      finishReasonFor: () => "length",
    });
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 50,
          max_completion_tokens: 25,
        }),
      });
      const j1 = (await r1.json()) as {
        system_fingerprint: string;
        choices: Array<{ finish_reason: string }>;
        usage: {
          prompt_tokens: number;
          completion_tokens: number;
          total_tokens: number;
          prompt_tokens_details: { cached_tokens: number };
          completion_tokens_details: { reasoning_tokens: number };
        };
      };
      expect(seenMax[0]).toBe(25);
      expect(j1.system_fingerprint).toBe("fp_gbc");
      expect(j1.choices[0]?.finish_reason).toBe("length");
      expect(j1.usage).toEqual({
        prompt_tokens: 12,
        completion_tokens: 5,
        total_tokens: 17,
        prompt_tokens_details: { cached_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 1 },
      });

      const r2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      const events = parseSsePayloads(await r2.text());
      const last = events.at(-1) as { choices: unknown[]; usage: { total_tokens: number } };
      expect(last.choices).toEqual([]);
      expect(last.usage.total_tokens).toBe(17);
    } finally {
      await handle.close();
    }
  });

  it("rejects unsupported parameters with 400 + param and accepts ignored sampling params", async () => {
    const port = 49_600 + Math.floor(Math.random() * 100);
    const { profile, store, token } = tempProfile(port);
    const adapter = new MockSdkAdapter([{ id: "grok-4.7" }], () => "ok");
    const handle = await createHttpServer({ profile, adapter, tokenStore: store });
    try {
      const badCases: Array<[Record<string, unknown>, string]> = [
        [{ n: 2 }, "n"],
        [{ logprobs: true }, "logprobs"],
        [{ top_logprobs: 3 }, "top_logprobs"],
        [{ audio: { voice: "alloy" } }, "audio"],
        [{ modalities: ["text", "audio"] }, "modalities"],
        [{ prediction: { type: "content", content: "x" } }, "prediction"],
        [{ stream: false, stream_options: { include_usage: true } }, "stream_options"],
        [{ stop: ["a", "b", "c", "d", "e"] }, "stop"],
        [{ max_tokens: 0 }, "max_tokens"],
      ];
      for (const [extra, expectedParam] of badCases) {
        const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "grok-4.7",
            messages: [{ role: "user", content: "hi" }],
            ...extra,
          }),
        });
        expect(r.status).toBe(400);
        const j = (await r.json()) as { error: { type: string; param: string } };
        expect(j.error.type).toBe("invalid_request_error");
        expect(j.error.param).toBe(expectedParam);
      }

      const okIgnored = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.7",
          messages: [{ role: "user", content: "hi" }],
          temperature: 0.7,
          top_p: 0.9,
          seed: 42,
          presence_penalty: 0.1,
          frequency_penalty: 0.1,
          user: "u1",
          metadata: { tag: "t" },
          store: false,
          reasoning_effort: "low",
        }),
      });
      expect(okIgnored.status).toBe(200);
    } finally {
      await handle.close();
    }
  });
});
