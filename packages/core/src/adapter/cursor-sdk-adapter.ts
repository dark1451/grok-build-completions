import { Agent, Cursor, readOnlyFs, tempFs } from "@cursor/sdk";
import { declaredToolNames, matchDeclaredToolName } from "../openai/native-tool-calls.js";
import { normalizeTextDelta } from "./text-delta.js";
import type {
  CompletionRequest,
  CompletionResult,
  CompletionStreamDelta,
  ModelInfo,
  NativeToolCall,
  SdkAdapter,
} from "./types.js";

/**
 * Finds native tool calls in one SDK stream message whose name is a tool the
 * client declared. Calls to any other name (SDK built-ins such as Read or Grep)
 * are ignored.
 */
export function nativeToolCallsInMessage(
  msg: unknown,
  declared: ReadonlySet<string>,
): NativeToolCall[] {
  if (!msg || typeof msg !== "object" || declared.size === 0) {
    return [];
  }
  const m = msg as Record<string, unknown>;
  const found: NativeToolCall[] = [];
  if (m.type === "assistant") {
    const content = (m.message as { content?: unknown } | undefined)?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object") {
          const b = block as Record<string, unknown>;
          if (b.type === "tool_use" && typeof b.name === "string") {
            const name = matchDeclaredToolName(b.name, declared);
            if (name) {
              found.push({ name, arguments: b.input });
            }
          }
        }
      }
    }
  } else if (
    m.type === "tool_call" &&
    typeof m.name === "string" &&
    m.args !== undefined &&
    (m.truncated as { args?: boolean } | undefined)?.args !== true
  ) {
    const name = matchDeclaredToolName(m.name, declared);
    if (name) {
      found.push({ name, arguments: m.args });
    }
  }
  return found;
}

export class CursorSdkAdapter implements SdkAdapter {
  async listModels(apiKey: string, signal?: AbortSignal): Promise<ModelInfo[]> {
    signal?.throwIfAborted();
    const models = await Cursor.models.list({ apiKey });
    signal?.throwIfAborted();
    return models.map((m) => ({ id: m.id }));
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const iter = this.streamCompletion(request);
    let next = await iter.next();
    while (!next.done) {
      next = await iter.next();
    }
    return next.value;
  }

  async *streamCompletion(
    request: CompletionRequest,
  ): AsyncGenerator<CompletionStreamDelta, CompletionResult> {
    const declared = declaredToolNames(request.tools ?? []);
    const fs = readOnlyFs(tempFs({}));
    // `tools: []` asks the SDK for no built-in tools (see AgentOptions.tools).
    const agent = await Agent.create({
      apiKey: request.apiKey,
      model: { id: request.modelId, ...(request.modelParams ?? {}) } as { id: string },
      tools: [],
      local: {
        cwd: request.cwd,
        fs,
      },
    });

    let run: Awaited<ReturnType<typeof agent.send>> | undefined;
    try {
      run = await agent.send(
        {
          text: request.prompt,
          images: request.images.map((img) => ({
            data: img.data,
            mimeType: img.mimeType,
          })),
        },
        {
          signal: request.signal,
          ...(request.maxOutputTokens !== undefined
            ? { limits: { maxOutputTokens: request.maxOutputTokens } }
            : {}),
        },
      );

      const onAbort = (): void => {
        void run?.cancel().catch(() => undefined);
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        let streamedFull = "";
        const nativeToolCalls: NativeToolCall[] = [];

        if (run.supports("stream")) {
          for await (const msg of run.stream()) {
            request.signal?.throwIfAborted();
            const native = nativeToolCallsInMessage(msg, declared);
            if (native.length > 0) {
              // The model called a client tool natively. Stop the run here so the
              // model does not continue into a "tool unavailable" answer.
              nativeToolCalls.push(...native);
              if (run.supports("cancel")) {
                await run.cancel().catch(() => undefined);
              }
              break;
            }
            if (msg.type === "assistant") {
              for (const block of msg.message.content) {
                if (block.type === "text" && block.text) {
                  const { delta, full } = normalizeTextDelta(streamedFull, block.text);
                  streamedFull = full;
                  if (delta) {
                    yield { delta };
                  }
                }
              }
            }
          }
        }

        if (nativeToolCalls.length > 0) {
          return {
            text: streamedFull,
            nativeToolCalls,
            ...(run.usage ? { usage: run.usage } : {}),
          };
        }

        const result = await run.wait();
        const final = result.result ?? streamedFull;
        const usage = result.usage ?? run.usage;
        const finishReason =
          result.status === "error" && result.error?.code === "run_limit_reached"
            ? "length"
            : undefined;
        return {
          text: final,
          ...(usage ? { usage } : {}),
          ...(finishReason ? { finishReason } : {}),
        };
      } finally {
        request.signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      agent.close();
    }
  }
}
