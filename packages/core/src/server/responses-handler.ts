import crypto from "node:crypto";
import type { ServerResponse } from "node:http";
import { scanToolEnvelope } from "../adapter/json-text-stream.js";
import type {
  CompletionRequest,
  CompletionResult,
  SdkAdapter,
  SdkSession,
  TokenUsageSummary,
} from "../adapter/types.js";
import { resolveModelId } from "../adapter/types.js";
import { isModelAllowed, modelNotAllowedMessage } from "../config/model-allowlist.js";
import type { JsonLogger } from "../logger/json-logger.js";
import { isHttpImageUrl, type ParsedImage, parseDataImageUrl } from "../openai/images.js";
import {
  type NativeToolCall,
  normalizeNativeArguments,
  parametersSchemaFor,
} from "../openai/native-tool-calls.js";
import {
  type NormalizedResponseFormat,
  normalizeResponseFormat,
  responseFormatInstructions,
  validateResponseFormatOutput,
} from "../openai/response-format.js";
import {
  buildToolInstructions,
  type NormalizedToolChoice,
  type ParsedToolCallItem,
  parseModelOutput,
  type ToolDefinition,
} from "../openai/tool-emulator.js";
import { toOpenAIResponsesUsage } from "../openai/usage.js";
import type { ResolvedProfile } from "../types/profile.js";
import { ServerError } from "./chat-handler.js";
import type {
  OpenAIResponseObject,
  ResponseOutputItem,
  ResponseSessionStore,
} from "./response-store.js";

export interface ResponsesCreateRequest {
  model?: string;
  input?: string | unknown[];
  instructions?: string | null;
  tools?: unknown[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  max_output_tokens?: number | null;
  text?: { format?: unknown } | null;
  previous_response_id?: string | null;
  store?: boolean | null;
  stream?: boolean;
  // Unsupported result-changing fields rejected with 400:
  background?: boolean | null;
  top_logprobs?: number | null;
  include?: unknown;
  audio?: unknown;
  // Accepted and ignored (documented in README):
  temperature?: number | null;
  top_p?: number | null;
  metadata?: Record<string, string> | null;
  user?: string | null;
  truncation?: string | null;
  reasoning?: unknown;
  service_tier?: string | null;
  prompt_cache_key?: string | null;
  safety_identifier?: string | null;
  max_tool_calls?: number | null;
}

interface NormalizedResponsesRequest {
  promptText: string;
  images: ParsedImage[];
  instructions: string | null;
  tools: ToolDefinition[];
  rawTools: unknown[];
  effectiveTools: ToolDefinition[];
  toolChoice: NormalizedToolChoice;
  rawToolChoice: unknown;
  parallelToolCalls: boolean;
  maxOutputTokens: number | undefined;
  responseFormat: NormalizedResponseFormat | null;
  rawTextFormat: Record<string, unknown>;
  previousResponseId: string | null;
  store: boolean;
  metadata: Record<string, string>;
  user: string | null;
  temperature: number;
  topP: number;
  truncation: string;
}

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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function parseResponsesTools(raw: unknown): { tools: ToolDefinition[]; rawTools: unknown[] } {
  if (raw === undefined || raw === null) {
    return { tools: [], rawTools: [] };
  }
  if (!Array.isArray(raw)) {
    throw new ServerError(400, "invalid_request_error", "tools must be an array", "tools");
  }
  const tools: ToolDefinition[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== "string") {
      throw new ServerError(
        400,
        "invalid_request_error",
        "Each tool must be an object with a string type",
        "tools",
      );
    }
    if (item.type !== "function") {
      throw new ServerError(
        400,
        "invalid_request_error",
        `Unsupported tool type for /v1/responses: ${item.type}`,
        "tools",
        "unsupported_parameter",
      );
    }
    const name =
      typeof item.name === "string"
        ? item.name
        : isRecord(item.function) && typeof item.function.name === "string"
          ? item.function.name
          : undefined;
    if (!name || !name.trim()) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "Each function tool must have a non-empty name",
        "tools",
      );
    }
    const description =
      typeof item.description === "string"
        ? item.description
        : isRecord(item.function) && typeof item.function.description === "string"
          ? item.function.description
          : undefined;
    const parameters =
      item.parameters !== undefined
        ? item.parameters
        : isRecord(item.function)
          ? item.function.parameters
          : undefined;
    tools.push({
      type: "function",
      function: { name, description, parameters },
    });
  }
  return { tools, rawTools: raw };
}

