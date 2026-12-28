import type { ParsedImage } from "../openai/images.js";
import type { ToolDefinition } from "../openai/tool-emulator.js";
import type { ModelMapEntry } from "../types/profile.js";

export interface ModelInfo {
  id: string;
}

/** A tool call the model emitted through the SDK's native tool-use channel. */
export interface NativeToolCall {
  name: string;
  arguments: unknown;
}

/** Per-turn token usage reported by the underlying SDK. */
export interface TokenUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
}

export interface CompletionRequest {
  prompt: string;
  /** Tools the client declared; native SDK tool calls to these names are captured. */
  tools?: ToolDefinition[];
  images: ParsedImage[];
  modelId: string;
  modelParams?: Record<string, unknown>;
  /** Optional output token cap mapped to SDK RunLimits.maxOutputTokens. */
  maxOutputTokens?: number;
  cwd: string;
  apiKey: string;
  signal?: AbortSignal;
}

export interface CompletionResult {
  text: string;
  /** Native tool calls captured for client-declared tools, if the model made any. */
  nativeToolCalls?: NativeToolCall[];
  /** Token usage reported by the SDK when available. */
  usage?: TokenUsageSummary;
  /** Completion finish reason reported by the SDK when abnormal (e.g. length). */
  finishReason?: "stop" | "length" | "content_filter";
}

/** One incremental assistant text piece (never cumulative). */
export interface CompletionStreamDelta {
  delta: string;
}

export interface CreateSessionOptions {
  modelId: string;
  modelParams?: Record<string, unknown>;
  cwd: string;
  apiKey: string;
  signal?: AbortSignal;
}

/** A reusable SDK agent session kept alive across /v1/responses turns. */
export interface SdkSession {
  readonly id: string;
  complete(request: CompletionRequest): Promise<CompletionResult>;
  streamCompletion(
    request: CompletionRequest,
  ): AsyncGenerator<CompletionStreamDelta, CompletionResult>;
  dispose(): Promise<void>;
}

export interface SdkAdapter {
  listModels(apiKey: string, signal?: AbortSignal): Promise<ModelInfo[]>;
  complete(request: CompletionRequest): Promise<CompletionResult>;
  streamCompletion(
    request: CompletionRequest,
  ): AsyncGenerator<CompletionStreamDelta, CompletionResult>;
  createSession?(options: CreateSessionOptions): Promise<SdkSession>;
}

export function resolveModelId(
  requested: string | undefined,
  defaultModel: string,
  modelMap: Record<string, ModelMapEntry>,
): { id: string; params?: Record<string, unknown> } {
  const name = requested ?? defaultModel;
  const mapped = Object.hasOwn(modelMap, name) ? modelMap[name] : undefined;
  if (mapped) {
    return { id: mapped.id, params: mapped.params };
  }
  return { id: name };
}
