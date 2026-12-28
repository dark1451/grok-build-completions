import crypto from "node:crypto";
import type { ServerResponse } from "node:http";
import { scanToolEnvelope } from "../adapter/json-text-stream.js";
import type { CompletionResult, SdkAdapter } from "../adapter/types.js";
import { resolveModelId } from "../adapter/types.js";
import { isModelAllowed, modelNotAllowedMessage } from "../config/model-allowlist.js";
import type { ContentLogger } from "../logger/content-logger.js";
import type { JsonLogger } from "../logger/json-logger.js";
import { HTTP } from "../openai/errors.js";
import { isHttpImageUrl, parseDataImageUrl } from "../openai/images.js";
import {
  type NativeToolCall,
  normalizeNativeArguments,
  parametersSchemaFor,
} from "../openai/native-tool-calls.js";
import { type ChatMessage, messagesToPrompt } from "../openai/prompt-builder.js";
import {
  parseModelOutput,
  type ToolDefinition,
  toOpenAIToolCalls,
} from "../openai/tool-emulator.js";
import type { ResolvedProfile } from "../types/profile.js";
import { SseStreamWriter } from "./sse.js";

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

interface AttemptRecord {
  attempt: number;
  repair: boolean;
  sdkPrompt: string;
  sdkImages: Array<{ mimeType: string; bytes: number }>;
  rawOutput?: string;
  parsed?: unknown;
  error?: string;
}

/** Collects one request's content for the opt-in content log. */
class ContentTrace {
  readonly attempts: AttemptRecord[] = [];
  result: Record<string, unknown> | undefined;
  private current: AttemptRecord | undefined;

  constructor(
    private readonly logger: ContentLogger,
    private readonly base: Record<string, unknown>,
    private readonly started: number,
  ) {}

  beginAttempt(
    attempt: number,
    sdkPrompt: string,
    images: Array<{ data: string; mimeType: string }>,
  ): void {
    this.current = {
      attempt,
      repair: attempt > 0,
      sdkPrompt,
      sdkImages: images.map((img) => ({
        mimeType: img.mimeType,
        bytes: Buffer.from(img.data, "base64").length,
      })),
    };
    this.attempts.push(this.current);
  }

  rawOutput(text: string): void {
    if (this.current) {
      this.current.rawOutput = text;
    }
  }

  parsed(value: unknown): void {
    if (this.current) {
      this.current.parsed = value;
    }
  }

  attemptError(message: string): void {
    if (this.current && this.current.error === undefined) {
      this.current.error = message;
    }
  }

  finish(result: Record<string, unknown>): void {
    this.result = result;
  }

  write(): void {
    this.logger.write({
      ts: new Date().toISOString(),
      ...this.base,
      attempts: this.attempts,
      result: this.result ?? { kind: "incomplete" },
      durationMs: Date.now() - this.started,
    });
  }
}

type ParsedAttempt = ReturnType<typeof parseModelOutput>;

/**
 * Converts native SDK tool calls for client-declared tools into the same parsed
 * shape as a JSON text tool call, so both go through the same validation.
 */
function parseNativeToolCalls(
  calls: NativeToolCall[],
  tools: ToolDefinition[],
): ParsedAttempt | undefined {
  const declared = new Set(
    tools.map((t) => t.function?.name).filter((n): n is string => typeof n === "string"),
  );
  const call = calls.find((c) => declared.has(c.name));
  if (!call) {
    return undefined;
  }
  const schema = parametersSchemaFor(call.name, tools);
  const args = normalizeNativeArguments(call.arguments, schema);
  if (!args.ok) {
    return { error: args.error };
  }
  const validated = validateNativeArguments(call.name, args.value, tools);
  if ("kind" in validated && validated.kind === "tool") {
    return { kind: "tool", name: call.name, arguments: validated.arguments };
  }
  if ("error" in validated) {
    return { error: String(validated.error) };
  }
  return { error: "Native tool call could not be parsed" };
}

function validateNativeArguments(
  name: string,
  args: Record<string, unknown>,
  tools: ToolDefinition[],
): ParsedAttempt {
  // Reuse the text path's validation by wrapping the call in the JSON text format.
  return parseModelOutput(JSON.stringify({ tool: name, arguments: args }), tools);
}

