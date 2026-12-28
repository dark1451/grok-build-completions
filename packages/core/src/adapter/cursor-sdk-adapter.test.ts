import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  messages: [] as unknown[],
  cancelled: 0,
  closed: 0,
  waited: 0,
  created: [] as unknown[],
  result: "final text",
}));

vi.mock("@cursor/sdk", () => ({
  readOnlyFs: (fs: unknown) => fs,
  tempFs: () => ({}),
  Cursor: { models: { list: async () => [] } },
  Agent: {
    create: async (options: unknown) => {
      sdk.created.push(options);
      return {
        send: async () => ({
          supports: () => true,
          stream: async function* () {
            for (const m of sdk.messages) {
              yield m;
            }
          },
          cancel: async () => {
            sdk.cancelled++;
          },
          wait: async () => {
            sdk.waited++;
            return { result: sdk.result };
          },
        }),
        close: () => {
          sdk.closed++;
        },
      };
    },
  },
}));

import { CursorSdkAdapter, nativeToolCallsInMessage } from "./cursor-sdk-adapter.js";

const assistant = (content: unknown[]) => ({
  type: "assistant",
  agent_id: "a",
  run_id: "r",
  message: { role: "assistant", content },
});

const request = {
  prompt: "p",
  images: [],
  modelId: "m",
  cwd: "c",
  apiKey: "k",
  tools: [{ function: { name: "screen" } }],
};

beforeEach(() => {
  sdk.messages = [];
  sdk.cancelled = 0;
  sdk.closed = 0;
  sdk.waited = 0;
  sdk.created = [];
  sdk.result = "final text";
});

describe("nativeToolCallsInMessage", () => {
  const declared = new Set(["screen"]);
  it("reads tool_use blocks and tool_call events for declared tools only", () => {
    expect(
      nativeToolCallsInMessage(
        assistant([
          { type: "text", text: "x" },
          { type: "tool_use", id: "1", name: "screen", input: { a: 1 } },
          { type: "tool_use", id: "2", name: "Read", input: { path: "p" } },
        ]),
        declared,
      ),
    ).toEqual([{ name: "screen", arguments: { a: 1 } }]);
    expect(
      nativeToolCallsInMessage(
        { type: "tool_call", name: "screen", status: "running", args: { b: 2 } },
        declared,
      ),
    ).toEqual([{ name: "screen", arguments: { b: 2 } }]);
    expect(
      nativeToolCallsInMessage({ type: "tool_call", name: "screen", status: "running" }, declared),
    ).toEqual([]);
    expect(
      nativeToolCallsInMessage({ type: "tool_call", name: "Grep", args: {} }, declared),
    ).toEqual([]);
  });
});

describe("CursorSdkAdapter native tool capture", () => {
  it("captures a native call to a declared tool, cancels the run and skips the refusal", async () => {
    sdk.messages = [
      assistant([{ type: "text", text: "looking" }]),
      assistant([{ type: "tool_use", id: "1", name: "screen", input: { steps: "[]" } }]),
      assistant([{ type: "text", text: '{"text":"tool unavailable"}' }]),
    ];
    const deltas: string[] = [];
    const iter = new CursorSdkAdapter().streamCompletion(request);
    let next = await iter.next();
    while (!next.done) {
      deltas.push(next.value.delta);
      next = await iter.next();
    }
    expect(next.value).toEqual({
      text: "looking",
      nativeToolCalls: [{ name: "screen", arguments: { steps: "[]" } }],
    });
    expect(deltas).toEqual(["looking"]);
    expect(sdk.cancelled).toBe(1);
    expect(sdk.waited).toBe(0);
    expect(sdk.closed).toBe(1);
    expect(sdk.created[0]).toMatchObject({ tools: [] });
  });

  it("does not load host settings by default and loads all layers when opted in", async () => {
    await new CursorSdkAdapter().complete(request);
    expect(sdk.created[0]).toMatchObject({ local: { settingSources: [] } });
    await new CursorSdkAdapter().complete({ ...request, includeHostSettings: false });
    expect(sdk.created[1]).toMatchObject({ local: { settingSources: [] } });
    await new CursorSdkAdapter().complete({ ...request, includeHostSettings: true });
    expect(sdk.created[2]).toMatchObject({ local: { settingSources: ["all"] } });
  });

  it("ignores native calls to undeclared built-in tools", async () => {
    sdk.messages = [
      assistant([{ type: "tool_use", id: "1", name: "Read", input: { path: "/tmp/x" } }]),
      assistant([{ type: "tool_use", id: "2", name: "Grep", input: { pattern: "x" } }]),
      assistant([{ type: "text", text: '{"text":"done"}' }]),
    ];
    const result = await new CursorSdkAdapter().complete(request);
    expect(result).toEqual({ text: "final text" });
    expect(sdk.cancelled).toBe(0);
  });

  it("does not capture native calls when the client declared no tools", async () => {
    sdk.messages = [assistant([{ type: "tool_use", id: "1", name: "screen", input: {} }])];
    const result = await new CursorSdkAdapter().complete({ ...request, tools: [] });
    expect(result.nativeToolCalls).toBeUndefined();
    expect(sdk.cancelled).toBe(0);
  });
});
