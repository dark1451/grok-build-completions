import type { TokenUsageSummary } from "../adapter/types.js";

export interface OpenAIChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: {
    cached_tokens: number;
  };
  completion_tokens_details?: {
    reasoning_tokens: number;
  };
}

export function toOpenAIChatUsage(usage?: TokenUsageSummary): OpenAIChatUsage {
  if (!usage) {
    return {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    };
  }
  const completionTokens = Math.max(0, usage.outputTokens);
  const totalTokens = Math.max(completionTokens, usage.totalTokens);
  const promptTokens =
    totalTokens >= completionTokens
      ? totalTokens - completionTokens
      : Math.max(0, usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    prompt_tokens_details: {
      cached_tokens: Math.max(0, usage.cacheReadTokens),
    },
    completion_tokens_details: {
      reasoning_tokens: Math.max(0, usage.reasoningTokens ?? 0),
    },
  };
}