function parseResponsesToolChoice(raw: unknown, tools: ToolDefinition[]): NormalizedToolChoice {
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
  if (isRecord(raw) && raw.type === "function") {
    const name =
      typeof raw.name === "string"
        ? raw.name
        : isRecord(raw.function) && typeof raw.function.name === "string"
          ? raw.function.name
          : undefined;
    if (name && name.trim()) {
      if (!tools.some((t) => t.function?.name === name)) {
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
  throw new ServerError(
    400,
    "invalid_request_error",
    'Invalid tool_choice: expected "none", "auto", "required", or {"type":"function","name":"..."}',
    "tool_choice",
  );
}

function parseResponsesTextFormat(rawText: unknown): {
  format: NormalizedResponseFormat | null;
  rawFormat: Record<string, unknown>;
} {
  if (rawText === undefined || rawText === null) {
    return { format: null, rawFormat: { type: "text" } };
  }
  if (!isRecord(rawText)) {
    throw new ServerError(400, "invalid_request_error", "text must be an object", "text");
  }
  const fmt = rawText.format;
  if (fmt === undefined || fmt === null) {
    return { format: null, rawFormat: { type: "text" } };
  }
  if (!isRecord(fmt) || typeof fmt.type !== "string") {
    throw new ServerError(
      400,
      "invalid_request_error",
      "text.format must be an object with a string type",
      "text.format",
    );
  }
  if (fmt.type === "json_schema" && !isRecord(fmt.json_schema)) {
    // Responses API places name/schema/strict directly on text.format
    const normalized = normalizeResponseFormat({
      type: "json_schema",
      json_schema: {
        name: fmt.name,
        schema: fmt.schema,
        strict: fmt.strict,
      },
    });
    if (normalized && "error" in normalized) {
      throw new ServerError(400, "invalid_request_error", normalized.error, "text.format");
    }
    return { format: normalized, rawFormat: fmt };
  }
  const normalized = normalizeResponseFormat(fmt);
  if (normalized && "error" in normalized) {
    throw new ServerError(400, "invalid_request_error", normalized.error, "text.format");
  }
  return { format: normalized, rawFormat: fmt };
}

function parseResponsesInput(
  input: unknown,
  instructions: string | null,
): { text: string; images: ParsedImage[] } {
  const lines: string[] = [];
  const images: ParsedImage[] = [];

  if (instructions) {
    lines.push("[SYSTEM]");
    lines.push(instructions);
    lines.push("");
  }

  if (typeof input === "string") {
    lines.push("[USER]");
    lines.push(input);
    return { text: lines.join("\n").trim(), images };
  }

  if (!Array.isArray(input) || input.length === 0) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "input must be a string or a non-empty array of input items",
      "input",
    );
  }

  for (const item of input) {
    if (typeof item === "string") {
      lines.push("[USER]");
      lines.push(item);
      lines.push("");
      continue;
    }
    if (!isRecord(item)) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "Each input item must be an object",
        "input",
      );
    }
    if (item.type === "function_call_output") {
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      const output =
        typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
      lines.push("[TOOL]");
      if (callId) {
        lines.push(`(tool_call_id) ${callId}`);
      }
      lines.push(output);
      lines.push("");
      continue;
    }
    if (item.type === "function_call") {
      lines.push("[ASSISTANT]");
      lines.push(
        `(tool_calls) ${JSON.stringify([
          {
            id: item.call_id ?? item.id ?? "",
            type: "function",
            function: { name: item.name, arguments: item.arguments },
          },
        ])}`,
      );
      lines.push("");
      continue;
    }
    // Default: message item (type === "message" or omitted with role)
    const role = typeof item.role === "string" ? item.role : "user";
    lines.push(`[${role.toUpperCase()}]`);
    appendResponseContent(item.content, lines, images);
    lines.push("");
  }

  return { text: lines.join("\n").trim(), images };
}

