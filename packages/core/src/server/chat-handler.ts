import crypto from "node:crypto";
import type { ServerResponse } from "node:http";
import { scanToolEnvelope } from "../adapter/json-text-stream.js";
import type {
  CompletionResult,
  SdkAdapter,
  SdkSession,
  TokenUsageSummary,
} from "../adapter/types.js";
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
  applyStopSequences,
  type NormalizedResponseFormat,
  normalizeResponseFormat,
  normalizeStopSequences,
  responseFormatInstructions,
  StopSequenceStreamFilter,
  validateResponseFormatOutput,
} from "../openai/response-format.js";
import {
  buildToolInstructions,
  type NormalizedToolChoice,
  type ParsedToolCallItem,
  parseModelOutput,
  type ToolDefinition,
  toOpenAIToolCalls,
} from "../openai/tool-emulator.js";
import { type OpenAIChatUsage, toOpenAIChatUsage } from "../openai/usage.js";
import type { ResolvedProfile } from "../types/profile.js";
import { ConcurrencyLimiter } from "./concurrency.js";
import {
  buildPinnedTurnPrompt,
  collectToolResultIds,
  createInitialPinnedState,
  createTurnTimeoutSignal,
  extractSystemPrompt,
  modelParamsSignature,
  type PinnedSessionEntry,
  type PinnedSessionStore,
  recordPinnedTurnSuccess,
} from "./pinned-session-store.js";
import { SseStreamWriter, SYSTEM_FINGERPRINT } from "./sse.js";

export interface ChatCompletionRequest {
  model?: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  stop?: string | string[] | null;
  max_tokens?: number | null;
  max_completion_tokens?: number | null;
  response_format?: unknown;
  stream?: boolean;
  stream_options?: { include_usage?: boolean } | null;
  n?: number | null;
  logprobs?: boolean | null;
  top_logprobs?: number | null;
  modalities?: unknown;
  audio?: unknown;
  prediction?: unknown;
  // Accepted and ignored (documented in README) because @cursor/sdk 1.7.0 does not expose sampling controls:
  temperature?: number | null;
  top_p?: number | null;
  seed?: number | null;
  presence_penalty?: number | null;
  frequency_penalty?: number | null;
  logit_bias?: Record<string, number> | null;
  user?: string;
  metadata?: Record<string, string> | null;
  store?: boolean | null;
  service_tier?: string | null;
  prompt_cache_key?: string | null;
  reasoning_effort?: string | null;
  verbosity?: string | null;
  safety_identifier?: string | null;
}

export interface ChatCompletionJSON {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  system_fingerprint: string;
  choices: Array<{
    index: number;
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: ReturnType<typeof toOpenAIToolCalls>[];
    };
    finish_reason: string;
  }>;
  usage: OpenAIChatUsage;
}

interface NormalizedChatOptions {
  tools: ToolDefinition[];
  effectiveTools: ToolDefinition[];
  toolChoice: NormalizedToolChoice;
  parallelToolCalls: boolean;
  stops: string[];
  maxOutputTokens: number | undefined;
  responseFormat: NormalizedResponseFormat | null;
  includeUsage: boolean;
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
  parallelToolCalls: boolean,
): ParsedAttempt | undefined {
  const declared = new Set(
    tools.map((t) => t.function?.name).filter((n): n is string => typeof n === "string"),
  );
  const matching = calls.filter((c) => declared.has(c.name));
  if (matching.length === 0) {
    return undefined;
  }
  const selected = parallelToolCalls ? matching : [matching[0] as NativeToolCall];
  const validatedCalls: ParsedToolCallItem[] = [];
  for (const call of selected) {
    const schema = parametersSchemaFor(call.name, tools);
    const args = normalizeNativeArguments(call.arguments, schema);
    if (!args.ok) {
      return { error: args.error };
    }
    const validated = validateNativeArguments(call.name, args.value, tools);
    if ("kind" in validated && validated.kind === "tool") {
      validatedCalls.push({ name: call.name, arguments: validated.arguments });
    } else if ("error" in validated) {
      return { error: String(validated.error) };
    } else {
      return { error: "Native tool call could not be parsed" };
    }
  }
  if (validatedCalls.length === 1) {
    const only = validatedCalls[0] as ParsedToolCallItem;
    return { kind: "tool", name: only.name, arguments: only.arguments };
  }
  return { kind: "tool_calls", calls: validatedCalls };
}

function validateNativeArguments(
  name: string,
  args: Record<string, unknown>,
  tools: ToolDefinition[],
): ParsedAttempt {
  return parseModelOutput(JSON.stringify({ tool: name, arguments: args }), tools);
}

function parseAttemptOutput(
  result: CompletionResult,
  tools: ToolDefinition[],
  options: { allowTextToolFallback?: boolean; parallelToolCalls?: boolean } = {},
): ParsedAttempt {
  const parallel = options.parallelToolCalls !== false;
  const fromText = parseModelOutput(result.text, tools);
  if (tools.length > 0 && result.nativeToolCalls && result.nativeToolCalls.length > 0) {
    const native = parseNativeToolCalls(result.nativeToolCalls, tools, parallel);
    if (native && !("error" in native)) {
      return native;
    }
    if (
      options.allowTextToolFallback !== false &&
      native &&
      !("error" in fromText) &&
      (fromText.kind === "tool" || fromText.kind === "tool_calls")
    ) {
      return normalizeParallelParsed(fromText, parallel);
    }
    if (native) {
      return native;
    }
  }
  return normalizeParallelParsed(fromText, parallel);
}

function normalizeParallelParsed(parsed: ParsedAttempt, parallel: boolean): ParsedAttempt {
  if ("kind" in parsed && parsed.kind === "tool_calls" && !parallel) {
    const first = parsed.calls[0];
    if (first) {
      return { kind: "tool", name: first.name, arguments: first.arguments };
    }
  }
  return parsed;
}

function enforceToolChoice(parsed: ParsedAttempt, toolChoice: NormalizedToolChoice): ParsedAttempt {
  if ("error" in parsed) {
    return parsed;
  }
  if (toolChoice === "required" && parsed.kind === "text") {
    return { error: "tool_choice is required: you must call at least one declared tool" };
  }
  if (typeof toolChoice === "object") {
    if (parsed.kind === "text") {
      return { error: `tool_choice requires calling tool "${toolChoice.name}"` };
    }
    if (parsed.kind === "tool" && parsed.name !== toolChoice.name) {
      return {
        error: `tool_choice requires calling tool "${toolChoice.name}", got "${parsed.name}"`,
      };
    }
    if (parsed.kind === "tool_calls" && parsed.calls.some((c) => c.name !== toolChoice.name)) {
      return { error: `tool_choice requires calling only tool "${toolChoice.name}"` };
    }
  }
  return parsed;
}