function parseAttemptOutput(
  result: CompletionResult,
  tools: ToolDefinition[],
  options: { allowTextToolFallback?: boolean } = {},
): ParsedAttempt {
  const fromText = parseModelOutput(result.text, tools);
  if (tools.length > 0 && result.nativeToolCalls && result.nativeToolCalls.length > 0) {
    const native = parseNativeToolCalls(result.nativeToolCalls, tools);
    if (native && !("error" in native)) {
      return native;
    }
    // A native call that does not validate does not discard a valid JSON tool
    // call or text answer the model also wrote.
    // Only a valid text-format tool call replaces it; a text answer may be the
    // refusal that follows the failed native call, so the native error goes to repair.
    if (
      options.allowTextToolFallback !== false &&
      native &&
      !("error" in fromText) &&
      fromText.kind === "tool"
    ) {
      return fromText;
    }
    if (native) {
      return native;
    }
  }
  return fromText;
}

function toolSummary(tools: ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: t.type,
    name: t.function?.name,
    description: t.function?.description,
    parameters: t.function?.parameters,
  }));
}

export class ChatHandler {
  private inflight = 0;

  /**
   * The allowlist is checked against the name the client asked for (or the default
   * model when the request has none), before modelMap rewrites it.
   */
  private assertModelAllowed(body: ChatCompletionRequest): void {
    const requested = body.model ?? this.profile.model;
    if (!isModelAllowed(requested, this.profile.allowedModels)) {
      throw new ServerError(400, "invalid_request_error", modelNotAllowedMessage(requested));
    }
  }

  constructor(
    private readonly profile: ResolvedProfile,
    private readonly adapter: SdkAdapter,
    private readonly apiKey: string,
    private readonly log: JsonLogger,
    private readonly contentLog: ContentLogger | null = null,
  ) {}