function appendResponseContent(content: unknown, lines: string[], images: ParsedImage[]): void {
  if (typeof content === "string") {
    lines.push(content);
    return;
  }
  if (!Array.isArray(content)) {
    if (content != null) {
      lines.push(JSON.stringify(content));
    }
    return;
  }
  for (const part of content) {
    if (typeof part === "string") {
      lines.push(part);
      continue;
    }
    if (!isRecord(part)) {
      continue;
    }
    if (
      (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
      typeof part.text === "string"
    ) {
      lines.push(part.text);
      continue;
    }
    if (part.type === "input_audio" || part.type === "input_file") {
      throw new ServerError(
        400,
        "invalid_request_error",
        `${part.type} content parts are not supported by this server`,
        "input",
        "unsupported_parameter",
      );
    }
    if (part.type === "input_image" || part.type === "image_url") {
      const rawUrl =
        typeof part.image_url === "string"
          ? part.image_url
          : isRecord(part.image_url) && typeof part.image_url.url === "string"
            ? part.image_url.url
            : undefined;
      if (!rawUrl) {
        continue;
      }
      if (isHttpImageUrl(rawUrl)) {
        throw new ServerError(
          400,
          "invalid_request_error",
          "http(s) image URLs are not supported",
          "input",
        );
      }
      if (!rawUrl.startsWith("data:")) {
        throw new ServerError(
          400,
          "invalid_request_error",
          "Only data: image URLs are supported",
          "input",
        );
      }
      const parsed = parseDataImageUrl(rawUrl);
      if ("error" in parsed) {
        throw new ServerError(400, "invalid_request_error", parsed.error, "input");
      }
      images.push(parsed);
      lines.push(`(attached image ${parsed.mimeType})`);
    }
  }
}

export function validateResponsesRequest(body: ResponsesCreateRequest): NormalizedResponsesRequest {
  if (body.background === true) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "background mode is not supported by this server",
      "background",
      "unsupported_parameter",
    );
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
      "audio is not supported by this server",
      "audio",
      "unsupported_parameter",
    );
  }
  if (Array.isArray(body.include)) {
    for (const item of body.include) {
      if (typeof item === "string" && item.includes("logprobs")) {
        throw new ServerError(
          400,
          "invalid_request_error",
          `include value "${item}" is not supported by this server`,
          "include",
          "unsupported_value",
        );
      }
    }
  }

  if (body.max_output_tokens !== undefined && body.max_output_tokens !== null) {
    if (!isPositiveInteger(body.max_output_tokens)) {
      throw new ServerError(
        400,
        "invalid_request_error",
        "max_output_tokens must be a positive integer",
        "max_output_tokens",
      );
    }
  }
  const maxOutputTokens = body.max_output_tokens !== null ? body.max_output_tokens : undefined;

  if (
    body.instructions !== undefined &&
    body.instructions !== null &&
    typeof body.instructions !== "string"
  ) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "instructions must be a string",
      "instructions",
    );
  }
  const instructions = body.instructions ?? null;

  if (
    body.previous_response_id !== undefined &&
    body.previous_response_id !== null &&
    (typeof body.previous_response_id !== "string" || !body.previous_response_id.trim())
  ) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "previous_response_id must be a non-empty string",
      "previous_response_id",
    );
  }
  const previousResponseId = body.previous_response_id ?? null;

  if (body.store !== undefined && body.store !== null && typeof body.store !== "boolean") {
    throw new ServerError(400, "invalid_request_error", "store must be a boolean", "store");
  }
  const store = body.store !== false;

  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== "boolean") {
    throw new ServerError(
      400,
      "invalid_request_error",
      "parallel_tool_calls must be a boolean",
      "parallel_tool_calls",
    );
  }
  const parallelToolCalls = body.parallel_tool_calls !== false;

  const { tools, rawTools } = parseResponsesTools(body.tools);
  const toolChoice = parseResponsesToolChoice(body.tool_choice, tools);
  const effectiveTools = toolChoice === "none" ? [] : tools;
  const { format: responseFormat, rawFormat: rawTextFormat } = parseResponsesTextFormat(body.text);

  const builtInput = parseResponsesInput(body.input, instructions);
  const parts: string[] = [builtInput.text];
  if (effectiveTools.length > 0) {
    parts.push("");
    parts.push("Available tools (JSON Schema):");
    parts.push(JSON.stringify(effectiveTools));
    parts.push("");
    parts.push(buildToolInstructions({ parallelToolCalls, toolChoice }));
  }
  if (responseFormat) {
    parts.push("");
    parts.push(
      effectiveTools.length === 0
        ? responseFormatInstructions(responseFormat)
        : `If you answer in plain text, the "text" field must contain a JSON string satisfying: ${responseFormatInstructions(responseFormat)}`,
    );
  }

  return {
    promptText: parts.join("\n").trim(),
    images: builtInput.images,
    instructions,
    tools,
    rawTools,
    effectiveTools,
    toolChoice,
    rawToolChoice: body.tool_choice ?? "auto",
    parallelToolCalls,
    maxOutputTokens,
    responseFormat,
    rawTextFormat,
    previousResponseId,
    store,
    metadata: isRecord(body.metadata) ? (body.metadata as Record<string, string>) : {},
    user: typeof body.user === "string" ? body.user : null,
    temperature: typeof body.temperature === "number" ? body.temperature : 1,
    topP: typeof body.top_p === "number" ? body.top_p : 1,
    truncation: typeof body.truncation === "string" ? body.truncation : "disabled",
  };
}

