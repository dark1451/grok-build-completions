import { z } from "zod";

export const OUTPUT_FORMAT_INSTRUCTIONS = `Respond with a single JSON object only (no markdown fences, no extra text).
If you must call a tool, use: {"tool":"<name>","arguments":{...}}
If you answer in plain text, use: {"text":"..."}`;

const desktopStepSchema = z
  .object({
    action: z.string().optional(),
    coordinate: z.tuple([z.number(), z.number()]).optional(),
    effect: z.unknown().optional(),
  })
  .passthrough();

const desktopArgsSchema = z
  .object({
    steps: z.array(desktopStepSchema).min(1).max(8),
  })
  .passthrough();

export interface ToolDefinition {
  type?: string;
  function?: { name?: string; description?: string; parameters?: unknown };
}

export interface ParsedModelOutput {
  kind: "text";
  text: string;
}

export interface ParsedToolOutput {
  kind: "tool";
  name: string;
  arguments: Record<string, unknown>;
}

export type ParsedOutput = ParsedModelOutput | ParsedToolOutput;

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

export function parseModelOutput(
  raw: string,
  tools: ToolDefinition[],
): ParsedOutput | { error: string } {
  const json = extractJsonObject(raw);
  if (!json || typeof json !== "object") {
    return { error: "Model output is not valid JSON" };
  }
  const obj = json as Record<string, unknown>;
  if (typeof obj.text === "string") {
    return { kind: "text", text: obj.text };
  }
  if (typeof obj.tool === "string" && obj.arguments && typeof obj.arguments === "object") {
    const name = obj.tool;
    const allowed = new Set(
      tools.map((t) => t.function?.name).filter((n): n is string => typeof n === "string"),
    );
    if (tools.length > 0 && !allowed.has(name)) {
      return { error: `Tool ${name} is not in the request` };
    }
    const args = obj.arguments as Record<string, unknown>;
    const validated = validateToolArguments(name, args);
    if ("error" in validated) {
      return { error: String(validated.error) };
    }
    return { kind: "tool", name, arguments: validated };
  }
  return { error: "JSON missing text or tool field" };
}

export function validateToolArguments(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> | { error: string } {
  if (name === "desktop") {
    const parsed = desktopArgsSchema.safeParse(args);
    if (!parsed.success) {
      return { error: `desktop arguments invalid: ${parsed.error.message}` };
    }
    for (const step of parsed.data.steps) {
      const coords = step.coordinate;
      if (coords) {
        const [x, y] = coords;
        if (x < 0 || x > 1000 || y < 0 || y > 1000) {
          return { error: "desktop coordinates must be 0-1000" };
        }
      }
      if (step.effect === undefined) {
        return { error: "desktop step requires effect field" };
      }
    }
    return parsed.data as Record<string, unknown>;
  }
  return args;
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