function parsedToolCallItems(parsed: ParsedAttempt): ParsedToolCallItem[] | null {
  if ("error" in parsed) {
    return null;
  }
  if (parsed.kind === "tool") {
    return [{ name: parsed.name, arguments: parsed.arguments }];
  }
  if (parsed.kind === "tool_calls") {
    return parsed.calls;
  }
  return null;
}

function toolSummary(tools: ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((t) => ({
    type: t.type,
    name: t.function?.name,
    description: t.function?.description,
    parameters: t.function?.parameters,
  }));
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

export function validateChatRequest(body: ChatCompletionRequest): NormalizedChatOptions {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "messages must be a non-empty array",
      "messages",
    );
  }
  validateImagesInMessages(body.messages);

  if (body.n !== undefined && body.n !== null) {
    if (typeof body.n !== "number" || !Number.isInteger(body.n) || body.n < 1) {
      throw new ServerError(400, "invalid_request_error", "n must be a positive integer", "n");
    }
    if (body.n > 1) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "n > 1 is not supported by this server",
        "n",
        "unsupported_value",
      );
    }
  }

  if (body.logprobs !== undefined && body.logprobs !== null) {
    if (typeof body.logprobs !== "boolean") {
      throw new ServerError(400, "invalid_request_error", "logprobs must be a boolean", "logprobs");
    }
    if (body.logprobs === true) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "logprobs is not supported by this server",
        "logprobs",
        "unsupported_parameter",
      );
    }
  }

  if (body.top_logprobs !== undefined && body.top_logprobs !== null) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "top_logprobs is not supported by this server",
      "top_logprobs",
      "unsupported_parameter",
    );
  }

  if (body.audio !== undefined && body.audio !== null) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "audio output is not supported by this server",
      "audio",
      "unsupported_parameter",
    );
  }

  if (body.modalities !== undefined && body.modalities !== null) {
    if (!Array.isArray(body.modalities) || body.modalities.some((m) => m !== "text")) {
      throw new ServerError(
        400,
        "invalid_request_error",
        'Only ["text"] modality is supported by this server',
        "modalities",
        "unsupported_value",
      );
    }
  }

  if (body.prediction !== undefined && body.prediction !== null) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "prediction is not supported by this server",
      "prediction",
      "unsupported_parameter",
    );
  }

  let includeUsage = false;
  if (body.stream_options !== undefined && body.stream_options !== null) {
    if (body.stream !== true) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "stream_options can only be set when stream is true",
        "stream_options",
      );
    }
    if (typeof body.stream_options !== "object" || Array.isArray(body.stream_options)) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "stream_options must be an object",
        "stream_options",
      );
    }
    if (
      body.stream_options.include_usage !== undefined &&
      typeof body.stream_options.include_usage !== "boolean"
    ) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "stream_options.include_usage must be a boolean",
        "stream_options",
      );
    }
    includeUsage = body.stream_options.include_usage === true;
  }

  if (body.max_completion_tokens !== undefined && body.max_completion_tokens !== null) {
    if (!isPositiveInteger(body.max_completion_tokens)) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "max_completion_tokens must be a positive integer",
        "max_completion_tokens",
      );
    }
  }
  if (body.max_tokens !== undefined && body.max_tokens !== null) {
    if (!isPositiveInteger(body.max_tokens)) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "max_tokens must be a positive integer",
        "max_tokens",
      );
    }
  }
  const maxOutputTokens =
    body.max_completion_tokens ?? (body.max_tokens !== null ? body.max_tokens : undefined);

  const stops = normalizeStopSequences(body.stop);
  if (!Array.isArray(stops)) {
    throw new ServerError(400, "invalid_request_error", stops.error, "stop");
  }

  const tools = body.tools ?? [];
  if (!Array.isArray(tools)) {
    throw new ServerError(400, "invalid_request_error", "tools must be an array", "tools");
  }
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") {
      throw new ServerError(400, "invalid_request_error", "Each tool must be an object", "tools");
    }
    if (tool.type !== undefined && tool.type !== "function") {
      throw new ServerError(
        400,
        "invalid_request_error",
        `Unsupported tool type: ${String(tool.type)}`,
        "tools",
      );
    }
    if (!tool.function || typeof tool.function.name !== "string" || !tool.function.name.trim()) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "Each function tool must have a non-empty function.name",
        "tools",
      );
    }
  }

  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== "boolean") {
    throw new ServerError(
      400,
      "invalid_request_error",
      "parallel_tool_calls must be a boolean",
      "parallel_tool_calls",
    );
  }
  const parallelToolCalls = body.parallel_tool_calls !== false;

  const toolChoice = normalizeToolChoice(body.tool_choice, tools);
  const effectiveTools = toolChoice === "none" ? [] : tools;

  const responseFormat = normalizeResponseFormat(body.response_format);
  if (responseFormat && "error" in responseFormat) {
    throw new ServerError(400, "invalid_request_error", responseFormat.error, "response_format");
  }

  return {
    tools,
    effectiveTools,
    toolChoice,
    parallelToolCalls,
    stops,
    maxOutputTokens,
    responseFormat,
    includeUsage,
  };
}

function normalizeToolChoice(raw: unknown, tools: ToolDefinition[]): NormalizedToolChoice {
  if (raw === undefined || raw === null) {
    return "auto";
  }
  if (raw === "none" || raw === "auto") {
    return raw;
  }
  if (raw === "required") {
    if (tools.length === 0) {
      throw new ServerError(
        400,
        "invalid_request_error",
        'tool_choice "required" requires at least one tool in tools',
        "tool_choice",
      );
    }
    return "required";
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.type === "function" && obj.function && typeof obj.function === "object") {
      const name = (obj.function as { name?: unknown }).name;
      if (typeof name === "string" && name.trim().length > 0) {
        const exists = tools.some((t) => t.function?.name === name);
        if (!exists) {
          throw new ServerError(
            400,
            "invalid_request_error",
            `tool_choice function "${name}" is not declared in tools`,
            "tool_choice",
          );
        }
        return { type: "function", name };
      }
    }
  }
  throw new ServerError(
    400,
    "invalid_request_error",
    'Invalid tool_choice: expected "none", "auto", "required", or {"type":"function","function":{"name":"..."}}',
    "tool_choice",
  );
}

export interface ChatHandleOptions {
  requestId: string;
  signal: AbortSignal;
  tokenId?: string;
  pinSession?: boolean;
}

