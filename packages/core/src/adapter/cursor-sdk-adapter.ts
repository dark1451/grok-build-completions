import { Agent, Cursor, readOnlyFs, tempFs } from "@cursor/sdk";
import type { CompletionRequest, CompletionResult, ModelInfo, SdkAdapter } from "./types.js";

export class CursorSdkAdapter implements SdkAdapter {
  async listModels(apiKey: string, signal?: AbortSignal): Promise<ModelInfo[]> {
    signal?.throwIfAborted();
    const models = await Cursor.models.list({ apiKey });
    return models.map((m) => ({ id: m.id }));
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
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

    try {
      const run = await agent.send(
        {
          text: request.prompt,
          images: request.images.map((img) => ({
            data: img.data,
            mimeType: img.mimeType,
          })),
        },
        {},
      );

      if (request.onTextDelta && run.supports("stream")) {
        let text = "";
        for await (const msg of run.stream()) {
          request.signal?.throwIfAborted();
          if (msg.type === "assistant") {
            for (const block of msg.message.content) {
              if (block.type === "text" && block.text) {
                text += block.text;
                request.onTextDelta(block.text);
              }
            }
          }
        }
        const result = await run.wait();
        const final = result.result ?? text;
        return { text: final };
      }

      const result = await run.wait();
      return { text: result.result ?? "" };
    } finally {
      agent.close();
    }
  }
}
