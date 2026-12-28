import crypto from "node:crypto";
import type { ServerResponse } from "node:http";
import type { OpenAIErrorBody } from "../openai/errors.js";
import { type OpenAIChatUsage, toOpenAIChatUsage } from "../openai/usage.js";
import type { ChatCompletionJSON } from "./chat-handler.js";

export const SYSTEM_FINGERPRINT = "fp_gbc";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

function flush(res: ServerResponse): void {
  const maybeFlush = res as ServerResponse & { flush?: () => void };
  maybeFlush.flush?.();
}

function writeEvent(res: ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
  flush(res);
}

export interface SseStreamMeta {
  id: string;
  created: number;
  model: string;
  includeUsage?: boolean;
}

export class SseStreamWriter {
  private roleSent = false;

  constructor(
    private readonly res: ServerResponse,
    readonly meta: SseStreamMeta,
  ) {}

  static begin(
    res: ServerResponse,
    model: string,
    overrides?: Partial<Pick<SseStreamMeta, "id" | "created" | "includeUsage">>,
  ): SseStreamWriter {
    const meta: SseStreamMeta = {
      id: overrides?.id ?? `chatcmpl-${crypto.randomBytes(12).toString("hex")}`,
      created: overrides?.created ?? Math.floor(Date.now() / 1000),
      model,
      includeUsage: overrides?.includeUsage ?? false,
    };
    res.writeHead(200, SSE_HEADERS);
    flush(res);
    return new SseStreamWriter(res, meta);
  }

  writeRoleAssistant(): void {
    if (this.roleSent) {
      return;
    }
    this.roleSent = true;
    writeEvent(this.res, {
      id: this.meta.id,
      object: "chat.completion.chunk",
      created: this.meta.created,
      model: this.meta.model,
      system_fingerprint: SYSTEM_FINGERPRINT,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    });
  }

  writeContentDelta(content: string): void {
    if (!content) {
      return;
    }
    this.writeRoleAssistant();
    writeEvent(this.res, {
      id: this.meta.id,
      object: "chat.completion.chunk",
      created: this.meta.created,
      model: this.meta.model,
      system_fingerprint: SYSTEM_FINGERPRINT,
      choices: [
        {
          index: 0,
          delta: { content },
          finish_reason: null,
        },
      ],
    });
  }

  writeToolCalls(
    toolCalls: NonNullable<ChatCompletionJSON["choices"][0]["message"]["tool_calls"]>,
  ): void {
    this.writeRoleAssistant();
    const indexed = toolCalls.map((tc, index) => ({ index, ...tc }));
    writeEvent(this.res, {
      id: this.meta.id,
      object: "chat.completion.chunk",
      created: this.meta.created,
      model: this.meta.model,
      system_fingerprint: SYSTEM_FINGERPRINT,
      choices: [
        {
          index: 0,
          delta: { tool_calls: indexed },
          finish_reason: null,
        },
      ],
    });
  }

  finish(finishReason: string, usage?: OpenAIChatUsage): void {
    writeEvent(this.res, {
      id: this.meta.id,
      object: "chat.completion.chunk",
      created: this.meta.created,
      model: this.meta.model,
      system_fingerprint: SYSTEM_FINGERPRINT,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    });
    if (this.meta.includeUsage) {
      writeEvent(this.res, {
        id: this.meta.id,
        object: "chat.completion.chunk",
        created: this.meta.created,
        model: this.meta.model,
        system_fingerprint: SYSTEM_FINGERPRINT,
        choices: [],
        usage: usage ?? toOpenAIChatUsage(undefined),
      });
    }
    this.res.write("data: [DONE]\n\n");
    flush(this.res);
    this.res.end();
  }

  writeError(body: OpenAIErrorBody): void {
    writeEvent(this.res, body);
    this.res.write("data: [DONE]\n\n");
    flush(this.res);
    this.res.end();
  }
}

/** Legacy single-shot SSE (non-incremental) for tests that still call it internally. */
export function writeSseFromCompletion(res: ServerResponse, completion: ChatCompletionJSON): void {
  const writer = SseStreamWriter.begin(res, completion.model, {
    id: completion.id,
    created: completion.created,
  });
  const choice = completion.choices[0];
  if (choice.message.content != null) {
    writer.writeContentDelta(choice.message.content);
  }
  if (choice.message.tool_calls) {
    writer.writeToolCalls(choice.message.tool_calls);
  }
  writer.finish(choice.finish_reason, completion.usage);
}