interface PreparedPinnedTurn {
  entry: PinnedSessionEntry;
  isReused: boolean;
  prompt: string;
  images: ReturnType<typeof messagesToPrompt>["images"];
  newToolCallIds: string[];
  systemPrompt: string | null;
  toolsSignature: string | null;
  responseFormatSignature: string | null;
}

export class ChatHandler {
  private readonly limiter: ConcurrencyLimiter;

  /**
   * The allowlist is checked against the name the client asked for (or the default
   * model when the request has none), before modelMap rewrites it.
   */
  private assertModelAllowed(body: ChatCompletionRequest): void {
    const requested = body.model ?? this.profile.model;
    if (!isModelAllowed(requested, this.profile.allowedModels)) {
      throw new ServerError(
        400,
        "invalid_request_error",
        modelNotAllowedMessage(requested),
        "model",
        "model_not_found",
      );
    }
  }

  constructor(
    private readonly profile: ResolvedProfile,
    private readonly adapter: SdkAdapter,
    private readonly apiKey: string,
    private readonly log: JsonLogger,
    private readonly contentLog: ContentLogger | null = null,
    limiter?: ConcurrencyLimiter,
    private readonly pinnedStore: PinnedSessionStore | null = null,
  ) {
    this.limiter = limiter ?? new ConcurrencyLimiter(profile.maxConcurrent);
  }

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
        resolvedModel: modelId,
        messages: body.messages,
        tools: toolSummary(tools),
      },
      started,
    );
  }

  private buildInitialPrompt(body: ChatCompletionRequest, norm: NormalizedChatOptions) {
    const toolsJson = norm.effectiveTools.length > 0 ? JSON.stringify(norm.effectiveTools) : null;
    const toolInstructions =
      norm.effectiveTools.length > 0
        ? buildToolInstructions({
            parallelToolCalls: norm.parallelToolCalls,
            toolChoice: norm.toolChoice,
          })
        : undefined;
    const rfInstructions =
      norm.responseFormat && norm.effectiveTools.length === 0
        ? responseFormatInstructions(norm.responseFormat)
        : norm.responseFormat
          ? `If you answer in plain text, the "text" field must contain a JSON string satisfying: ${responseFormatInstructions(norm.responseFormat)}`
          : undefined;
    return messagesToPrompt(body.messages, toolsJson, {
      toolInstructions,
      responseFormatInstructions: rfInstructions,
    });
  }

  private async preparePinnedTurn(
    body: ChatCompletionRequest,
    norm: NormalizedChatOptions,
    tokenId: string,
    modelId: string,
    modelParams: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<PreparedPinnedTurn> {
    const store = this.pinnedStore;
    if (!store || !this.adapter.createSession) {
      throw new Error("Pinned session store or adapter session support unavailable");
    }
    const paramsKey = modelParamsSignature(modelParams);
    const existing = await store.getActive(tokenId);
    if (existing && existing.modelId === modelId && existing.modelParamsKey === paramsKey) {
      existing.inUse = true;
      store.touch(existing);
      const turn = buildPinnedTurnPrompt({
        messages: body.messages,
        state: existing.state,
        effectiveTools: norm.effectiveTools,
        parallelToolCalls: norm.parallelToolCalls,
        toolChoice: norm.toolChoice,
        responseFormat: norm.responseFormat,
      });
      return {
        entry: existing,
        isReused: true,
        prompt: turn.text,
        images: turn.images,
        newToolCallIds: turn.newToolCallIds,
        systemPrompt: turn.systemPrompt,
        toolsSignature: turn.toolsSignature,
        responseFormatSignature: turn.responseFormatSignature,
      };
    }

    if (existing) {
      await store.invalidate(tokenId);
    }

    return this.createFreshPinnedTurn(body, norm, tokenId, modelId, modelParams, signal);
  }

  private async createFreshPinnedTurn(
    body: ChatCompletionRequest,
    norm: NormalizedChatOptions,
    tokenId: string,
    modelId: string,
    modelParams: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<PreparedPinnedTurn> {
    const store = this.pinnedStore;
    if (!store || !this.adapter.createSession) {
      throw new Error("Pinned session store or adapter session support unavailable");
    }
    const epoch = store.currentEpoch(tokenId);
    const session: SdkSession = await this.adapter.createSession({
      modelId,
      modelParams,
      cwd: this.profile.stateDir,
      apiKey: this.apiKey,
      signal,
    });
    const built = this.buildInitialPrompt(body, norm);
    const entry: PinnedSessionEntry = {
      tokenId,
      session,
      modelId,
      modelParamsKey: modelParamsSignature(modelParams),
      lastActiveAt: Date.now(),
      inUse: true,
      epoch,
      state: createInitialPinnedState(),
    };
    store.touch(entry);
    await store.set(tokenId, entry);
    return {
      entry,
      isReused: false,
      prompt: built.text,
      images: built.images,
      newToolCallIds: collectToolResultIds(body.messages),
      systemPrompt: extractSystemPrompt(body.messages),
      toolsSignature: norm.effectiveTools.length > 0 ? JSON.stringify(norm.effectiveTools) : null,
      responseFormatSignature: norm.responseFormat ? JSON.stringify(norm.responseFormat) : null,
    };
  }

  async handle(
    body: ChatCompletionRequest,
    options: ChatHandleOptions,
  ): Promise<ChatCompletionJSON> {
    this.assertModelAllowed(body);
    const norm = validateChatRequest(body);

    const { id: modelId, params: modelParams } = resolveModelId(
      body.model,
      this.profile.model,
      this.profile.modelMap,
    );

    if (options.pinSession && this.pinnedStore && this.adapter.createSession) {
      const tokenId = options.tokenId ?? "default";
      return this.pinnedStore.runSerialized(tokenId, options.signal, async () => {
        const turnTimeout = createTurnTimeoutSignal(options.signal, this.profile.requestTimeoutMs);
        try {
          return await this.handlePinned(body, norm, modelId, modelParams, tokenId, {
            ...options,
            signal: turnTimeout.signal,
          });
        } catch (err) {
          if (turnTimeout.isTimedOut()) {
            throw new ServerError(504, "api_error", "Request timed out");
          }
          throw err;
        } finally {
          turnTimeout.cleanup();
        }
      });
    }

    const built = this.buildInitialPrompt(body, norm);

    if (!this.limiter.tryAcquire()) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }
    const started = Date.now();
    const trace = this.startTrace(body, options.requestId, false, modelId, started);
    try {
      let lastError = "Failed to get valid output";
      let prompt = built.text;
      let lastUsage: TokenUsageSummary | undefined;
      const maxAttempts = this.profile.maxRepairRetries + 1;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        trace?.beginAttempt(attempt, prompt, built.images);
        const result = await this.adapter.complete({
          prompt,
          tools: norm.effectiveTools,
          images: built.images,
          modelId,
          modelParams,
          maxOutputTokens: norm.maxOutputTokens,
          cwd: this.profile.stateDir,
          apiKey: this.apiKey,
          signal: options.signal,
        });
        lastUsage = result.usage ?? lastUsage;
        const raw = result.text;
        trace?.rawOutput(raw);

        if (norm.effectiveTools.length === 0) {
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(raw, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              trace?.attemptError(lastError);
              prompt = `${built.text}\n\nPrevious response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              continue;
            }
            const stopped = applyStopSequences(checked.text, norm.stops);
            const finishReason = stopped.stopped ? "stop" : (result.finishReason ?? "stop");
            trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
            return buildCompletion(modelId, stopped.text, null, finishReason, lastUsage);
          }
          const parsedPlain = parseModelOutput(raw, []);
          const baseText =
            "kind" in parsedPlain && parsedPlain.kind === "text" ? parsedPlain.text : raw;
          const stopped = applyStopSequences(baseText, norm.stops);
          const finishReason = stopped.stopped ? "stop" : (result.finishReason ?? "stop");
          this.log.info("chat completion", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
          });
          trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
          return buildCompletion(modelId, stopped.text, null, finishReason, lastUsage);
        }

        const parsed = enforceToolChoice(
          parseAttemptOutput(result, norm.effectiveTools, {
            parallelToolCalls: norm.parallelToolCalls,
          }),
          norm.toolChoice,
        );
        trace?.parsed(parsed);
        if ("error" in parsed) {
          lastError = parsed.error;
          trace?.attemptError(lastError);
          prompt = `${built.text}\n\nPrevious response failed validation: ${lastError}. Respond with a single valid JSON object matching the required format.`;
          continue;
        }
        if (parsed.kind === "text") {
          let textOut = parsed.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              trace?.attemptError(lastError);
              prompt = `${built.text}\n\nPrevious response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              continue;
            }
            textOut = checked.text;
          }
          const stopped = applyStopSequences(textOut, norm.stops);
          const finishReason = stopped.stopped ? "stop" : (result.finishReason ?? "stop");
          this.log.info("chat completion", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
          });
          trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
          return buildCompletion(modelId, stopped.text, null, finishReason, lastUsage);
        }
        const items = parsedToolCallItems(parsed) ?? [];
        const openAICalls = items.map((c) => toOpenAIToolCalls(c.name, c.arguments));
        this.log.info("chat completion", {
          requestId: options.requestId,
          model: modelId,
          durationMs: Date.now() - started,
          kind: "tool",
        });
        trace?.finish({ kind: "tool_calls", tool_calls: openAICalls, finish_reason: "tool_calls" });
        return buildCompletion(modelId, null, openAICalls, "tool_calls", lastUsage);
      }

      trace?.finish({ kind: "error", error: lastError });
      throw new ServerError(502, "api_error", lastError);
    } catch (err) {
      if (trace && trace.result === undefined) {
        trace.finish({
          kind: "error",
          error: options.signal.aborted
            ? "Request aborted"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      }
      throw err;
    } finally {
      trace?.write();
      this.limiter.release();
    }
  }

  private async handlePinned(
    body: ChatCompletionRequest,
    norm: NormalizedChatOptions,
    modelId: string,
    modelParams: Record<string, unknown> | undefined,
    tokenId: string,
    options: ChatHandleOptions,
  ): Promise<ChatCompletionJSON> {
    if (!this.limiter.tryAcquire()) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }
    const store = this.pinnedStore!;
    const started = Date.now();
    const trace = this.startTrace(body, options.requestId, false, modelId, started);
    let turn: PreparedPinnedTurn | undefined;
    let turnSucceeded = false;

    try {
      turn = await this.preparePinnedTurn(
        body,
        norm,
        tokenId,
        modelId,
        modelParams,
        options.signal,
      );
      let lastError = "Failed to get valid output";
      let prompt = turn.prompt;
      let attemptImages = turn.images;
      let lastUsage: TokenUsageSummary | undefined;
      let didFallback = false;
      const maxAttempts = this.profile.maxRepairRetries + 1;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        trace?.beginAttempt(attempt, prompt, attemptImages);
        let result: CompletionResult;
        try {
          result = await turn.entry.session.complete({
            prompt,
            tools: norm.effectiveTools,
            images: attemptImages,
            modelId,
            modelParams,
            maxOutputTokens: norm.maxOutputTokens,
            cwd: this.profile.stateDir,
            apiKey: this.apiKey,
            signal: options.signal,
          });
        } catch (err) {
          if (turn.isReused && !didFallback && !options.signal.aborted) {
            didFallback = true;
            this.log.warn("pinned session failed; falling back to fresh session", {
              requestId: options.requestId,
              tokenId,
              error: err instanceof Error ? err.message : String(err),
            });
            turn.entry.inUse = false;
            await store.invalidate(tokenId);
            turn = await this.createFreshPinnedTurn(
              body,
              norm,
              tokenId,
              modelId,
              modelParams,
              options.signal,
            );
            prompt = turn.prompt;
            attemptImages = turn.images;
            attempt = -1;
            continue;
          }
          throw err;
        }

        lastUsage = result.usage ?? lastUsage;
        const raw = result.text;
        trace?.rawOutput(raw);

        if (norm.effectiveTools.length === 0) {
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(raw, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              trace?.attemptError(lastError);
              prompt = `Previous response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              attemptImages = [];
              continue;
            }
            const stopped = applyStopSequences(checked.text, norm.stops);
            const finishReason = stopped.stopped ? "stop" : (result.finishReason ?? "stop");
            recordPinnedTurnSuccess(turn.entry.state, {
              assistantText: stopped.text,
              issuedToolCallIds: [],
              deliveredToolCallIds: turn.newToolCallIds,
              systemPrompt: turn.systemPrompt,
              toolsSignature: turn.toolsSignature,
              responseFormatSignature: turn.responseFormatSignature,
              hadTools: false,
            });
            store.touch(turn.entry);
            turnSucceeded = true;
            trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
            return buildCompletion(modelId, stopped.text, null, finishReason, lastUsage);
          }
          const parsedPlain = parseModelOutput(raw, []);
          const baseText =
            "kind" in parsedPlain && parsedPlain.kind === "text" ? parsedPlain.text : raw;
          const stopped = applyStopSequences(baseText, norm.stops);
          const finishReason = stopped.stopped ? "stop" : (result.finishReason ?? "stop");
          recordPinnedTurnSuccess(turn.entry.state, {
            assistantText: stopped.text,
            issuedToolCallIds: [],
            deliveredToolCallIds: turn.newToolCallIds,
            systemPrompt: turn.systemPrompt,
            toolsSignature: turn.toolsSignature,
            responseFormatSignature: turn.responseFormatSignature,
            hadTools: false,
          });
          store.touch(turn.entry);
          turnSucceeded = true;
          this.log.info("chat completion", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
            pinned: true,
          });
          trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
          return buildCompletion(modelId, stopped.text, null, finishReason, lastUsage);
        }

        const parsed = enforceToolChoice(
          parseAttemptOutput(result, norm.effectiveTools, {
            parallelToolCalls: norm.parallelToolCalls,
          }),
          norm.toolChoice,
        );
        trace?.parsed(parsed);
        if ("error" in parsed) {
          lastError = parsed.error;
          trace?.attemptError(lastError);
          prompt = `Previous response failed validation: ${lastError}. Respond with a single valid JSON object matching the required format.`;
          attemptImages = [];
          continue;
        }
        if (parsed.kind === "text") {
          let textOut = parsed.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              trace?.attemptError(lastError);
              prompt = `Previous response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              attemptImages = [];
              continue;
            }
            textOut = checked.text;
          }
          const stopped = applyStopSequences(textOut, norm.stops);
          const finishReason = stopped.stopped ? "stop" : (result.finishReason ?? "stop");
          recordPinnedTurnSuccess(turn.entry.state, {
            assistantText: stopped.text,
            issuedToolCallIds: [],
            deliveredToolCallIds: turn.newToolCallIds,
            systemPrompt: turn.systemPrompt,
            toolsSignature: turn.toolsSignature,
            responseFormatSignature: turn.responseFormatSignature,
            hadTools: true,
          });
          store.touch(turn.entry);
          turnSucceeded = true;
          this.log.info("chat completion", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
            pinned: true,
          });
          trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
          return buildCompletion(modelId, stopped.text, null, finishReason, lastUsage);
        }
        const items = parsedToolCallItems(parsed) ?? [];
        const openAICalls = items.map((c) => toOpenAIToolCalls(c.name, c.arguments));
        recordPinnedTurnSuccess(turn.entry.state, {
          assistantText: null,
          issuedToolCallIds: openAICalls.map((c) => c.id),
          deliveredToolCallIds: turn.newToolCallIds,
          systemPrompt: turn.systemPrompt,
          toolsSignature: turn.toolsSignature,
          responseFormatSignature: turn.responseFormatSignature,
          hadTools: true,
        });
        store.touch(turn.entry);
        turnSucceeded = true;
        this.log.info("chat completion", {
          requestId: options.requestId,
          model: modelId,
          durationMs: Date.now() - started,
          kind: "tool",
          pinned: true,
        });
        trace?.finish({ kind: "tool_calls", tool_calls: openAICalls, finish_reason: "tool_calls" });
        return buildCompletion(modelId, null, openAICalls, "tool_calls", lastUsage);
      }

      trace?.finish({ kind: "error", error: lastError });
      throw new ServerError(502, "api_error", lastError);
    } catch (err) {
      if (trace && trace.result === undefined) {
        trace.finish({
          kind: "error",
          error: options.signal.aborted
            ? "Request aborted"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      }
      throw err;
    } finally {
      if (turn) {
        turn.entry.inUse = false;
        if (!turnSucceeded || store.isResetRequested(tokenId, turn.entry)) {
          await store.invalidate(tokenId);
        }
      }
      trace?.write();
      this.limiter.release();
    }
  }

  /**
   * Streams OpenAI SSE chunks incrementally as the SDK emits text deltas.
   * For tool-enabled requests, buffers only while the output starts with '{'
   * until the envelope identifies {"text":"..."} vs {"tool":...}.
   */
  async handleStream(
    body: ChatCompletionRequest,
    options: ChatHandleOptions,
    res: ServerResponse,
  ): Promise<void> {
    this.assertModelAllowed(body);
    const norm = validateChatRequest(body);

    const { id: modelId, params: modelParams } = resolveModelId(
      body.model,
      this.profile.model,
      this.profile.modelMap,
    );

    if (options.pinSession && this.pinnedStore && this.adapter.createSession) {
      const tokenId = options.tokenId ?? "default";
      await this.pinnedStore.runSerialized(tokenId, options.signal, async () => {
        const turnTimeout = createTurnTimeoutSignal(options.signal, this.profile.requestTimeoutMs);
        try {
          await this.handleStreamPinned(
            body,
            norm,
            modelId,
            modelParams,
            tokenId,
            { ...options, signal: turnTimeout.signal },
            res,
          );
        } finally {
          turnTimeout.cleanup();
        }
      });
      return;
    }

    const built = this.buildInitialPrompt(body, norm);

    if (!this.limiter.tryAcquire()) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }
    const started = Date.now();
    const trace = this.startTrace(body, options.requestId, true, modelId, started);
    let writer: SseStreamWriter | undefined;
    try {
      writer = SseStreamWriter.begin(res, modelId, { includeUsage: norm.includeUsage });
      writer.writeRoleAssistant();

      let lastError = "Failed to get valid output";
      let prompt = built.text;
      let lastUsage: TokenUsageSummary | undefined;
      const maxAttempts = this.profile.maxRepairRetries + 1;
      const mustBufferForValidation =
        norm.responseFormat !== null ||
        norm.toolChoice === "required" ||
        typeof norm.toolChoice === "object";

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        trace?.beginAttempt(attempt, prompt, built.images);
        let rawText = "";
        let envelopeStreamed = "";
        let plainForwarded = 0;
        let plainPushed = false;
        let nativeToolCalls: CompletionResult["nativeToolCalls"];
        let sdkFinishReason: CompletionResult["finishReason"];
        const stopFilter = new StopSequenceStreamFilter(norm.stops);

        const iter = this.adapter.streamCompletion({
          prompt,
          tools: norm.effectiveTools,
          images: built.images,
          modelId,
          modelParams,
          maxOutputTokens: norm.maxOutputTokens,
          cwd: this.profile.stateDir,
          apiKey: this.apiKey,
          signal: options.signal,
        });

        let step = await iter.next();
        while (!step.done) {
          options.signal.throwIfAborted();
          const delta = step.value.delta;
          rawText += delta;
          if (!mustBufferForValidation && !stopFilter.isStopped) {
            if (norm.effectiveTools.length === 0) {
              plainPushed = true;
              const filtered = stopFilter.push(delta);
              if (filtered.emit) {
                writer.writeContentDelta(filtered.emit);
                plainForwarded += filtered.emit.length;
              }
            } else {
              const scan = scanToolEnvelope(rawText);
              if (scan.kind === "text") {
                const newPart = scan.text.slice(envelopeStreamed.length);
                if (newPart) {
                  envelopeStreamed = scan.text;
                  const filtered = stopFilter.push(newPart);
                  if (filtered.emit) {
                    writer.writeContentDelta(filtered.emit);
                  }
                }
              } else if (scan.kind === "plain") {
                const newPart = rawText.slice(plainForwarded);
                if (newPart) {
                  plainForwarded = rawText.length;
                  const filtered = stopFilter.push(newPart);
                  if (filtered.emit) {
                    writer.writeContentDelta(filtered.emit);
                  }
                }
              }
            }
          }
          step = await iter.next();
        }

        if (step.value) {
          if (step.value.text) {
            rawText = step.value.text;
          }
          nativeToolCalls = step.value.nativeToolCalls;
          lastUsage = step.value.usage ?? lastUsage;
          sdkFinishReason = step.value.finishReason;
        }
        trace?.rawOutput(rawText);

        // Plain no-tools path
        if (norm.effectiveTools.length === 0) {
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(rawText, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              trace?.attemptError(lastError);
              prompt = `${built.text}\n\nPrevious response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              continue;
            }
            const stopped = applyStopSequences(checked.text, norm.stops);
            writer.writeContentDelta(stopped.text);
            const finishReason = stopped.stopped ? "stop" : (sdkFinishReason ?? "stop");
            trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
            writer.finish(finishReason, toOpenAIChatUsage(lastUsage));
            return;
          }
          // Flush any trailing chars held by stopFilter, or emit full text if nothing was pushed during stream
          const remaining = stopFilter.isStopped
            ? ""
            : plainPushed
              ? stopFilter.flush()
              : rawText.length > 0
                ? applyStopSequences(rawText, norm.stops).text
                : "";
          if (remaining) {
            writer.writeContentDelta(remaining);
          }
          const finalContent = applyStopSequences(rawText, norm.stops);
          const finishReason =
            stopFilter.isStopped || finalContent.stopped ? "stop" : (sdkFinishReason ?? "stop");
          this.log.info("chat completion stream", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
          });
          trace?.finish({ kind: "text", content: finalContent.text, finish_reason: finishReason });
          writer.finish(finishReason, toOpenAIChatUsage(lastUsage));
          return;
        }

        // Tools-enabled path
        const parsed = enforceToolChoice(
          parseAttemptOutput({ text: rawText, nativeToolCalls }, norm.effectiveTools, {
            allowTextToolFallback: plainForwarded === 0 && envelopeStreamed.length === 0,
            parallelToolCalls: norm.parallelToolCalls,
          }),
          norm.toolChoice,
        );
        trace?.parsed(parsed);

        if ("error" in parsed) {
          if (plainForwarded > 0 || envelopeStreamed.length > 0) {
            const tail = stopFilter.flush();
            if (tail) {
              writer.writeContentDelta(tail);
            }
            trace?.finish({ kind: "error", error: parsed.error });
            writer.writeError(HTTP.apiError(parsed.error).body);
            return;
          }
          lastError = parsed.error;
          trace?.attemptError(lastError);
          prompt = `${built.text}\n\nPrevious response failed validation: ${lastError}. Respond with a single valid JSON object matching the required format.`;
          continue;
        }

        if (parsed.kind === "text") {
          let textOut = parsed.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              trace?.attemptError(lastError);
              prompt = `${built.text}\n\nPrevious response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              continue;
            }
            textOut = checked.text;
          }
          if (mustBufferForValidation) {
            const stopped = applyStopSequences(textOut, norm.stops);
            writer.writeContentDelta(stopped.text);
            const finishReason = stopped.stopped ? "stop" : (sdkFinishReason ?? "stop");
            trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
            writer.finish(finishReason, toOpenAIChatUsage(lastUsage));
            return;
          }
          if (!stopFilter.isStopped) {
            if (plainForwarded === 0) {
              const rest = textOut.slice(envelopeStreamed.length);
              if (rest) {
                const filtered = stopFilter.push(rest);
                if (filtered.emit) {
                  writer.writeContentDelta(filtered.emit);
                }
              }
            }
            const tail = stopFilter.flush();
            if (tail) {
              writer.writeContentDelta(tail);
            }
          }
          const finalContent = applyStopSequences(textOut, norm.stops);
          const finishReason =
            stopFilter.isStopped || finalContent.stopped ? "stop" : (sdkFinishReason ?? "stop");
          this.log.info("chat completion stream", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
          });
          trace?.finish({ kind: "text", content: finalContent.text, finish_reason: finishReason });
          writer.finish(finishReason, toOpenAIChatUsage(lastUsage));
          return;
        }

        const textAlreadyStreamed = plainForwarded > 0 || envelopeStreamed.length > 0;
        if (textAlreadyStreamed && !(nativeToolCalls && nativeToolCalls.length > 0)) {
          const mixed = "Model output mixed plain text with a tool call";
          trace?.finish({ kind: "error", error: mixed });
          writer.writeError(HTTP.apiError(mixed).body);
          return;
        }
        const items = parsedToolCallItems(parsed) ?? [];
        const openAICalls = items.map((c) => toOpenAIToolCalls(c.name, c.arguments));
        writer.writeToolCalls(openAICalls);
        this.log.info("chat completion stream", {
          requestId: options.requestId,
          model: modelId,
          durationMs: Date.now() - started,
          kind: "tool",
        });
        trace?.finish({ kind: "tool_calls", tool_calls: openAICalls, finish_reason: "tool_calls" });
        writer.finish("tool_calls", toOpenAIChatUsage(lastUsage));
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
          if (!res.destroyed && !res.writableEnded) {
            writer.writeError(HTTP.timeout("Request timed out").body);
          } else {
            res.end();
          }
        } else {
          writer.writeError(HTTP.apiError(err instanceof Error ? err.message : "SDK error").body);
        }
        return;
      }
      throw err;
    } finally {
      trace?.write();
      this.limiter.release();
    }
  }

  private async handleStreamPinned(
    body: ChatCompletionRequest,
    norm: NormalizedChatOptions,
    modelId: string,
    modelParams: Record<string, unknown> | undefined,
    tokenId: string,
    options: ChatHandleOptions,
    res: ServerResponse,
  ): Promise<void> {
    if (!this.limiter.tryAcquire()) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }
    const store = this.pinnedStore!;
    const started = Date.now();
    const trace = this.startTrace(body, options.requestId, true, modelId, started);
    let writer: SseStreamWriter | undefined;
    let turn: PreparedPinnedTurn | undefined;
    let turnSucceeded = false;

    try {
      turn = await this.preparePinnedTurn(
        body,
        norm,
        tokenId,
        modelId,
        modelParams,
        options.signal,
      );
      writer = SseStreamWriter.begin(res, modelId, { includeUsage: norm.includeUsage });
      writer.writeRoleAssistant();

      let lastError = "Failed to get valid output";
      let prompt = turn.prompt;
      let attemptImages = turn.images;
      let lastUsage: TokenUsageSummary | undefined;
      let didFallback = false;
      let outputEmitted = false;
      const maxAttempts = this.profile.maxRepairRetries + 1;
      const mustBufferForValidation =
        norm.responseFormat !== null ||
        norm.toolChoice === "required" ||
        typeof norm.toolChoice === "object";

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        trace?.beginAttempt(attempt, prompt, attemptImages);
        let rawText = "";
        let envelopeStreamed = "";
        let plainForwarded = 0;
        let plainPushed = false;
        let nativeToolCalls: CompletionResult["nativeToolCalls"];
        let sdkFinishReason: CompletionResult["finishReason"];
        const stopFilter = new StopSequenceStreamFilter(norm.stops);

        try {
          const iter = turn.entry.session.streamCompletion({
            prompt,
            tools: norm.effectiveTools,
            images: attemptImages,
            modelId,
            modelParams,
            maxOutputTokens: norm.maxOutputTokens,
            cwd: this.profile.stateDir,
            apiKey: this.apiKey,
            signal: options.signal,
          });

          let step = await iter.next();
          while (!step.done) {
            options.signal.throwIfAborted();
            const delta = step.value.delta;
            rawText += delta;
            if (!mustBufferForValidation && !stopFilter.isStopped) {
              if (norm.effectiveTools.length === 0) {
                plainPushed = true;
                const filtered = stopFilter.push(delta);
                if (filtered.emit) {
                  writer.writeContentDelta(filtered.emit);
                  outputEmitted = true;
                  plainForwarded += filtered.emit.length;
                }
              } else {
                const scan = scanToolEnvelope(rawText);
                if (scan.kind === "text") {
                  const newPart = scan.text.slice(envelopeStreamed.length);
                  if (newPart) {
                    envelopeStreamed = scan.text;
                    const filtered = stopFilter.push(newPart);
                    if (filtered.emit) {
                      writer.writeContentDelta(filtered.emit);
                      outputEmitted = true;
                    }
                  }
                } else if (scan.kind === "plain") {
                  const newPart = rawText.slice(plainForwarded);
                  if (newPart) {
                    plainForwarded = rawText.length;
                    const filtered = stopFilter.push(newPart);
                    if (filtered.emit) {
                      writer.writeContentDelta(filtered.emit);
                      outputEmitted = true;
                    }
                  }
                }
              }
            }
            step = await iter.next();
          }

          if (step.value) {
            if (step.value.text) {
              rawText = step.value.text;
            }
            nativeToolCalls = step.value.nativeToolCalls;
            lastUsage = step.value.usage ?? lastUsage;
            sdkFinishReason = step.value.finishReason;
          }
        } catch (err) {
          if (turn.isReused && !didFallback && !outputEmitted && !options.signal.aborted) {
            didFallback = true;
            this.log.warn("pinned session stream failed; falling back to fresh session", {
              requestId: options.requestId,
              tokenId,
              error: err instanceof Error ? err.message : String(err),
            });
            turn.entry.inUse = false;
            await store.invalidate(tokenId);
            turn = await this.createFreshPinnedTurn(
              body,
              norm,
              tokenId,
              modelId,
              modelParams,
              options.signal,
            );
            prompt = turn.prompt;
            attemptImages = turn.images;
            attempt = -1;
            continue;
          }
          throw err;
        }

        trace?.rawOutput(rawText);

        // Plain no-tools path
        if (norm.effectiveTools.length === 0) {
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(rawText, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              trace?.attemptError(lastError);
              prompt = `Previous response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              attemptImages = [];
              continue;
            }
            const stopped = applyStopSequences(checked.text, norm.stops);
            writer.writeContentDelta(stopped.text);
            outputEmitted = true;
            const finishReason = stopped.stopped ? "stop" : (sdkFinishReason ?? "stop");
            recordPinnedTurnSuccess(turn.entry.state, {
              assistantText: stopped.text,
              issuedToolCallIds: [],
              deliveredToolCallIds: turn.newToolCallIds,
              systemPrompt: turn.systemPrompt,
              toolsSignature: turn.toolsSignature,
              responseFormatSignature: turn.responseFormatSignature,
              hadTools: false,
            });
            store.touch(turn.entry);
            turnSucceeded = true;
            trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
            writer.finish(finishReason, toOpenAIChatUsage(lastUsage));
            return;
          }
          const remaining = stopFilter.isStopped
            ? ""
            : plainPushed
              ? stopFilter.flush()
              : rawText.length > 0
                ? applyStopSequences(rawText, norm.stops).text
                : "";
          if (remaining) {
            writer.writeContentDelta(remaining);
            outputEmitted = true;
          }
          const finalContent = applyStopSequences(rawText, norm.stops);
          const finishReason =
            stopFilter.isStopped || finalContent.stopped ? "stop" : (sdkFinishReason ?? "stop");
          recordPinnedTurnSuccess(turn.entry.state, {
            assistantText: finalContent.text,
            issuedToolCallIds: [],
            deliveredToolCallIds: turn.newToolCallIds,
            systemPrompt: turn.systemPrompt,
            toolsSignature: turn.toolsSignature,
            responseFormatSignature: turn.responseFormatSignature,
            hadTools: false,
          });
          store.touch(turn.entry);
          turnSucceeded = true;
          this.log.info("chat completion stream", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
            pinned: true,
          });
          trace?.finish({ kind: "text", content: finalContent.text, finish_reason: finishReason });
          writer.finish(finishReason, toOpenAIChatUsage(lastUsage));
          return;
        }

        // Tools-enabled path
        const parsed = enforceToolChoice(
          parseAttemptOutput({ text: rawText, nativeToolCalls }, norm.effectiveTools, {
            allowTextToolFallback: plainForwarded === 0 && envelopeStreamed.length === 0,
            parallelToolCalls: norm.parallelToolCalls,
          }),
          norm.toolChoice,
        );
        trace?.parsed(parsed);

        if ("error" in parsed) {
          if (plainForwarded > 0 || envelopeStreamed.length > 0) {
            const tail = stopFilter.flush();
            if (tail) {
              writer.writeContentDelta(tail);
              outputEmitted = true;
            }
            trace?.finish({ kind: "error", error: parsed.error });
            writer.writeError(HTTP.apiError(parsed.error).body);
            return;
          }
          lastError = parsed.error;
          trace?.attemptError(lastError);
          prompt = `Previous response failed validation: ${lastError}. Respond with a single valid JSON object matching the required format.`;
          attemptImages = [];
          continue;
        }

        if (parsed.kind === "text") {
          let textOut = parsed.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              trace?.attemptError(lastError);
              prompt = `Previous response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              attemptImages = [];
              continue;
            }
            textOut = checked.text;
          }
          if (mustBufferForValidation) {
            const stopped = applyStopSequences(textOut, norm.stops);
            writer.writeContentDelta(stopped.text);
            outputEmitted = true;
            const finishReason = stopped.stopped ? "stop" : (sdkFinishReason ?? "stop");
            recordPinnedTurnSuccess(turn.entry.state, {
              assistantText: stopped.text,
              issuedToolCallIds: [],
              deliveredToolCallIds: turn.newToolCallIds,
              systemPrompt: turn.systemPrompt,
              toolsSignature: turn.toolsSignature,
              responseFormatSignature: turn.responseFormatSignature,
              hadTools: true,
            });
            store.touch(turn.entry);
            turnSucceeded = true;
            trace?.finish({ kind: "text", content: stopped.text, finish_reason: finishReason });
            writer.finish(finishReason, toOpenAIChatUsage(lastUsage));
            return;
          }
          if (!stopFilter.isStopped) {
            if (plainForwarded === 0) {
              const rest = textOut.slice(envelopeStreamed.length);
              if (rest) {
                const filtered = stopFilter.push(rest);
                if (filtered.emit) {
                  writer.writeContentDelta(filtered.emit);
                  outputEmitted = true;
                }
              }
            }
            const tail = stopFilter.flush();
            if (tail) {
              writer.writeContentDelta(tail);
              outputEmitted = true;
            }
          }
          const finalContent = applyStopSequences(textOut, norm.stops);
          const finishReason =
            stopFilter.isStopped || finalContent.stopped ? "stop" : (sdkFinishReason ?? "stop");
          recordPinnedTurnSuccess(turn.entry.state, {
            assistantText: finalContent.text,
            issuedToolCallIds: [],
            deliveredToolCallIds: turn.newToolCallIds,
            systemPrompt: turn.systemPrompt,
            toolsSignature: turn.toolsSignature,
            responseFormatSignature: turn.responseFormatSignature,
            hadTools: true,
          });
          store.touch(turn.entry);
          turnSucceeded = true;
          this.log.info("chat completion stream", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
            pinned: true,
          });
          trace?.finish({ kind: "text", content: finalContent.text, finish_reason: finishReason });
          writer.finish(finishReason, toOpenAIChatUsage(lastUsage));
          return;
        }

        const textAlreadyStreamed = plainForwarded > 0 || envelopeStreamed.length > 0;
        if (textAlreadyStreamed && !(nativeToolCalls && nativeToolCalls.length > 0)) {
          const mixed = "Model output mixed plain text with a tool call";
          trace?.finish({ kind: "error", error: mixed });
          writer.writeError(HTTP.apiError(mixed).body);
          return;
        }
        const items = parsedToolCallItems(parsed) ?? [];
        const openAICalls = items.map((c) => toOpenAIToolCalls(c.name, c.arguments));
        writer.writeToolCalls(openAICalls);
        outputEmitted = true;
        recordPinnedTurnSuccess(turn.entry.state, {
          assistantText: null,
          issuedToolCallIds: openAICalls.map((c) => c.id),
          deliveredToolCallIds: turn.newToolCallIds,
          systemPrompt: turn.systemPrompt,
          toolsSignature: turn.toolsSignature,
          responseFormatSignature: turn.responseFormatSignature,
          hadTools: true,
        });
        store.touch(turn.entry);
        turnSucceeded = true;
        this.log.info("chat completion stream", {
          requestId: options.requestId,
          model: modelId,
          durationMs: Date.now() - started,
          kind: "tool",
          pinned: true,
        });
        trace?.finish({ kind: "tool_calls", tool_calls: openAICalls, finish_reason: "tool_calls" });
        writer.finish("tool_calls", toOpenAIChatUsage(lastUsage));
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
          if (!res.destroyed && !res.writableEnded) {
            writer.writeError(HTTP.timeout("Request timed out").body);
          } else {
            res.end();
          }
        } else {
          writer.writeError(HTTP.apiError(err instanceof Error ? err.message : "SDK error").body);
        }
        return;
      }
      throw err;
    } finally {
      if (turn) {
        turn.entry.inUse = false;
        if (!turnSucceeded || store.isResetRequested(tokenId, turn.entry)) {
          await store.invalidate(tokenId);
        }
      }
      trace?.write();
      this.limiter.release();
    }
  }
}

