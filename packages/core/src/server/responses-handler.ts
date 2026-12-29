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
import type { ChatMessage } from "../openai/prompt-builder.js";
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
import type {
  OpenAIResponseObject,
  ResponseOutputItem,
  ResponseSessionStore,
  SessionPromptState,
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
  inputText: string;
  promptText: string;
  sessionState: SessionPromptState;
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
        if (part.file_id !== undefined) {
          throw new ServerError(
            400,
            "invalid_request_error",
            "input_image with file_id is not supported; provide a data: image_url",
            "input",
            "unsupported_parameter",
          );
        }
        throw new ServerError(
          400,
          "invalid_request_error",
          "input_image requires an image_url",
          "input",
        );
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
  if (previousResponseId && !store) {
    throw new ServerError(
      400,
      "invalid_request_error",
      "store: false cannot be combined with previous_response_id",
      "store",
      "unsupported_parameter",
    );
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

  const { tools, rawTools } = parseResponsesTools(body.tools);
  const toolChoice = parseResponsesToolChoice(body.tool_choice, tools);
  const effectiveTools = toolChoice === "none" ? [] : tools;
  const { format: responseFormat, rawFormat: rawTextFormat } = parseResponsesTextFormat(body.text);

  const builtInput = parseResponsesInput(body.input, null);
  const sessionState: SessionPromptState = {
    instructions,
    toolsSignature:
      effectiveTools.length > 0
        ? JSON.stringify({ tools: effectiveTools, toolChoice, parallelToolCalls })
        : "",
    hadTools: effectiveTools.length > 0,
    responseFormatSignature: responseFormat
      ? JSON.stringify({ format: responseFormat, hasTools: effectiveTools.length > 0 })
      : "",
  };
  const promptText = buildTurnPrompt(
    builtInput.text,
    instructions,
    effectiveTools,
    parallelToolCalls,
    toolChoice,
    responseFormat,
    sessionState,
    null,
  );

  return {
    inputText: builtInput.text,
    promptText,
    sessionState,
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

function buildTurnPrompt(
  inputText: string,
  instructions: string | null,
  effectiveTools: ToolDefinition[],
  parallelToolCalls: boolean,
  toolChoice: NormalizedToolChoice,
  responseFormat: NormalizedResponseFormat | null,
  nextState: SessionPromptState,
  prevState: SessionPromptState | null,
): string {
  const parts: string[] = [];

  if (instructions && (!prevState || instructions !== prevState.instructions)) {
    parts.push("[SYSTEM]");
    parts.push(instructions);
    parts.push("");
  }

  parts.push(inputText);

  if (effectiveTools.length > 0) {
    if (!prevState || nextState.toolsSignature !== prevState.toolsSignature) {
      parts.push("");
      parts.push("Available tools (JSON Schema):");
      parts.push(JSON.stringify(effectiveTools));
      parts.push("");
      parts.push(buildToolInstructions({ parallelToolCalls, toolChoice }));
    }
  } else if (prevState?.hadTools) {
    parts.push("");
    parts.push("[SYSTEM]");
    parts.push(
      "No tools are available for this turn. Respond with plain text only and do not wrap your answer in a tool call JSON envelope.",
    );
  }

  if (responseFormat) {
    if (!prevState || nextState.responseFormatSignature !== prevState.responseFormatSignature) {
      parts.push("");
      parts.push(
        effectiveTools.length === 0
          ? responseFormatInstructions(responseFormat)
          : `If you answer in plain text, the "text" field must contain a JSON string satisfying: ${responseFormatInstructions(responseFormat)}`,
      );
    }
  } else if (prevState && prevState.responseFormatSignature !== "") {
    parts.push("");
    parts.push("[SYSTEM]");
    parts.push("No structured JSON response format is required for this turn. Respond normally.");
  }

  return parts.join("\n").trim();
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

function responsesInputToMessages(input: unknown, instructions: string | null): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (instructions) {
    messages.push({ role: "system", content: instructions });
  }
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
    return messages;
  }
  if (!Array.isArray(input)) {
    return messages;
  }
  for (const item of input) {
    if (typeof item === "string") {
      messages.push({ role: "user", content: item });
      continue;
    }
    if (!isRecord(item)) {
      continue;
    }
    if (item.type === "function_call_output") {
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      const output =
        typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
      messages.push({
        role: "tool",
        tool_call_id: callId,
        content: output,
      });
      continue;
    }
    if (item.type === "function_call") {
      const tc = {
        id:
          typeof item.call_id === "string"
            ? item.call_id
            : typeof item.id === "string"
              ? item.id
              : "",
        type: "function",
        function: { name: item.name, arguments: item.arguments },
      };
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant" && Array.isArray(prev.tool_calls)) {
        (prev.tool_calls as unknown[]).push(tc);
      } else {
        messages.push({
          role: "assistant",
          content: null,
          tool_calls: [tc],
        });
      }
      continue;
    }
    const role = typeof item.role === "string" ? item.role : "user";
    messages.push({
      role,
      content: normalizeResponseMessageContent(item.content),
    });
  }
  return messages;
}

function normalizeResponseMessageContent(content: unknown): unknown {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return content;
  }
  return content.map((part) => {
    if (!isRecord(part)) {
      return part;
    }
    if (
      (part.type === "input_text" || part.type === "output_text") &&
      typeof part.text === "string"
    ) {
      return { type: "text", text: part.text };
    }
    if (part.type === "input_image" && typeof part.image_url === "string") {
      return { type: "image_url", image_url: { url: part.image_url } };
    }
    return part;
  });
}

