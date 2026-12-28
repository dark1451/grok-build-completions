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

export interface CompletionRequest {
  prompt: string;
  /** Tools the client declared; native SDK tool calls to these names are captured. */
  tools?: ToolDefinition[];
  images: ParsedImage[];
  modelId: string;
  modelParams?: Record<string, unknown>;
  cwd: string;
  apiKey: string;
  signal?: AbortSignal;
  /**
   * Load ambient settings (rules, skills, plugins) from the host machine.
   * Omitted or false: the SDK loads none of them.
   */
  includeHostSettings?: boolean;
}

export interface CompletionResult {
  text: string;
  /** Native tool calls captured for client-declared tools, if the model made any. */
  nativeToolCalls?: NativeToolCall[];
}

/** One incremental assistant text piece (never cumulative). */
export interface CompletionStreamDelta {
  delta: string;
}

export interface SdkAdapter {
  listModels(apiKey: string, signal?: AbortSignal): Promise<ModelInfo[]>;
  complete(request: CompletionRequest): Promise<CompletionResult>;
  streamCompletion(
    request: CompletionRequest,
  ): AsyncGenerator<CompletionStreamDelta, CompletionResult>;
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