class ResponsesSseWriter {
  private seq = 0;

  constructor(private readonly res: ServerResponse) {}

  static begin(res: ServerResponse): ResponsesSseWriter {
    res.writeHead(200, SSE_HEADERS);
    flush(res);
    return new ResponsesSseWriter(res);
  }

  emit(type: string, payload: Record<string, unknown>): void {
    const event = { type, ...payload, sequence_number: this.seq++ };
    this.res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
    flush(this.res);
  }

  end(): void {
    flush(this.res);
    this.res.end();
  }
}

type ParsedAttempt = ReturnType<typeof parseModelOutput>;

function parseNativeCalls(
  calls: NativeToolCall[],
  tools: ToolDefinition[],
  parallel: boolean,
): ParsedAttempt | undefined {
  const declared = new Set(
    tools.map((t) => t.function?.name).filter((n): n is string => typeof n === "string"),
  );
  const matching = calls.filter((c) => declared.has(c.name));
  if (matching.length === 0) {
    return undefined;
  }
  const selected = parallel ? matching : [matching[0] as NativeToolCall];
  const out: ParsedToolCallItem[] = [];
  for (const call of selected) {
    const schema = parametersSchemaFor(call.name, tools);
    const args = normalizeNativeArguments(call.arguments, schema);
    if (!args.ok) {
      return { error: args.error };
    }
    const validated = parseModelOutput(
      JSON.stringify({ tool: call.name, arguments: args.value }),
      tools,
    );
    if ("kind" in validated && validated.kind === "tool") {
      out.push({ name: call.name, arguments: validated.arguments });
    } else if ("error" in validated) {
      return { error: validated.error };
    } else {
      return { error: "Native tool call could not be parsed" };
    }
  }
  if (out.length === 1) {
    const only = out[0] as ParsedToolCallItem;
    return { kind: "tool", name: only.name, arguments: only.arguments };
  }
  return { kind: "tool_calls", calls: out };
}

