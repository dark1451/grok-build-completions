import { coerceToSchema, validateAgainstSchema } from "./native-tool-calls.js";

export const OUTPUT_FORMAT_INSTRUCTIONS = `Respond with a single JSON object only (no markdown fences, no extra text).
If you must call a tool, use: {"tool":"<name>","arguments":{...}}
If you answer in plain text, use: {"text":"..."}
The tools listed above are provided by the client and are not callable in your own environment. Do not invoke them through any native or built-in tool-calling mechanism, and do not try to inspect them with file or search tools. To call one of them, write the JSON object {"tool":"<name>","arguments":{...}} as your text response; only that text is delivered to the client as a tool call.`;

export type NormalizedToolChoice =
  "none" | "auto" | "required" | { type: "function"; name: string };

export function buildToolInstructions(options?: {
  parallelToolCalls?: boolean;
  toolChoice?: NormalizedToolChoice;
}): string {
  const parallel = options?.parallelToolCalls !== false;
  const choice = options?.toolChoice ?? "auto";
  const lines: string[] = [
    "Respond with a single JSON object only (no markdown fences, no extra text).",
  ];
  if (typeof choice === "object") {
    lines.push(
      `You MUST call the tool "${choice.name}". Do not answer in plain text. Use: {"tool":"${choice.name}","arguments":{...}}`,
    );
    if (parallel) {
      lines.push(
        `To call "${choice.name}" multiple times in one response, use: {"tool_calls":[{"name":"${choice.name}","arguments":{...}},...]}`,
      );
    }
  } else if (choice === "required") {
    lines.push(
      'You MUST call at least one declared tool. Do not answer in plain text. Use: {"tool":"<name>","arguments":{...}}',
    );
    if (parallel) {
      lines.push(
        'To call multiple tools in one response, use: {"tool_calls":[{"name":"<name>","arguments":{...}},...]}',
      );
    }
  } else {
    lines.push('If you must call a tool, use: {"tool":"<name>","arguments":{...}}');
    if (parallel) {
      lines.push(
        'To call multiple tools in one response, use: {"tool_calls":[{"name":"<name>","arguments":{...}},...]}',
      );
    }
    lines.push('If you answer in plain text, use: {"text":"..."}');
  }
  lines.push(
    'The tools listed above are provided by the client and are not callable in your own environment. Do not invoke them through any native or built-in tool-calling mechanism, and do not try to inspect them with file or search tools. To call one of them, write the JSON object {"tool":"<name>","arguments":{...}} as your text response; only that text is delivered to the client as a tool call.',
  );
  return lines.join("\n");
}

export interface ToolDefinition {
  type?: string;
  function?: { name?: string; description?: string; parameters?: unknown };
}

export interface ParsedModelOutput {
  kind: "text";
  text: string;
}

export interface ParsedToolCallItem {
  name: string;
  arguments: Record<string, unknown>;
}

export interface ParsedToolOutput {
  kind: "tool";
  name: string;
  arguments: Record<string, unknown>;
}

export interface ParsedToolCallsOutput {
  kind: "tool_calls";
  calls: ParsedToolCallItem[];
}

export type ParsedOutput = ParsedModelOutput | ParsedToolOutput | ParsedToolCallsOutput;

export function extractJsonObject(text: string): unknown | null {
  const trimmed = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/m.exec(trimmed);
  const candidate = fence ? fence[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  const slice = candidate.slice(start, end + 1);
  try {
    return JSON.parse(slice) as unknown;
  } catch {
    return null;
  }
}

/**
 * Returns every complete top-level JSON object found in the text, in order.
 * Braces inside JSON strings are ignored.
 */
export function extractJsonObjects(text: string): unknown[] {
  const found: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (depth === 0) {
      if (ch === "{") {
        depth = 1;
        start = i;
        inString = false;
        escaped = false;
      }
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          found.push(JSON.parse(text.slice(start, i + 1)) as unknown);
        } catch {
          // Not valid JSON; skip it.
        }
      }
    }
  }
  return found;
}

