import crypto from "node:crypto";
import type { SdkAdapter } from "../adapter/types.js";
import { resolveModelId } from "../adapter/types.js";
import type { JsonLogger } from "../logger/json-logger.js";
import { isHttpImageUrl, parseDataImageUrl } from "../openai/images.js";
import { type ChatMessage, messagesToPrompt } from "../openai/prompt-builder.js";
import {
  parseModelOutput,
  type ToolDefinition,
  toOpenAIToolCalls,
} from "../openai/tool-emulator.js";
import type { ResolvedProfile } from "../types/profile.js";

export interface ChatCompletionRequest {
  model?: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  stream?: boolean;
}

export interface ChatCompletionJSON {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: ReturnType<typeof toOpenAIToolCalls>[];
    };
    finish_reason: string;
  }>;
}

export class ChatHandler {
  private inflight = 0;

  constructor(
    private readonly profile: ResolvedProfile,
    private readonly adapter: SdkAdapter,
    private readonly apiKey: string,
    private readonly log: JsonLogger,
  ) {}

  async handle(
    body: ChatCompletionRequest,
    options: { requestId: string; signal: AbortSignal },
  ): Promise<ChatCompletionJSON> {
    if (this.inflight >= this.profile.maxConcurrent) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }
    this.inflight++;
    try {
      return await this.handleInner(body, options);
    } finally {
      this.inflight--;
    }
  }

  private async handleInner(
    body: ChatCompletionRequest,
    options: { requestId: string; signal: AbortSignal },
  ): Promise<ChatCompletionJSON> {
    const tools = body.tools ?? [];
    const toolsJson = tools.length > 0 ? JSON.stringify(tools) : null;
    validateImagesInMessages(body.messages);

    const { text: prompt, images } = messagesToPrompt(body.messages, toolsJson);
    const { id: modelId, params } = resolveModelId(
      body.model,
      this.profile.model,
      this.profile.modelMap,
    );

    const started = Date.now();
    let attempt = 0;
    let lastError = "Model output invalid";
    let rawText = "";

    while (attempt <= this.profile.maxRepairRetries) {
      options.signal.throwIfAborted();
      const repairHint =
        attempt === 0
          ? ""
          : `\n\nPrevious response failed validation: ${lastError}. Fix the JSON and respond again.`;
      const result = await this.adapter.complete({
        prompt: prompt + repairHint,
        images,
        modelId,
        modelParams: params,
        cwd: this.profile.stateDir,
        apiKey: this.apiKey,
        signal: options.signal,
      });
      rawText = result.text;
      const parsed = parseModelOutput(rawText, tools);
      // Without tools the model is not asked for the JSON envelope, so plain text is the answer.
      if (tools.length === 0 && "error" in parsed && rawText.trim()) {
        this.log.info("chat completion", {
          requestId: options.requestId,
          model: modelId,
          durationMs: Date.now() - started,
          kind: "text",
        });
        return buildCompletion(modelId, rawText.trim(), null, "stop");
      }
      if ("error" in parsed) {
        lastError = parsed.error;
        attempt++;
        continue;
      }
      if (parsed.kind === "text") {
        this.log.info("chat completion", {
          requestId: options.requestId,
          model: modelId,
          durationMs: Date.now() - started,
          kind: "text",
        });
        return buildCompletion(modelId, parsed.text, null, "stop");
      }
      if (tools.length === 0) {
        return buildCompletion(
          modelId,
          parsed.kind === "tool" ? JSON.stringify(parsed) : rawText,
          null,
          "stop",
        );
      }
      const tc = toOpenAIToolCalls(parsed.name, parsed.arguments);
      this.log.info("chat completion", {
        requestId: options.requestId,
        model: modelId,
        durationMs: Date.now() - started,
        kind: "tool",
      });
      return buildCompletion(modelId, null, [tc], "tool_calls");
    }

    throw new ServerError(502, "api_error", lastError);
  }
}

export function buildCompletion(
  model: string,
  content: string | null,
  toolCalls: ReturnType<typeof toOpenAIToolCalls>[] | null,
  finish: string,
): ChatCompletionJSON {
  return {
    id: `chatcmpl-${crypto.randomBytes(12).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finish,
      },
    ],
  };
}

export function validateImagesInMessages(messages: ChatMessage[]): void {
  for (const msg of messages) {
    const content = msg.content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (part && typeof part === "object" && (part as { type?: string }).type === "image_url") {
        const url = (part as { image_url?: { url?: string } }).image_url?.url;
        if (typeof url === "string" && isHttpImageUrl(url)) {
          throw new ServerError(
            400,
            "invalid_request_error",
            "http(s) image URLs are not supported",
          );
        }
        if (typeof url === "string" && url.startsWith("data:")) {
          const parsed = parseDataImageUrl(url);
          if ("error" in parsed) {
            throw new ServerError(400, "invalid_request_error", parsed.error);
          }
        }
      }
    }
  }
}

export class ServerError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
    this.name = "ServerError";
  }
}