function extractResponseOutcome(response: OpenAIResponseObject): {
  assistantText: string | null;
  issuedToolCallIds: string[];
} {
  const issuedToolCallIds: string[] = [];
  const textParts: string[] = [];
  for (const item of response.output) {
    if (item.type === "function_call") {
      issuedToolCallIds.push(item.call_id);
    } else if (item.type === "message") {
      for (const c of item.content) {
        if (c.type === "output_text" && c.text) {
          textParts.push(c.text);
        }
      }
    }
  }
  return {
    assistantText: issuedToolCallIds.length > 0 ? null : textParts.join(""),
    issuedToolCallIds,
  };
}

export class ResponsesHandler {
  private readonly limiter: ConcurrencyLimiter;

  constructor(
    private readonly profile: ResolvedProfile,
    private readonly adapter: SdkAdapter,
    private readonly apiKey: string,
    private readonly log: JsonLogger,
    private readonly store: ResponseSessionStore,
    limiter?: ConcurrencyLimiter,
    private readonly pinnedStore: PinnedSessionStore | null = null,
  ) {
    this.limiter = limiter ?? new ConcurrencyLimiter(profile.maxConcurrent);
  }

  private assertModelNameAllowed(requested: string): void {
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
    body: ResponsesCreateRequest,
    norm: NormalizedResponsesRequest,
    resolvedModelId: string,
    modelParams: Record<string, unknown> | undefined,
    tokenId: string,
    signal: AbortSignal,
  ): Promise<{
    session: SdkSession | null;
    continuedFromId: string | null;
    effectiveModelId: string;
    requestedModel: string;
    prevState: SessionPromptState | null;
  }> {
    if (norm.previousResponseId) {
      const acq = await this.store.acquireForContinuation(norm.previousResponseId, tokenId);
      if (acq.status === "ok") {
        const sessionModelId = acq.entry.modelId;
        if (body.model !== undefined && resolvedModelId !== sessionModelId) {
          this.store.releaseContinuation(norm.previousResponseId, false);
          throw new ServerError(
            400,
            "invalid_request_error",
            `Cannot change model when continuing a response (session uses '${sessionModelId}', requested '${resolvedModelId}')`,
            "model",
          );
        }
        const requestedModel = body.model ?? acq.entry.requestedModel;
        if (body.model === undefined) {
          try {
            this.assertModelNameAllowed(requestedModel);
          } catch (err) {
            this.store.releaseContinuation(norm.previousResponseId, false);
            throw err;
          }
        }
        return {
          session: acq.session,
          continuedFromId: norm.previousResponseId,
          effectiveModelId: sessionModelId,
          requestedModel,
          prevState: acq.entry.sessionState,
        };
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
        modelId: resolvedModelId,
        modelParams,
        cwd: this.profile.stateDir,
        apiKey: this.apiKey,
        signal,
      });
      return {
        session,
        continuedFromId: null,
        effectiveModelId: resolvedModelId,
        requestedModel: body.model ?? this.profile.model,
        prevState: null,
      };
    }
    return {
      session: null,
      continuedFromId: null,
      effectiveModelId: resolvedModelId,
      requestedModel: body.model ?? this.profile.model,
      prevState: null,
    };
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

  private buildRepairPrompt(
    session: SdkSession | null,
    initialPrompt: string,
    repairNote: string,
  ): string {
    return session ? repairNote : `${initialPrompt}\n\n${repairNote}`;
  }

  private async cleanupFailedSession(
    session: SdkSession | null,
    continuedFromId: string | null,
    sessionTurnSent: boolean,
  ): Promise<void> {
    if (continuedFromId) {
      if (sessionTurnSent) {
        // The live session history now contains a failed/aborted turn; detach and dispose it.
        this.store.releaseContinuation(continuedFromId, true);
        if (session) {
          await session.dispose().catch(() => undefined);
        }
      } else {
        const parentStillExists = this.store.releaseContinuation(continuedFromId, false);
        if (!parentStillExists && session) {
          await session.dispose().catch(() => undefined);
        }
      }
    } else if (session) {
      await session.dispose().catch(() => undefined);
    }
  }

