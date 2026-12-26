import type { CompletionRequest, ModelInfo, SdkAdapter } from "./types.js";

export class MockSdkAdapter implements SdkAdapter {
  constructor(
    private readonly models: ModelInfo[] = [{ id: "grok-4.7" }],
    private readonly responder: (req: CompletionRequest) => string = () =>
      JSON.stringify({ text: "ok" }),
  ) {}

  async listModels(): Promise<ModelInfo[]> {
    return this.models;
  }

  async complete(request: CompletionRequest): Promise<{ text: string }> {
    request.signal?.throwIfAborted();
    const text = this.responder(request);
    if (request.onTextDelta) {
      request.onTextDelta(text);
    }
    return { text };
  }
}
