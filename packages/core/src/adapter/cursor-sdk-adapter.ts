import { Agent, Cursor, readOnlyFs, tempFs } from "@cursor/sdk";
import { normalizeTextDelta } from "./text-delta.js";
import type {
  CompletionRequest,
  CompletionResult,
  CompletionStreamDelta,
  ModelInfo,
  SdkAdapter,
} from "./types.js";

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
    const fs = readOnlyFs(tempFs({}));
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
        { signal: request.signal },
      );

      const onAbort = (): void => {
        void run?.cancel().catch(() => undefined);
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        let streamedFull = "";

        if (run.supports("stream")) {
          for await (const msg of run.stream()) {
            request.signal?.throwIfAborted();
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

        const result = await run.wait();
        const final = result.result ?? streamedFull;
        return { text: final };
      } finally {
        request.signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      agent.close();
    }
  }
}