  private startTrace(
    body: ChatCompletionRequest,
    requestId: string,
    stream: boolean,
    modelId: string,
    started: number,
  ): ContentTrace | null {
    if (!this.contentLog) {
      return null;
    }
    const tools = body.tools ?? [];
    return new ContentTrace(
      this.contentLog,
      {
        requestId,
        stream,
        requestedModel: body.model ?? null,
        model: modelId,
        messages: body.messages,
        tools: toolSummary(tools),
      },
      started,
    );
  }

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
    this.assertModelAllowed(body);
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
    const trace = this.startTrace(body, options.requestId, false, modelId, started);
    try {
      return await this.runAttempts(options, {
        tools,
        prompt,
        images,
        modelId,
        params,
        started,
        trace,
      });
    } catch (err) {
      trace?.finish({
        kind: "error",
        error: options.signal.aborted
          ? "Request aborted"
          : err instanceof Error
            ? err.message
            : String(err),
      });
      throw err;
    } finally {
      trace?.write();
    }
  }

  private async runAttempts(
    options: { requestId: string; signal: AbortSignal },
    ctx: {
      tools: ToolDefinition[];
      prompt: string;
      images: Array<{ data: string; mimeType: string }>;
      modelId: string;
      params: Record<string, unknown> | undefined;
      started: number;
      trace: ContentTrace | null;
    },
  ): Promise<ChatCompletionJSON> {
    const { tools, prompt, images, modelId, params, started, trace } = ctx;
    let attempt = 0;
    let lastError = "Model output invalid";
    let rawText = "";

    while (attempt <= this.profile.maxRepairRetries) {
      options.signal.throwIfAborted();
      const repairHint =
        attempt === 0
          ? ""
          : `\n\nPrevious response failed validation: ${lastError}. Fix the JSON and respond again.`;
      trace?.beginAttempt(attempt, prompt + repairHint, images);
      let result: { text: string };
      try {
        result = await this.adapter.complete({
          prompt: prompt + repairHint,
          images,
          modelId,
          modelParams: params,
          cwd: this.profile.stateDir,
          apiKey: this.apiKey,
          signal: options.signal,
          tools,
          includeHostSettings: this.profile.includeHostSettings,
        });
      } catch (err) {
        trace?.attemptError(err instanceof Error ? err.message : String(err));
        throw err;
      }
      rawText = result.text;
      trace?.rawOutput(rawText);
      const parsed = parseAttemptOutput(result, tools);
      trace?.parsed(parsed);
      // Without tools the model is not asked for the JSON envelope, so plain text is the answer.
      if (tools.length === 0 && "error" in parsed && rawText.trim()) {
        this.log.info("chat completion", {
          requestId: options.requestId,
          model: modelId,
          durationMs: Date.now() - started,
          kind: "text",
        });
        trace?.finish({ kind: "text", content: rawText.trim(), finish_reason: "stop" });
        return buildCompletion(modelId, rawText.trim(), null, "stop");
      }
      if ("error" in parsed) {
        lastError = parsed.error;
        trace?.attemptError(parsed.error);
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
        trace?.finish({ kind: "text", content: parsed.text, finish_reason: "stop" });
        return buildCompletion(modelId, parsed.text, null, "stop");
      }
      if (tools.length === 0) {
        const content = parsed.kind === "tool" ? JSON.stringify(parsed) : rawText;
        trace?.finish({ kind: "text", content, finish_reason: "stop" });
        return buildCompletion(modelId, content, null, "stop");
      }
      const tc = toOpenAIToolCalls(parsed.name, parsed.arguments);
      this.log.info("chat completion", {
        requestId: options.requestId,
        model: modelId,
        durationMs: Date.now() - started,
        kind: "tool",
      });
      trace?.finish({ kind: "tool_calls", tool_calls: [tc], finish_reason: "tool_calls" });
      return buildCompletion(modelId, null, [tc], "tool_calls");
    }

    trace?.finish({ kind: "error", error: lastError, status: 502 });
    throw new ServerError(502, "api_error", lastError);
  }

  /**
   * Incremental OpenAI SSE: forward SDK text deltas as they arrive.
   * Tool requests: the model answers with a JSON envelope. A {"text":"..."} envelope
   * is decoded incrementally and forwarded as content deltas; {"tool":...} envelopes
   * are buffered and emitted as tool_calls once validated. Plain text is forwarded as-is.
   */
  async handleStream(
    body: ChatCompletionRequest,
    options: { requestId: string; signal: AbortSignal },
    res: ServerResponse,
  ): Promise<void> {
    if (this.inflight >= this.profile.maxConcurrent) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }
    this.inflight++;
    let writer: SseStreamWriter | undefined;
    let trace: ContentTrace | null = null;
    try {
      this.assertModelAllowed(body);
      const tools = body.tools ?? [];
      const toolsJson = tools.length > 0 ? JSON.stringify(tools) : null;
      validateImagesInMessages(body.messages);

      const { text: prompt, images } = messagesToPrompt(body.messages, toolsJson);
      const { id: modelId, params } = resolveModelId(
        body.model,
        this.profile.model,
        this.profile.modelMap,
      );

      writer = SseStreamWriter.begin(res, modelId);
      const started = Date.now();
      trace = this.startTrace(body, options.requestId, true, modelId, started);
      let attempt = 0;
      let lastError = "Model output invalid";

      while (attempt <= this.profile.maxRepairRetries) {
        options.signal.throwIfAborted();
        const repairHint =
          attempt === 0
            ? ""
            : `\n\nPrevious response failed validation: ${lastError}. Fix the JSON and respond again.`;
        const streamLive = attempt === 0;
        let rawText = "";
        let streamedDeltas = false;
        let envelopeStreamed = "";
        let plainForwarded = 0;
        let nativeToolCalls: NativeToolCall[] | undefined;

        trace?.beginAttempt(attempt, prompt + repairHint, images);
        try {
          if (streamLive && tools.length === 0) {
            const iter = this.adapter.streamCompletion({
              prompt: prompt + repairHint,
              images,
              modelId,
              modelParams: params,
              cwd: this.profile.stateDir,
              apiKey: this.apiKey,
              signal: options.signal,
              tools,
              includeHostSettings: this.profile.includeHostSettings,
            });
            let next = await iter.next();
            while (!next.done) {
              rawText += next.value.delta;
              streamedDeltas = true;
              writer.writeContentDelta(next.value.delta);
              next = await iter.next();
            }
            rawText = next.value.text;
          } else if (streamLive && tools.length > 0) {
            const iter = this.adapter.streamCompletion({
              prompt: prompt + repairHint,
              images,
              modelId,
              modelParams: params,
              cwd: this.profile.stateDir,
              apiKey: this.apiKey,
              signal: options.signal,
              tools,
              includeHostSettings: this.profile.includeHostSettings,
            });
            let next = await iter.next();
            while (!next.done) {
              rawText += next.value.delta;
              const scan = scanToolEnvelope(rawText);
              if (scan.kind === "plain") {
                // Model ignored the JSON envelope instruction and answered in plain text.
                const piece = rawText.slice(plainForwarded);
                plainForwarded = rawText.length;
                if (piece) {
                  streamedDeltas = true;
                  writer.writeContentDelta(piece);
                }
              } else if (scan.kind === "text" && scan.text.startsWith(envelopeStreamed)) {
                // Text envelope {"text":"..."}: forward the decoded string as it grows.
                const piece = scan.text.slice(envelopeStreamed.length);
                envelopeStreamed = scan.text;
                if (piece) {
                  streamedDeltas = true;
                  writer.writeContentDelta(piece);
                }
              }
              // "tool" envelopes and undecided prefixes stay buffered until validated.
              next = await iter.next();
            }
            rawText = next.value.text;
            nativeToolCalls = next.value.nativeToolCalls;
          } else {
            const result = await this.adapter.complete({
              prompt: prompt + repairHint,
              images,
              modelId,
              modelParams: params,
              cwd: this.profile.stateDir,
              apiKey: this.apiKey,
              signal: options.signal,
              tools,
              includeHostSettings: this.profile.includeHostSettings,
            });
            rawText = result.text;
            nativeToolCalls = result.nativeToolCalls;
          }
        } catch (err) {
          trace?.rawOutput(rawText);
          trace?.attemptError(err instanceof Error ? err.message : String(err));
          throw err;
        }
        trace?.rawOutput(rawText);

        const parsed = parseAttemptOutput({ text: rawText, nativeToolCalls }, tools, {
          // Plain text forwarded earlier may already contain this JSON tool call.
          allowTextToolFallback: plainForwarded === 0,
        });
        trace?.parsed(parsed);
        if (tools.length === 0 && "error" in parsed && rawText.trim()) {
          if (!streamedDeltas) {
            writer.writeContentDelta(rawText.trim());
          }
          this.log.info("chat completion stream", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
          });
          trace?.finish({ kind: "text", content: rawText.trim(), finish_reason: "stop" });
          writer.finish("stop");
          return;
        }
        if ("error" in parsed) {
          lastError = parsed.error;
          trace?.attemptError(parsed.error);
          // Plain preamble text forwarded before a native call is not an answer,
          // so a failed native call can still be repaired like the non-streaming path.
          const onlyPreambleStreamed =
            streamedDeltas &&
            envelopeStreamed === "" &&
            // Forwarded plain text containing "{" may be a JSON envelope sent as content.
            !rawText.includes("{") &&
            (nativeToolCalls?.length ?? 0) > 0;
          if (streamedDeltas && !onlyPreambleStreamed) {
            trace?.finish({ kind: "error", error: lastError });
            writer.writeError(HTTP.apiError(lastError).body);
            return;
          }
          attempt++;
          continue;
        }
        if (parsed.kind === "text") {
          const text = parsed.text;
          if (!streamedDeltas) {
            writer.writeContentDelta(text);
          } else if (
            envelopeStreamed &&
            text.startsWith(envelopeStreamed) &&
            text.length > envelopeStreamed.length
          ) {
            writer.writeContentDelta(text.slice(envelopeStreamed.length));
          }
          this.log.info("chat completion stream", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
          });
          trace?.finish({ kind: "text", content: text, finish_reason: "stop" });
          writer.finish("stop");
          return;
        }
        if (tools.length === 0) {
          const content = parsed.kind === "tool" ? JSON.stringify(parsed) : rawText;
          writer.writeContentDelta(content);
          trace?.finish({ kind: "text", content, finish_reason: "stop" });
          writer.finish("stop");
          return;
        }
        if (plainForwarded > 0 && !(nativeToolCalls && nativeToolCalls.length > 0)) {
          const mixed = "Model output mixed plain text with a tool call";
          trace?.finish({ kind: "error", error: mixed });
          writer.writeError(HTTP.apiError(mixed).body);
          return;
        }
        const tc = toOpenAIToolCalls(parsed.name, parsed.arguments);
        writer.writeToolCalls([tc]);
        this.log.info("chat completion stream", {
          requestId: options.requestId,
          model: modelId,
          durationMs: Date.now() - started,
          kind: "tool",
        });
        trace?.finish({ kind: "tool_calls", tool_calls: [tc], finish_reason: "tool_calls" });
        writer.finish("tool_calls");
        return;
      }

      trace?.finish({ kind: "error", error: lastError });
      writer.writeError(HTTP.apiError(lastError).body);
    } catch (err) {
      trace?.finish({
        kind: "error",
        error: options.signal.aborted
          ? "Request aborted"
          : err instanceof Error
            ? err.message
            : String(err),
      });
      if (writer) {
        if (options.signal.aborted) {
          writer.writeError(HTTP.timeout("Request aborted").body);
          return;
        }
        if (err instanceof ServerError) {
          writer.writeError({
            error: {
              message: err.message,
              type: err.type,
              param: null,
              code: null,
            },
          });
          return;
        }
        writer.writeError(HTTP.apiError(err instanceof Error ? err.message : "SDK error").body);
        return;
      }
      throw err;
    } finally {
      trace?.write();
      this.inflight--;
    }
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
          continue;
        }
        if (typeof url === "string" && url.length > 0) {
          throw new ServerError(
            400,
            "invalid_request_error",
            "Only data: image URLs are supported",
          );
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
