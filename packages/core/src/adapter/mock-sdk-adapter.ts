import type {
  CompletionRequest,
  CompletionResult,
  CompletionStreamDelta,
  CreateSessionOptions,
  ModelInfo,
  SdkAdapter,
  SdkSession,
  TokenUsageSummary,
} from "./types.js";

export interface MockSdkAdapterOptions {
  models?: ModelInfo[];
  responder?: (req: CompletionRequest) => string;
  /** Delay between streamed chunks (ms). */
  chunkDelayMs?: number;
  /** Split final text into streamed chunks. */
  chunksFor?: (text: string) => string[];
  onAbort?: () => void;
  /** Native tool calls to report, per call (attempt) index. */
  nativeToolCallsFor?: (
    req: CompletionRequest,
    callIndex: number,
  ) => CompletionResult["nativeToolCalls"];
  /** Token usage to report, per call (attempt) index. */
  usageFor?: (req: CompletionRequest, callIndex: number) => TokenUsageSummary | undefined;
  /** Finish reason to report, per call (attempt) index. */
  finishReasonFor?: (req: CompletionRequest, callIndex: number) => CompletionResult["finishReason"];
}

export interface MockSessionRecord {
  id: string;
  turns: CompletionRequest[];
  disposed: boolean;
}

const defaultChunks = (text: string): string[] => {
  if (text.length <= 1) {
    return [text];
  }
  const mid = Math.ceil(text.length / 2);
  return [text.slice(0, mid), text.slice(mid)];
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export class MockSdkAdapter implements SdkAdapter {
  private readonly models: ModelInfo[];
  private readonly responder: (req: CompletionRequest) => string;
  private readonly chunkDelayMs: number;
  private readonly chunksFor: (text: string) => string[];
  readonly onAbort?: () => void;
  private readonly nativeToolCallsFor?: MockSdkAdapterOptions["nativeToolCallsFor"];
  private readonly usageFor?: MockSdkAdapterOptions["usageFor"];
  private readonly finishReasonFor?: MockSdkAdapterOptions["finishReasonFor"];
  calls = 0;
  readonly sessions: MockSessionRecord[] = [];

  constructor(
    modelsOrOptions: ModelInfo[] | MockSdkAdapterOptions = {},
    responder?: (req: CompletionRequest) => string,
  ) {
    if (Array.isArray(modelsOrOptions)) {
      this.models = modelsOrOptions;
      this.responder = responder ?? (() => JSON.stringify({ text: "ok" }));
      this.chunkDelayMs = 0;
      this.chunksFor = defaultChunks;
      this.onAbort = undefined;
      this.nativeToolCallsFor = undefined;
      this.usageFor = undefined;
      this.finishReasonFor = undefined;
      return;
    }
    const options = modelsOrOptions;
    this.models = options.models ?? [{ id: "grok-4.7" }];
    this.responder = options.responder ?? (() => JSON.stringify({ text: "ok" }));
    this.chunkDelayMs = options.chunkDelayMs ?? 0;
    this.chunksFor = options.chunksFor ?? defaultChunks;
    this.onAbort = options.onAbort;
    this.nativeToolCallsFor = options.nativeToolCallsFor;
    this.usageFor = options.usageFor;
    this.finishReasonFor = options.finishReasonFor;
  }

  async listModels(): Promise<ModelInfo[]> {
    return this.models;
  }

  async createSession(_options: CreateSessionOptions): Promise<SdkSession> {
    const record: MockSessionRecord = {
      id: `mock-sess-${this.sessions.length + 1}`,
      turns: [],
      disposed: false,
    };
    this.sessions.push(record);
    const self = this;
    const session: SdkSession = {
      get id() {
        return record.id;
      },
      async complete(request: CompletionRequest): Promise<CompletionResult> {
        const iter = this.streamCompletion(request);
        let next = await iter.next();
        while (!next.done) {
          next = await iter.next();
        }
        return next.value;
      },
      async *streamCompletion(
        request: CompletionRequest,
      ): AsyncGenerator<CompletionStreamDelta, CompletionResult> {
        if (record.disposed) {
          throw new Error("Mock session disposed");
        }
        record.turns.push(request);
        return yield* self.streamCompletion(request);
      },
      async dispose(): Promise<void> {
        record.disposed = true;
      },
    };
    return session;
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
    const signal = request.signal;
    if (signal?.aborted) {
      this.onAbort?.();
      signal.throwIfAborted();
    }
    const onSignalAbort = (): void => {
      this.onAbort?.();
    };
    signal?.addEventListener("abort", onSignalAbort, { once: true });
    const callIndex = this.calls++;
    try {
      const text = this.responder(request);
      const native = this.nativeToolCallsFor?.(request, callIndex);
      const usage = this.usageFor?.(request, callIndex);
      const finishReason = this.finishReasonFor?.(request, callIndex);
      for (const chunk of this.chunksFor(text)) {
        await sleep(this.chunkDelayMs, signal);
        yield { delta: chunk };
      }
      return {
        text,
        ...(native && native.length > 0 ? { nativeToolCalls: native } : {}),
        ...(usage ? { usage } : {}),
        ...(finishReason ? { finishReason } : {}),
      };
    } finally {
      signal?.removeEventListener("abort", onSignalAbort);
    }
  }
}