function parseResponsesAttempt(
  result: CompletionResult,
  tools: ToolDefinition[],
  parallel: boolean,
  toolChoice: NormalizedToolChoice,
): ParsedAttempt {
  let parsed: ParsedAttempt = parseModelOutput(result.text, tools);
  if (tools.length > 0 && result.nativeToolCalls && result.nativeToolCalls.length > 0) {
    const native = parseNativeCalls(result.nativeToolCalls, tools, parallel);
    if (native && !("error" in native)) {
      parsed = native;
    } else if (
      native &&
      !(!("error" in parsed) && (parsed.kind === "tool" || parsed.kind === "tool_calls"))
    ) {
      parsed = native;
    }
  }
  if ("kind" in parsed && parsed.kind === "tool_calls" && !parallel) {
    const first = parsed.calls[0];
    if (first) {
      parsed = { kind: "tool", name: first.name, arguments: first.arguments };
    }
  }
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

function buildBaseResponse(
  id: string,
  createdAt: number,
  modelId: string,
  norm: NormalizedResponsesRequest,
): OpenAIResponseObject {
  return {
    id,
    object: "response",
    created_at: createdAt,
    completed_at: null,
    status: "in_progress",
    error: null,
    incomplete_details: null,
    instructions: norm.instructions,
    max_output_tokens: norm.maxOutputTokens ?? null,
    model: modelId,
    output: [],
    parallel_tool_calls: norm.parallelToolCalls,
    previous_response_id: norm.previousResponseId,
    store: norm.store,
    temperature: norm.temperature,
    text: { format: norm.rawTextFormat },
    tool_choice: norm.rawToolChoice,
    tools: norm.rawTools,
    top_p: norm.topP,
    truncation: norm.truncation,
    usage: null,
    user: norm.user,
    metadata: norm.metadata,
  };
}

function makeTextOutputItem(
  msgId: string,
  text: string,
  status: "completed" | "incomplete",
): ResponseOutputItem {
  return {
    id: msgId,
    type: "message",
    status,
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

function makeFunctionCallItems(calls: ParsedToolCallItem[]): ResponseOutputItem[] {
  return calls.map((c) => ({
    id: `fc_${crypto.randomBytes(12).toString("hex")}`,
    type: "function_call",
    status: "completed",
    call_id: `call_${crypto.randomBytes(8).toString("hex")}`,
    name: c.name,
    arguments: JSON.stringify(c.arguments),
  }));
}

export class ResponsesHandler {
  private inflight = 0;

  constructor(
    private readonly profile: ResolvedProfile,
    private readonly adapter: SdkAdapter,
    private readonly apiKey: string,
    private readonly log: JsonLogger,
    private readonly store: ResponseSessionStore,
  ) {}

  private assertModelAllowed(body: ResponsesCreateRequest): void {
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

  private async resolveSession(
    norm: NormalizedResponsesRequest,
    modelId: string,
    modelParams: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<{ session: SdkSession | null; continuedFromId: string | null }> {
    if (norm.previousResponseId) {
      const acq = await this.store.acquireForContinuation(norm.previousResponseId);
      if (acq.status === "ok") {
        return { session: acq.session, continuedFromId: norm.previousResponseId };
      }
      if (acq.status === "not_found") {
        throw new ServerError(
          404,
          "invalid_request_error",
          `Previous response '${norm.previousResponseId}' not found`,
          "previous_response_id",
          "previous_response_not_found",
        );
      }
      if (acq.status === "busy") {
        throw new ServerError(
          409,
          "invalid_request_error",
          `Previous response '${norm.previousResponseId}' is currently in use`,
          "previous_response_id",
        );
      }
      throw new ServerError(
        400,
        "invalid_request_error",
        `Previous response '${norm.previousResponseId}' has already been superseded by a newer response`,
        "previous_response_id",
      );
    }
    if (norm.store && this.adapter.createSession) {
      const session = await this.adapter.createSession({
        modelId,
        modelParams,
        cwd: this.profile.stateDir,
        apiKey: this.apiKey,
        signal,
      });
      return { session, continuedFromId: null };
    }
    return { session: null, continuedFromId: null };
  }

  private runComplete(
    session: SdkSession | null,
    req: CompletionRequest,
  ): Promise<CompletionResult> {
    return session ? session.complete(req) : this.adapter.complete(req);
  }

  private runStream(session: SdkSession | null, req: CompletionRequest) {
    return session ? session.streamCompletion(req) : this.adapter.streamCompletion(req);
  }

  async handle(
    body: ResponsesCreateRequest,
    options: { requestId: string; signal: AbortSignal },
  ): Promise<OpenAIResponseObject> {
    if (this.inflight >= this.profile.maxConcurrent) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }
    this.assertModelAllowed(body);
    const norm = validateResponsesRequest(body);
    const { id: modelId, params: modelParams } = resolveModelId(
      body.model,
      this.profile.model,
      this.profile.modelMap,
    );

    const { session, continuedFromId } = await this.resolveSession(
      norm,
      modelId,
      modelParams,
      options.signal,
    );

    this.inflight++;
    const started = Date.now();
    const responseId = `resp_${crypto.randomBytes(12).toString("hex")}`;
    const createdAt = Math.floor(Date.now() / 1000);
    let transferred = false;

    try {
      let prompt = norm.promptText;
      let lastError = "Failed to get valid output";
      let lastUsage: TokenUsageSummary | undefined;
      const maxAttempts = this.profile.maxRepairRetries + 1;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const result = await this.runComplete(session, {
          prompt,
          tools: norm.effectiveTools,
          images: norm.images,
          modelId,
          modelParams,
          maxOutputTokens: norm.maxOutputTokens,
          cwd: this.profile.stateDir,
          apiKey: this.apiKey,
          signal: options.signal,
        });
        lastUsage = result.usage ?? lastUsage;
        const isIncomplete = result.finishReason === "length";

        if (norm.effectiveTools.length === 0) {
          let textOut = result.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              prompt = `${norm.promptText}\n\nPrevious response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              continue;
            }
            textOut = checked.text;
          } else {
            const plainParsed = parseModelOutput(textOut, []);
            if ("kind" in plainParsed && plainParsed.kind === "text") {
              textOut = plainParsed.text;
            }
          }
          const resp = this.finalizeResponse(
            buildBaseResponse(responseId, createdAt, modelId, norm),
            [
              makeTextOutputItem(
                `msg_${crypto.randomBytes(12).toString("hex")}`,
                textOut,
                isIncomplete ? "incomplete" : "completed",
              ),
            ],
            lastUsage,
            isIncomplete,
          );
          await this.commitSession(resp, session, continuedFromId, modelId, norm.store);
          transferred = true;
          this.log.info("responses create", {
            requestId: options.requestId,
            model: modelId,
            durationMs: Date.now() - started,
            kind: "text",
          });
          return resp;
        }

        const parsed = parseResponsesAttempt(
          result,
          norm.effectiveTools,
          norm.parallelToolCalls,
          norm.toolChoice,
        );
        if ("error" in parsed) {
          lastError = parsed.error;
          prompt = `${norm.promptText}\n\nPrevious response failed validation: ${lastError}. Respond with a single valid JSON object matching the required format.`;
          continue;
        }
        if (parsed.kind === "text") {
          let textOut = parsed.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              prompt = `${norm.promptText}\n\nPrevious response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              continue;
            }
            textOut = checked.text;
          }
          const resp = this.finalizeResponse(
            buildBaseResponse(responseId, createdAt, modelId, norm),
            [
              makeTextOutputItem(
                `msg_${crypto.randomBytes(12).toString("hex")}`,
                textOut,
                isIncomplete ? "incomplete" : "completed",
              ),
            ],
            lastUsage,
            isIncomplete,
          );
          await this.commitSession(resp, session, continuedFromId, modelId, norm.store);
          transferred = true;
          return resp;
        }

        const calls =
          parsed.kind === "tool"
            ? [{ name: parsed.name, arguments: parsed.arguments }]
            : parsed.calls;
        const resp = this.finalizeResponse(
          buildBaseResponse(responseId, createdAt, modelId, norm),
          makeFunctionCallItems(calls),
          lastUsage,
          false,
        );
        await this.commitSession(resp, session, continuedFromId, modelId, norm.store);
        transferred = true;
        return resp;
      }

      throw new ServerError(502, "api_error", lastError);
    } finally {
      if (!transferred) {
        if (continuedFromId) {
          this.store.releaseContinuation(continuedFromId, false);
        } else if (session) {
          await session.dispose().catch(() => undefined);
        }
      }
      this.inflight--;
    }
  }

  async handleStream(
    body: ResponsesCreateRequest,
    options: { requestId: string; signal: AbortSignal },
    res: ServerResponse,
  ): Promise<void> {
    if (this.inflight >= this.profile.maxConcurrent) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }
    this.assertModelAllowed(body);
    const norm = validateResponsesRequest(body);
    const { id: modelId, params: modelParams } = resolveModelId(
      body.model,
      this.profile.model,
      this.profile.modelMap,
    );

    const { session, continuedFromId } = await this.resolveSession(
      norm,
      modelId,
      modelParams,
      options.signal,
    );

    this.inflight++;
    const responseId = `resp_${crypto.randomBytes(12).toString("hex")}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const baseResp = buildBaseResponse(responseId, createdAt, modelId, norm);
    let writer: ResponsesSseWriter | undefined;
    let transferred = false;

    try {
      writer = ResponsesSseWriter.begin(res);
      writer.emit("response.created", { response: baseResp });
      writer.emit("response.in_progress", { response: baseResp });

      let prompt = norm.promptText;
      let lastError = "Failed to get valid output";
      let lastUsage: TokenUsageSummary | undefined;
      const maxAttempts = this.profile.maxRepairRetries + 1;
      const mustBuffer =
        norm.responseFormat !== null ||
        norm.toolChoice === "required" ||
        typeof norm.toolChoice === "object";

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let rawText = "";
        let envelopeStreamed = "";
        let plainForwarded = 0;
        let msgStarted = false;
        const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`;
        let nativeToolCalls: CompletionResult["nativeToolCalls"];
        let sdkFinishReason: CompletionResult["finishReason"];

        const startTextItem = (): void => {
          if (msgStarted || !writer) return;
          msgStarted = true;
          writer.emit("response.output_item.added", {
            output_index: 0,
            item: {
              id: msgId,
              type: "message",
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          });
          writer.emit("response.content_part.added", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          });
        };

        const emitTextDelta = (delta: string): void => {
          if (!delta || !writer) return;
          startTextItem();
          writer.emit("response.output_text.delta", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            delta,
          });
        };

        const iter = this.runStream(session, {
          prompt,
          tools: norm.effectiveTools,
          images: norm.images,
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
          if (!mustBuffer) {
            if (norm.effectiveTools.length === 0) {
              emitTextDelta(delta);
              plainForwarded += delta.length;
            } else {
              const scan = scanToolEnvelope(rawText);
              if (scan.kind === "text") {
                const newPart = scan.text.slice(envelopeStreamed.length);
                if (newPart) {
                  envelopeStreamed = scan.text;
                  emitTextDelta(newPart);
                }
              } else if (scan.kind === "plain") {
                const newPart = rawText.slice(plainForwarded);
                if (newPart) {
                  plainForwarded = rawText.length;
                  emitTextDelta(newPart);
                }
              }
            }
          }
          step = await iter.next();
        }

        if (step.value) {
          if (step.value.text) rawText = step.value.text;
          nativeToolCalls = step.value.nativeToolCalls;
          lastUsage = step.value.usage ?? lastUsage;
          sdkFinishReason = step.value.finishReason;
        }
        const isIncomplete = sdkFinishReason === "length";

        const finishTextStream = async (finalText: string): Promise<void> => {
          if (!writer) return;
          if (!msgStarted) {
            startTextItem();
            if (finalText) {
              emitTextDelta(finalText);
            }
          } else if (plainForwarded === 0 && finalText.length > envelopeStreamed.length) {
            emitTextDelta(finalText.slice(envelopeStreamed.length));
          }
          const itemStatus = isIncomplete ? "incomplete" : "completed";
          const item = makeTextOutputItem(msgId, finalText, itemStatus);
          writer.emit("response.output_text.done", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            text: finalText,
          });
          writer.emit("response.content_part.done", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: finalText, annotations: [] },
          });
          writer.emit("response.output_item.done", { output_index: 0, item });
          const finalResp = this.finalizeResponse(
            buildBaseResponse(responseId, createdAt, modelId, norm),
            [item],
            lastUsage,
            isIncomplete,
          );
          await this.commitSession(finalResp, session, continuedFromId, modelId, norm.store);
          transferred = true;
          writer.emit(isIncomplete ? "response.incomplete" : "response.completed", {
            response: finalResp,
          });
          writer.end();
        };

        if (norm.effectiveTools.length === 0) {
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(rawText, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              prompt = `${norm.promptText}\n\nPrevious response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              continue;
            }
            await finishTextStream(checked.text);
            return;
          }
          await finishTextStream(rawText);
          return;
        }

        const parsed = parseResponsesAttempt(
          { text: rawText, nativeToolCalls },
          norm.effectiveTools,
          norm.parallelToolCalls,
          norm.toolChoice,
        );
        if ("error" in parsed) {
          if (msgStarted) {
            this.emitFailed(writer, baseResp, "api_error", parsed.error);
            return;
          }
          lastError = parsed.error;
          prompt = `${norm.promptText}\n\nPrevious response failed validation: ${lastError}. Respond with a single valid JSON object matching the required format.`;
          continue;
        }
        if (parsed.kind === "text") {
          let textOut = parsed.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              prompt = `${norm.promptText}\n\nPrevious response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`;
              continue;
            }
            textOut = checked.text;
          }
          await finishTextStream(textOut);
          return;
        }

        if (msgStarted && !(nativeToolCalls && nativeToolCalls.length > 0)) {
          this.emitFailed(
            writer,
            baseResp,
            "api_error",
            "Model output mixed plain text with a tool call",
          );
          return;
        }
        const calls =
          parsed.kind === "tool"
            ? [{ name: parsed.name, arguments: parsed.arguments }]
            : parsed.calls;
        const fcItems = makeFunctionCallItems(calls);
        for (let i = 0; i < fcItems.length; i++) {
          const item = fcItems[i] as Extract<ResponseOutputItem, { type: "function_call" }>;
          writer.emit("response.output_item.added", {
            output_index: i,
            item: { ...item, status: "in_progress", arguments: "" },
          });
          writer.emit("response.function_call_arguments.delta", {
            item_id: item.id,
            output_index: i,
            delta: item.arguments,
          });
          writer.emit("response.function_call_arguments.done", {
            item_id: item.id,
            output_index: i,
            arguments: item.arguments,
          });
          writer.emit("response.output_item.done", { output_index: i, item });
        }
        const finalResp = this.finalizeResponse(
          buildBaseResponse(responseId, createdAt, modelId, norm),
          fcItems,
          lastUsage,
          false,
        );
        await this.commitSession(finalResp, session, continuedFromId, modelId, norm.store);
        transferred = true;
        writer.emit("response.completed", { response: finalResp });
        writer.end();
        return;
      }

      this.emitFailed(writer, baseResp, "api_error", lastError);
    } catch (err) {
      if (writer) {
        if (options.signal.aborted && (res.destroyed || res.writableEnded)) {
          res.end();
        } else {
          const msg = options.signal.aborted
            ? "Request timed out"
            : err instanceof Error
              ? err.message
              : "SDK error";
          this.emitFailed(
            writer,
            baseResp,
            options.signal.aborted ? "timeout_error" : "api_error",
            msg,
          );
        }
        return;
      }
      throw err;
    } finally {
      if (!transferred) {
        if (continuedFromId) {
          this.store.releaseContinuation(continuedFromId, false);
        } else if (session) {
          await session.dispose().catch(() => undefined);
        }
      }
      this.inflight--;
    }
  }

  private emitFailed(
    writer: ResponsesSseWriter,
    base: OpenAIResponseObject,
    code: string,
    message: string,
  ): void {
    writer.emit("response.failed", {
      response: {
        ...base,
        status: "failed",
        error: { code, message },
      },
    });
    writer.end();
  }

  private finalizeResponse(
    base: OpenAIResponseObject,
    output: ResponseOutputItem[],
    usage: TokenUsageSummary | undefined,
    isIncomplete: boolean,
  ): OpenAIResponseObject {
    return {
      ...base,
      status: isIncomplete ? "incomplete" : "completed",
      completed_at: isIncomplete ? null : Math.floor(Date.now() / 1000),
      incomplete_details: isIncomplete ? { reason: "max_output_tokens" } : null,
      output,
      usage: toOpenAIResponsesUsage(usage),
    };
  }

  private async commitSession(
    response: OpenAIResponseObject,
    session: SdkSession | null,
    continuedFromId: string | null,
    modelId: string,
    shouldStore: boolean,
  ): Promise<void> {
    if (shouldStore) {
      if (continuedFromId) {
        this.store.releaseContinuation(continuedFromId, true);
      }
      await this.store.save(response, session, modelId);
    } else {
      if (continuedFromId) {
        this.store.releaseContinuation(continuedFromId, true);
      }
      if (session) {
        await session.dispose().catch(() => undefined);
      }
    }
  }
}