function isRecordValue(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * When the response holds a JSON tool call naming a tool the client did not
 * declare (for example an SDK built-in such as Read) and, elsewhere in the same
 * response, exactly one distinct valid call to a declared tool, returns that
 * declared call. Returns undefined when there is no such undeclared call, when
 * the declared calls disagree, or when the declared call is invalid.
 */
export function recoverDeclaredToolCall(
  raw: string,
  tools: ToolDefinition[],
): ParsedToolOutput | undefined {
  if (tools.length === 0) {
    return undefined;
  }
  const declared = new Set(
    tools.map((t) => t.function?.name).filter((n): n is string => typeof n === "string"),
  );
  const objects = extractJsonObjects(raw).filter(isRecordValue);
  const hasUndeclared = objects.some((o) => typeof o.tool === "string" && !declared.has(o.tool));
  if (!hasUndeclared) {
    return undefined;
  }
  const valid: ParsedToolOutput[] = [];
  for (const o of objects) {
    if (typeof o.tool !== "string" || !declared.has(o.tool)) {
      continue;
    }
    const parsed = parseJsonValue(o, tools);
    if ("kind" in parsed && parsed.kind === "tool") {
      valid.push(parsed);
    }
  }
  if (valid.length === 0) {
    return undefined;
  }
  const key = (v: ParsedToolOutput) => JSON.stringify([v.name, v.arguments]);
  if (valid.some((v) => key(v) !== key(valid[0] as ParsedToolOutput))) {
    return undefined;
  }
  return valid[0];
}

export function parseModelOutput(
  raw: string,
  tools: ToolDefinition[],
): ParsedOutput | { error: string } {
  const parsed = parseJsonValue(extractJsonObject(raw), tools);
  if ("error" in parsed) {
    const recovered = recoverDeclaredToolCall(raw, tools);
    if (recovered) {
      return recovered;
    }
  }
  return parsed;
}

function validateSingleCall(
  name: string,
  rawArgs: unknown,
  tools: ToolDefinition[],
  allowed: Set<string>,
): ParsedToolCallItem | { error: string } {
  if (tools.length > 0 && !allowed.has(name)) {
    return { error: `Tool ${name} is not in the request` };
  }
  if (!isRecordValue(rawArgs)) {
    return { error: `Tool ${name} arguments must be a JSON object` };
  }
  const schema = parametersSchema(name, tools);
  const args = coerceArguments(rawArgs, schema);
  const schemaError = checkSchema(args, schema);
  if (schemaError) {
    return { error: schemaError };
  }
  return { name, arguments: args };
}

function parseJsonValue(json: unknown, tools: ToolDefinition[]): ParsedOutput | { error: string } {
  if (!json || typeof json !== "object") {
    return { error: "Model output is not valid JSON" };
  }
  const obj = json as Record<string, unknown>;
  const allowed = new Set(
    tools.map((t) => t.function?.name).filter((n): n is string => typeof n === "string"),
  );
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
    const calls: ParsedToolCallItem[] = [];
    for (const item of obj.tool_calls) {
      if (!isRecordValue(item)) {
        return { error: "Each entry in tool_calls must be an object" };
      }
      const name =
        typeof item.name === "string"
          ? item.name
          : typeof item.tool === "string"
            ? item.tool
            : undefined;
      if (!name) {
        return { error: "Each entry in tool_calls must include a tool name" };
      }
      const validated = validateSingleCall(name, item.arguments, tools, allowed);
      if ("error" in validated) {
        return validated;
      }
      calls.push(validated);
    }
    if (calls.length === 1) {
      const only = calls[0] as ParsedToolCallItem;
      return { kind: "tool", name: only.name, arguments: only.arguments };
    }
    return { kind: "tool_calls", calls };
  }
  if (typeof obj.text === "string") {
    return { kind: "text", text: obj.text };
  }
  if (typeof obj.tool === "string" && obj.arguments && typeof obj.arguments === "object") {
    const validated = validateSingleCall(obj.tool, obj.arguments, tools, allowed);
    if ("error" in validated) {
      return validated;
    }
    return { kind: "tool", name: validated.name, arguments: validated.arguments };
  }
  return { error: "JSON missing text or tool field" };
}

function parametersSchema(name: string, tools: ToolDefinition[]): unknown {
  return tools.find((t) => t.function?.name === name)?.function?.parameters;
}

function coerceArguments(args: Record<string, unknown>, schema: unknown): Record<string, unknown> {
  const coerced = coerceToSchema(args, schema);
  return coerced && typeof coerced === "object" && !Array.isArray(coerced)
    ? (coerced as Record<string, unknown>)
    : args;
}

/** Checks arguments against the parameters schema the client sent, when it sent one. */
export function checkSchema(args: Record<string, unknown>, schema: unknown): string | undefined {
  if (schema === undefined) {
    return undefined;
  }
  const err = validateAgainstSchema(args, schema);
  return err ? `Tool arguments do not match the tool schema: ${err}` : undefined;
}

export function toOpenAIToolCalls(
  name: string,
  args: Record<string, unknown>,
): {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
} {
  const id = `call_${Math.random().toString(36).slice(2, 12)}`;
  return {
    id,
    type: "function",
    function: {
      name,
      arguments: JSON.stringify(args),
    },
  };
}