export function buildCompletion(
  model: string,
  content: string | null,
  toolCalls: ReturnType<typeof toOpenAIToolCalls>[] | null,
  finish: string,
  usage?: TokenUsageSummary,
): ChatCompletionJSON {
  return {
    id: `chatcmpl-${crypto.randomBytes(12).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    system_fingerprint: SYSTEM_FINGERPRINT,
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
    usage: toOpenAIChatUsage(usage),
  };
}

export function validateImagesInMessages(messages: ChatMessage[]): void {
  for (const msg of messages) {
    const content = msg.content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (!part || typeof part !== "object") {
        continue;
      }
      const p = part as { type?: string; image_url?: { url?: string } };
      if (p.type === "input_audio") {
        throw new ServerError(
          400,
          "invalid_request_error",
          "input_audio content parts are not supported by this server",
          "messages",
          "unsupported_parameter",
        );
      }
      if (p.type === "image_url") {
        const url = p.image_url?.url;
        if (typeof url === "string" && isHttpImageUrl(url)) {
          throw new ServerError(
            400,
            "invalid_request_error",
            "http(s) image URLs are not supported",
            "messages",
          );
        }
        if (typeof url === "string" && url.startsWith("data:")) {
          const parsed = parseDataImageUrl(url);
          if ("error" in parsed) {
            throw new ServerError(400, "invalid_request_error", parsed.error, "messages");
          }
          continue;
        }
        if (typeof url === "string" && url.length > 0) {
          throw new ServerError(
            400,
            "invalid_request_error",
            "Only data: image URLs are supported",
            "messages",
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
    readonly param: string | null = null,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "ServerError";
  }
}