  private async preparePinnedResponsesTurn(
    body: ResponsesCreateRequest,
    norm: NormalizedResponsesRequest,
    tokenId: string,
    modelId: string,
    modelParams: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<{
    entry: PinnedSessionEntry;
    isReused: boolean;
    effectiveModelId: string;
    requestedModel: string;
    prompt: string;
    images: ParsedImage[];
    newToolCallIds: string[];
    systemPrompt: string | null;
    toolsSignature: string | null;
    responseFormatSignature: string | null;
  }> {
    const store = this.pinnedStore!;
    const paramsKey = modelParamsSignature(modelParams);
    const messages = responsesInputToMessages(body.input, norm.instructions);
    const existing = await store.getActive(tokenId);

    if (norm.previousResponseId) {
      if (!existing || existing.state.latestResponseId !== norm.previousResponseId) {
        const storedResp = await this.store.getResponse(norm.previousResponseId, tokenId);
        if (storedResp) {
          throw new ServerError(
            400,
            "invalid_request_error",
            "Previous response '" +
              norm.previousResponseId +
              "' has already been superseded by a newer response",
            "previous_response_id",
          );
        }
        throw new ServerError(
          404,
          "invalid_request_error",
          "Previous response '" + norm.previousResponseId + "' not found",
          "previous_response_id",
          "previous_response_not_found",
        );
      }
      if (
        body.model !== undefined &&
        (modelId !== existing.modelId || paramsKey !== existing.modelParamsKey)
      ) {
        throw new ServerError(
          400,
          "invalid_request_error",
          "Cannot change model when continuing a response (session uses '" +
            existing.modelId +
            "', requested '" +
            modelId +
            "')",
          "model",
        );
      }
      const requestedModel =
        body.model ?? existing.state.latestResponseRequestedModel ?? existing.modelId;
      if (body.model === undefined) {
        this.assertModelNameAllowed(requestedModel);
      }
      if (body.text === undefined && existing.state.lastResponseFormat !== null) {
        norm.responseFormat = existing.state.lastResponseFormat;
      }
      existing.inUse = true;
      store.touch(existing);
      const turn = buildPinnedTurnPrompt({
        messages,
        state: existing.state,
        effectiveTools: norm.effectiveTools,
        parallelToolCalls: norm.parallelToolCalls,
        toolChoice: norm.toolChoice,
        responseFormat: norm.responseFormat,
        preserveSystemPromptWhenNull: true,
      });
      return {
        entry: existing,
        isReused: true,
        effectiveModelId: existing.modelId,
        requestedModel,
        prompt: turn.text,
        images: turn.images,
        newToolCallIds: turn.newToolCallIds,
        systemPrompt: turn.systemPrompt,
        toolsSignature: turn.toolsSignature,
        responseFormatSignature: turn.responseFormatSignature,
      };
    }

    if (existing && existing.modelId === modelId && existing.modelParamsKey === paramsKey) {
      existing.inUse = true;
      store.touch(existing);
      const turn = buildPinnedTurnPrompt({
        messages,
        state: existing.state,
        effectiveTools: norm.effectiveTools,
        parallelToolCalls: norm.parallelToolCalls,
        toolChoice: norm.toolChoice,
        responseFormat: norm.responseFormat,
      });
      return {
        entry: existing,
        isReused: true,
        effectiveModelId: modelId,
        requestedModel: body.model ?? this.profile.model,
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

    return this.createFreshPinnedResponsesTurn(body, norm, tokenId, modelId, modelParams, signal);
  }
  private async createFreshPinnedResponsesTurn(
    body: ResponsesCreateRequest,
    norm: NormalizedResponsesRequest,
    tokenId: string,
    modelId: string,
    modelParams: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<{
    entry: PinnedSessionEntry;
    isReused: boolean;
    effectiveModelId: string;
    requestedModel: string;
    prompt: string;
    images: ParsedImage[];
    newToolCallIds: string[];
    systemPrompt: string | null;
    toolsSignature: string | null;
    responseFormatSignature: string | null;
  }> {
    const store = this.pinnedStore!;
    const epoch = store.currentEpoch(tokenId);
    const session = await this.adapter.createSession!({
      modelId,
      modelParams,
      cwd: this.profile.stateDir,
      apiKey: this.apiKey,
      signal,
    });
    const messages = responsesInputToMessages(body.input, norm.instructions);
    const prompt = buildTurnPrompt(
      norm.inputText,
      norm.instructions,
      norm.effectiveTools,
      norm.parallelToolCalls,
      norm.toolChoice,
      norm.responseFormat,
      norm.sessionState,
      null,
    );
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
      effectiveModelId: modelId,
      requestedModel: body.model ?? this.profile.model,
      prompt,
      images: norm.images,
      newToolCallIds: collectToolResultIds(messages),
      systemPrompt: extractSystemPrompt(messages),
      toolsSignature: norm.effectiveTools.length > 0 ? JSON.stringify(norm.effectiveTools) : null,
      responseFormatSignature: norm.responseFormat ? JSON.stringify(norm.responseFormat) : null,
    };
  }

  private withInheritedPinnedTools(
    body: ResponsesCreateRequest,
    tokenId: string,
    pinSession: boolean | undefined,
  ): ResponsesCreateRequest {
    if (
      !pinSession ||
      !this.pinnedStore ||
      body.tools !== undefined ||
      typeof body.previous_response_id !== "string" ||
      !body.previous_response_id
    ) {
      return body;
    }
    const inherited = this.pinnedStore.getInheritedTools(tokenId, body.previous_response_id);
    if (!inherited || inherited.length === 0) {
      return body;
    }
    return {
      ...body,
      tools: inherited.flatMap((t) =>
        t.function
          ? [
              {
                type: "function",
                name: t.function.name,
                ...(t.function.description !== undefined
                  ? { description: t.function.description }
                  : {}),
                ...(t.function.parameters !== undefined
                  ? { parameters: t.function.parameters }
                  : {}),
              },
            ]
          : [],
      ),
    };
  }
  async handle(
    body: ResponsesCreateRequest,
    options: { requestId: string; signal: AbortSignal; tokenId?: string; pinSession?: boolean },
  ): Promise<OpenAIResponseObject> {
    const tokenId = options.tokenId ?? "default";
    const effectiveBody = this.withInheritedPinnedTools(body, tokenId, options.pinSession);
    const norm = validateResponsesRequest(effectiveBody);
    if (body.model !== undefined || !norm.previousResponseId) {
      this.assertModelNameAllowed(body.model ?? this.profile.model);
    }
    const { id: resolvedModelId, params: modelParams } = resolveModelId(
      body.model,
      this.profile.model,
      this.profile.modelMap,
    );

    const shouldUsePinned =
      options.pinSession &&
      this.pinnedStore &&
      this.adapter.createSession &&
      (!norm.previousResponseId ||
        this.pinnedStore.ownsLatestResponseId(tokenId, norm.previousResponseId));
    if (shouldUsePinned) {
      return this.pinnedStore!.runSerialized(tokenId, options.signal, async () => {
        const turnTimeout = createTurnTimeoutSignal(options.signal, this.profile.requestTimeoutMs);
        try {
          return await this.handleCore(
            body,
            norm,
            resolvedModelId,
            modelParams,
            tokenId,
            { ...options, signal: turnTimeout.signal },
            true,
          );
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
    if (options.pinSession) {
      const turnTimeout = createTurnTimeoutSignal(options.signal, this.profile.requestTimeoutMs);
      try {
        return await this.handleCore(
          body,
          norm,
          resolvedModelId,
          modelParams,
          tokenId,
          { ...options, signal: turnTimeout.signal },
          false,
        );
      } catch (err) {
        if (turnTimeout.isTimedOut()) {
          throw new ServerError(504, "api_error", "Request timed out");
        }
        throw err;
      } finally {
        turnTimeout.cleanup();
      }
    }
    return this.handleCore(body, norm, resolvedModelId, modelParams, tokenId, options, false);
  }

  private async handleCore(
    body: ResponsesCreateRequest,
    norm: NormalizedResponsesRequest,
    resolvedModelId: string,
    modelParams: Record<string, unknown> | undefined,
    tokenId: string,
    options: { requestId: string; signal: AbortSignal; tokenId?: string; pinSession?: boolean },
    usePinned: boolean,
  ): Promise<OpenAIResponseObject> {
    if (!this.limiter.tryAcquire()) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }

    let session: SdkSession | null = null;
    let continuedFromId: string | null = null;
    let transferred = false;
    let sessionTurnSent = false;
    let pinnedTurn: Awaited<ReturnType<ResponsesHandler["preparePinnedResponsesTurn"]>> | null =
      null;
    let didPinnedFallback = false;

    try {
      let modelId: string;
      let requestedModel: string;
      let initialPrompt: string;
      let attemptImages: ParsedImage[];

      if (usePinned) {
        pinnedTurn = await this.preparePinnedResponsesTurn(
          body,
          norm,
          tokenId,
          resolvedModelId,
          modelParams,
          options.signal,
        );
        session = pinnedTurn.entry.session;
        modelId = pinnedTurn.effectiveModelId;
        requestedModel = pinnedTurn.requestedModel;
        initialPrompt = pinnedTurn.prompt;
        attemptImages = pinnedTurn.images;
      } else {
        const resolved = await this.resolveSession(
          body,
          norm,
          resolvedModelId,
          modelParams,
          tokenId,
          options.signal,
        );
        session = resolved.session;
        continuedFromId = resolved.continuedFromId;
        modelId = resolved.effectiveModelId;
        requestedModel = resolved.requestedModel;
        initialPrompt = buildTurnPrompt(
          norm.inputText,
          norm.instructions,
          norm.effectiveTools,
          norm.parallelToolCalls,
          norm.toolChoice,
          norm.responseFormat,
          norm.sessionState,
          resolved.prevState,
        );
        attemptImages = norm.images;
      }

      const started = Date.now();
      const responseId = `resp_${crypto.randomBytes(12).toString("hex")}`;
      const createdAt = Math.floor(Date.now() / 1000);

      let prompt = initialPrompt;
      let lastError = "Failed to get valid output";
      let lastUsage: TokenUsageSummary | undefined;
      const maxAttempts = this.profile.maxRepairRetries + 1;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        options.signal.throwIfAborted();
        if (session) {
          sessionTurnSent = true;
        }
        let result: CompletionResult;
        try {
          result = await this.runComplete(session, {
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
          if (
            pinnedTurn &&
            pinnedTurn.isReused &&
            !norm.previousResponseId &&
            !didPinnedFallback &&
            !options.signal.aborted
          ) {
            didPinnedFallback = true;
            this.log.warn("pinned session failed on /v1/responses; falling back to fresh session", {
              requestId: options.requestId,
              tokenId,
              error: err instanceof Error ? err.message : String(err),
            });
            pinnedTurn.entry.inUse = false;
            await this.pinnedStore!.invalidate(tokenId);
            pinnedTurn = await this.createFreshPinnedResponsesTurn(
              body,
              norm,
              tokenId,
              resolvedModelId,
              modelParams,
              options.signal,
            );
            session = pinnedTurn.entry.session;
            initialPrompt = pinnedTurn.prompt;
            prompt = initialPrompt;
            attemptImages = pinnedTurn.images;
            attempt = -1;
            continue;
          }
          throw err;
        }
        lastUsage = result.usage ?? lastUsage;
        const isIncomplete = result.finishReason === "length";

        if (norm.effectiveTools.length === 0) {
          let textOut = result.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              prompt = this.buildRepairPrompt(
                session,
                initialPrompt,
                `Previous response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`,
              );
              if (session) attemptImages = [];
              continue;
            }
            textOut = checked.text;
          } else if (textOut.trimStart().startsWith("{")) {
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
          await this.commitMaybePinnedSession(
            resp,
            session,
            continuedFromId,
            modelId,
            requestedModel,
            tokenId,
            norm.sessionState,
            norm.store,
            pinnedTurn,
            norm.tools,
            norm.effectiveTools.length > 0,
            norm.responseFormat,
          );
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
          prompt = this.buildRepairPrompt(
            session,
            initialPrompt,
            `Previous response failed validation: ${lastError}. Respond with a single valid JSON object matching the required format.`,
          );
          if (session) attemptImages = [];
          continue;
        }
        if (parsed.kind === "text") {
          let textOut = parsed.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              prompt = this.buildRepairPrompt(
                session,
                initialPrompt,
                `Previous response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`,
              );
              if (session) attemptImages = [];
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
          await this.commitMaybePinnedSession(
            resp,
            session,
            continuedFromId,
            modelId,
            requestedModel,
            tokenId,
            norm.sessionState,
            norm.store,
            pinnedTurn,
            norm.tools,
            norm.effectiveTools.length > 0,
            norm.responseFormat,
          );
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
        await this.commitMaybePinnedSession(
          resp,
          session,
          continuedFromId,
          modelId,
          requestedModel,
          tokenId,
          norm.sessionState,
          norm.store,
          pinnedTurn,
          norm.tools,
          norm.effectiveTools.length > 0,
          norm.responseFormat,
        );
        transferred = true;
        return resp;
      }

      throw new ServerError(502, "api_error", lastError);
    } finally {
      if (pinnedTurn) {
        pinnedTurn.entry.inUse = false;
        if (!transferred || this.pinnedStore!.isResetRequested(tokenId, pinnedTurn.entry)) {
          await this.pinnedStore!.invalidate(tokenId);
        }
      } else if (!transferred) {
        await this.cleanupFailedSession(session, continuedFromId, sessionTurnSent);
      }
      this.limiter.release();
    }
  }

  async handleStream(
    body: ResponsesCreateRequest,
    options: { requestId: string; signal: AbortSignal; tokenId?: string; pinSession?: boolean },
    res: ServerResponse,
  ): Promise<void> {
    const tokenId = options.tokenId ?? "default";
    const effectiveBody = this.withInheritedPinnedTools(body, tokenId, options.pinSession);
    const norm = validateResponsesRequest(effectiveBody);
    if (body.model !== undefined || !norm.previousResponseId) {
      this.assertModelNameAllowed(body.model ?? this.profile.model);
    }
    const { id: resolvedModelId, params: modelParams } = resolveModelId(
      body.model,
      this.profile.model,
      this.profile.modelMap,
    );

    const shouldUsePinned =
      options.pinSession &&
      this.pinnedStore &&
      this.adapter.createSession &&
      (!norm.previousResponseId ||
        this.pinnedStore.ownsLatestResponseId(tokenId, norm.previousResponseId));
    if (shouldUsePinned) {
      await this.pinnedStore!.runSerialized(tokenId, options.signal, async () => {
        const turnTimeout = createTurnTimeoutSignal(options.signal, this.profile.requestTimeoutMs);
        try {
          await this.handleStreamCore(
            body,
            norm,
            resolvedModelId,
            modelParams,
            tokenId,
            { ...options, signal: turnTimeout.signal },
            res,
            true,
          );
        } finally {
          turnTimeout.cleanup();
        }
      });
      return;
    }
    if (options.pinSession) {
      const turnTimeout = createTurnTimeoutSignal(options.signal, this.profile.requestTimeoutMs);
      try {
        await this.handleStreamCore(
          body,
          norm,
          resolvedModelId,
          modelParams,
          tokenId,
          { ...options, signal: turnTimeout.signal },
          res,
          false,
        );
      } finally {
        turnTimeout.cleanup();
      }
      return;
    }
    await this.handleStreamCore(
      body,
      norm,
      resolvedModelId,
      modelParams,
      tokenId,
      options,
      res,
      false,
    );
  }

  private async handleStreamCore(
    body: ResponsesCreateRequest,
    norm: NormalizedResponsesRequest,
    resolvedModelId: string,
    modelParams: Record<string, unknown> | undefined,
    tokenId: string,
    options: { requestId: string; signal: AbortSignal; tokenId?: string; pinSession?: boolean },
    res: ServerResponse,
    usePinned: boolean,
  ): Promise<void> {
    if (!this.limiter.tryAcquire()) {
      throw new ServerError(503, "server_error", "Too many concurrent requests");
    }

    let session: SdkSession | null = null;
    let continuedFromId: string | null = null;
    let writer: ResponsesSseWriter | undefined;
    let baseResp: OpenAIResponseObject | undefined;
    let transferred = false;
    let sessionTurnSent = false;
    let pinnedTurn: Awaited<ReturnType<ResponsesHandler["preparePinnedResponsesTurn"]>> | null =
      null;
    let didPinnedFallback = false;

    try {
      let modelId: string;
      let requestedModel: string;
      let initialPrompt: string;
      let attemptImages: ParsedImage[];

      if (usePinned) {
        pinnedTurn = await this.preparePinnedResponsesTurn(
          body,
          norm,
          tokenId,
          resolvedModelId,
          modelParams,
          options.signal,
        );
        session = pinnedTurn.entry.session;
        modelId = pinnedTurn.effectiveModelId;
        requestedModel = pinnedTurn.requestedModel;
        initialPrompt = pinnedTurn.prompt;
        attemptImages = pinnedTurn.images;
      } else {
        const resolved = await this.resolveSession(
          body,
          norm,
          resolvedModelId,
          modelParams,
          tokenId,
          options.signal,
        );
        session = resolved.session;
        continuedFromId = resolved.continuedFromId;
        modelId = resolved.effectiveModelId;
        requestedModel = resolved.requestedModel;
        initialPrompt = buildTurnPrompt(
          norm.inputText,
          norm.instructions,
          norm.effectiveTools,
          norm.parallelToolCalls,
          norm.toolChoice,
          norm.responseFormat,
          norm.sessionState,
          resolved.prevState,
        );
        attemptImages = norm.images;
      }

      const responseId = `resp_${crypto.randomBytes(12).toString("hex")}`;
      const createdAt = Math.floor(Date.now() / 1000);
      baseResp = buildBaseResponse(responseId, createdAt, modelId, norm);

      writer = ResponsesSseWriter.begin(res);
      writer.emit("response.created", { response: baseResp });
      writer.emit("response.in_progress", { response: baseResp });

      let prompt = initialPrompt;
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
        let streamedText = "";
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
          streamedText += delta;
          writer.emit("response.output_text.delta", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            delta,
          });
        };

        options.signal.throwIfAborted();
        if (session) {
          sessionTurnSent = true;
        }
        try {
          const iter = this.runStream(session, {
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

          let iterDone = false;
          let finalStepValue: CompletionResult | undefined;
          try {
            let step = await iter.next();
            while (!step.done) {
              options.signal.throwIfAborted();
              const delta = step.value.delta;
              rawText += delta;
              if (!mustBuffer) {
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
              step = await iter.next();
            }
            iterDone = true;
            finalStepValue = step.value;
          } finally {
            if (!iterDone) {
              await iter.return?.(undefined as never).catch(() => undefined);
            }
          }

          if (finalStepValue) {
            if (finalStepValue.text) rawText = finalStepValue.text;
            nativeToolCalls = finalStepValue.nativeToolCalls;
            lastUsage = finalStepValue.usage ?? lastUsage;
            sdkFinishReason = finalStepValue.finishReason;
          }
        } catch (err) {
          if (
            pinnedTurn &&
            pinnedTurn.isReused &&
            !norm.previousResponseId &&
            !didPinnedFallback &&
            !msgStarted &&
            !options.signal.aborted
          ) {
            didPinnedFallback = true;
            this.log.warn(
              "pinned session stream failed on /v1/responses; falling back to fresh session",
              {
                requestId: options.requestId,
                tokenId,
                error: err instanceof Error ? err.message : String(err),
              },
            );
            pinnedTurn.entry.inUse = false;
            await this.pinnedStore!.invalidate(tokenId);
            pinnedTurn = await this.createFreshPinnedResponsesTurn(
              body,
              norm,
              tokenId,
              resolvedModelId,
              modelParams,
              options.signal,
            );
            session = pinnedTurn.entry.session;
            initialPrompt = pinnedTurn.prompt;
            prompt = initialPrompt;
            attemptImages = pinnedTurn.images;
            attempt = -1;
            continue;
          }
          throw err;
        }
        const isIncomplete = sdkFinishReason === "length";

        const finishTextStream = async (finalText: string): Promise<void> => {
          if (!writer) return;
          let resolvedText = finalText;
          if (!msgStarted) {
            startTextItem();
            if (resolvedText) {
              emitTextDelta(resolvedText);
            }
          } else if (resolvedText.startsWith(streamedText)) {
            if (resolvedText.length > streamedText.length) {
              emitTextDelta(resolvedText.slice(streamedText.length));
            }
          } else {
            // Keep done/stored text consistent with already emitted deltas.
            resolvedText = streamedText;
          }
          const itemStatus = isIncomplete ? "incomplete" : "completed";
          const item = makeTextOutputItem(msgId, resolvedText, itemStatus);
          writer.emit("response.output_text.done", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            text: resolvedText,
          });
          writer.emit("response.content_part.done", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: resolvedText, annotations: [] },
          });
          writer.emit("response.output_item.done", { output_index: 0, item });
          const finalResp = this.finalizeResponse(
            buildBaseResponse(responseId, createdAt, modelId, norm),
            [item],
            lastUsage,
            isIncomplete,
          );
          await this.commitMaybePinnedSession(
            finalResp,
            session,
            continuedFromId,
            modelId,
            requestedModel,
            tokenId,
            norm.sessionState,
            norm.store,
            pinnedTurn,
            norm.tools,
            norm.effectiveTools.length > 0,
            norm.responseFormat,
          );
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
              prompt = this.buildRepairPrompt(
                session,
                initialPrompt,
                `Previous response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`,
              );
              if (session) attemptImages = [];
              continue;
            }
            await finishTextStream(checked.text);
            return;
          }
          let textOut = rawText;
          if (plainForwarded === 0) {
            const plainParsed = parseModelOutput(rawText, []);
            if ("kind" in plainParsed && plainParsed.kind === "text") {
              textOut = plainParsed.text;
            }
          }
          await finishTextStream(textOut);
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
          prompt = this.buildRepairPrompt(
            session,
            initialPrompt,
            `Previous response failed validation: ${lastError}. Respond with a single valid JSON object matching the required format.`,
          );
          if (session) attemptImages = [];
          continue;
        }
        if (parsed.kind === "text") {
          let textOut = parsed.text;
          if (norm.responseFormat) {
            const checked = validateResponseFormatOutput(textOut, norm.responseFormat);
            if (!checked.ok) {
              lastError = checked.error;
              prompt = this.buildRepairPrompt(
                session,
                initialPrompt,
                `Previous response failed validation: ${lastError}. ${responseFormatInstructions(norm.responseFormat)}`,
              );
              if (session) attemptImages = [];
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

        const outputItems: ResponseOutputItem[] = [];
        let outputOffset = 0;
        if (msgStarted) {
          const msgItem = makeTextOutputItem(msgId, streamedText, "completed");
          writer.emit("response.output_text.done", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            text: streamedText,
          });
          writer.emit("response.content_part.done", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: streamedText, annotations: [] },
          });
          writer.emit("response.output_item.done", { output_index: 0, item: msgItem });
          outputItems.push(msgItem);
          outputOffset = 1;
        }

        const calls =
          parsed.kind === "tool"
            ? [{ name: parsed.name, arguments: parsed.arguments }]
            : parsed.calls;
        const fcItems = makeFunctionCallItems(calls);
        for (let i = 0; i < fcItems.length; i++) {
          const item = fcItems[i] as Extract<ResponseOutputItem, { type: "function_call" }>;
          const outIdx = outputOffset + i;
          writer.emit("response.output_item.added", {
            output_index: outIdx,
            item: { ...item, status: "in_progress", arguments: "" },
          });
          writer.emit("response.function_call_arguments.delta", {
            item_id: item.id,
            output_index: outIdx,
            delta: item.arguments,
          });
          writer.emit("response.function_call_arguments.done", {
            item_id: item.id,
            output_index: outIdx,
            arguments: item.arguments,
          });
          writer.emit("response.output_item.done", { output_index: outIdx, item });
        }
        outputItems.push(...fcItems);
        const finalResp = this.finalizeResponse(
          buildBaseResponse(responseId, createdAt, modelId, norm),
          outputItems,
          lastUsage,
          false,
        );
        await this.commitMaybePinnedSession(
          finalResp,
          session,
          continuedFromId,
          modelId,
          requestedModel,
          tokenId,
          norm.sessionState,
          norm.store,
          pinnedTurn,
          norm.tools,
          norm.effectiveTools.length > 0,
          norm.responseFormat,
        );
        transferred = true;
        writer.emit("response.completed", { response: finalResp });
        writer.end();
        return;
      }

      this.emitFailed(writer, baseResp, "api_error", lastError);
    } catch (err) {
      if (writer && baseResp) {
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
      if (pinnedTurn) {
        pinnedTurn.entry.inUse = false;
        if (!transferred || this.pinnedStore!.isResetRequested(tokenId, pinnedTurn.entry)) {
          await this.pinnedStore!.invalidate(tokenId);
        }
      } else if (!transferred) {
        await this.cleanupFailedSession(session, continuedFromId, sessionTurnSent);
      }
      this.limiter.release();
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

  private async commitMaybePinnedSession(
    response: OpenAIResponseObject,
    session: SdkSession | null,
    continuedFromId: string | null,
    modelId: string,
    requestedModel: string,
    ownerTokenId: string,
    sessionState: SessionPromptState,
    shouldStore: boolean,
    pinnedTurn: Awaited<ReturnType<ResponsesHandler["preparePinnedResponsesTurn"]>> | null,
    declaredTools: ToolDefinition[],
    hadTools: boolean,
    responseFormat: NormalizedResponseFormat | null,
  ): Promise<void> {
    if (pinnedTurn && this.pinnedStore) {
      const outcome = extractResponseOutcome(response);
      recordPinnedTurnSuccess(pinnedTurn.entry.state, {
        assistantText: outcome.assistantText,
        issuedToolCallIds: outcome.issuedToolCallIds,
        deliveredToolCallIds: pinnedTurn.newToolCallIds,
        systemPrompt: pinnedTurn.systemPrompt,
        toolsSignature: pinnedTurn.toolsSignature,
        responseFormatSignature: pinnedTurn.responseFormatSignature,
        hadTools,
        effectiveTools: declaredTools,
        responseFormat,
      });
      if (shouldStore) {
        pinnedTurn.entry.state.latestResponseId = response.id;
        pinnedTurn.entry.state.latestResponseRequestedModel = requestedModel;
        await this.store.save(response, null, modelId, requestedModel, ownerTokenId, sessionState);
      } else {
        pinnedTurn.entry.state.latestResponseId = null;
        pinnedTurn.entry.state.latestResponseRequestedModel = null;
      }
      this.pinnedStore.touch(pinnedTurn.entry);
      return;
    }
    await this.commitSession(
      response,
      session,
      continuedFromId,
      modelId,
      requestedModel,
      ownerTokenId,
      sessionState,
      shouldStore,
    );
  }

  private async commitSession(
    response: OpenAIResponseObject,
    session: SdkSession | null,
    continuedFromId: string | null,
    modelId: string,
    requestedModel: string,
    ownerTokenId: string,
    sessionState: SessionPromptState,
    shouldStore: boolean,
  ): Promise<void> {
    if (shouldStore) {
      if (continuedFromId) {
        this.store.releaseContinuation(continuedFromId, true);
      }
      await this.store.save(response, session, modelId, requestedModel, ownerTokenId, sessionState);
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
