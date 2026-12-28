import { validateAgainstSchema } from "./native-tool-calls.js";

export type NormalizedResponseFormat =
  | { kind: "json_object" }
  | { kind: "json_schema"; name: string; schema?: unknown; strict: boolean };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function normalizeResponseFormat(
  raw: unknown,
): NormalizedResponseFormat | null | { error: string } {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isRecord(raw) || typeof raw.type !== "string") {
    return { error: "response_format must be an object with a string type" };
  }
  if (raw.type === "text") {
    return null;
  }
  if (raw.type === "json_object") {
    return { kind: "json_object" };
  }
  if (raw.type === "json_schema") {
    const js = raw.json_schema;
    if (!isRecord(js) || typeof js.name !== "string" || js.name.trim().length === 0) {
      return { error: "response_format.json_schema.name must be a non-empty string" };
    }
    if (js.schema !== undefined && !isRecord(js.schema)) {
      return { error: "response_format.json_schema.schema must be a JSON Schema object" };
    }
    return {
      kind: "json_schema",
      name: js.name,
      schema: js.schema,
      strict: js.strict === true,
    };
  }
  return { error: `Unsupported response_format.type: ${raw.type}` };
}

export function responseFormatInstructions(fmt: NormalizedResponseFormat): string {
  if (fmt.kind === "json_object") {
    return "Respond with a single valid JSON object only (no markdown fences, no extra text).";
  }
  const schemaText = fmt.schema ? `\nJSON Schema:\n${JSON.stringify(fmt.schema)}` : "";
  return `Respond with a single valid JSON value matching the schema "${fmt.name}" only (no markdown fences, no extra text).${schemaText}`;
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/m.exec(trimmed);
  return fence ? fence[1].trim() : trimmed;
}

export function validateResponseFormatOutput(
  rawText: string,
  fmt: NormalizedResponseFormat,
): { ok: true; text: string } | { ok: false; error: string } {
  const candidate = stripJsonFence(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate) as unknown;
  } catch {
    return { ok: false, error: "Response is not valid JSON" };
  }
  if (fmt.kind === "json_object") {
    if (!isRecord(parsed)) {
      return { ok: false, error: "Response must be a JSON object" };
    }
    return { ok: true, text: candidate };
  }
  if (fmt.schema !== undefined) {
    const err = validateAgainstSchema(parsed, fmt.schema);
    if (err) {
      return { ok: false, error: `Response does not match json_schema "${fmt.name}": ${err}` };
    }
  }
  return { ok: true, text: candidate };
}

export function normalizeStopSequences(raw: unknown): string[] | { error: string } {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (typeof raw === "string") {
    return raw.length > 0 ? [raw] : [];
  }
  if (Array.isArray(raw)) {
    if (raw.length > 4) {
      return { error: "stop supports at most 4 sequences" };
    }
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") {
        return { error: "stop must be a string or an array of strings" };
      }
      if (item.length > 0) {
        out.push(item);
      }
    }
    return out;
  }
  return { error: "stop must be a string or an array of strings" };
}

export function applyStopSequences(
  text: string,
  stops: string[],
): { text: string; stopped: boolean } {
  if (stops.length === 0 || text.length === 0) {
    return { text, stopped: false };
  }
  let earliest = -1;
  for (const s of stops) {
    const idx = text.indexOf(s);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) {
      earliest = idx;
    }
  }
  if (earliest === -1) {
    return { text, stopped: false };
  }
  return { text: text.slice(0, earliest), stopped: true };
}

/**
 * Buffers up to (maxStopLen - 1) trailing characters while streaming so a stop
 * sequence split across chunk boundaries is never emitted.
 */
export class StopSequenceStreamFilter {
  private readonly maxTail: number;
  private buffer = "";
  private stopped = false;

  constructor(private readonly stops: string[]) {
    this.maxTail = stops.reduce((max, s) => Math.max(max, s.length), 0) - 1;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  push(delta: string): { emit: string; stopped: boolean } {
    if (this.stopped || delta.length === 0) {
      return { emit: "", stopped: this.stopped };
    }
    if (this.stops.length === 0) {
      return { emit: delta, stopped: false };
    }
    this.buffer += delta;
    const matched = applyStopSequences(this.buffer, this.stops);
    if (matched.stopped) {
      this.stopped = true;
      this.buffer = "";
      return { emit: matched.text, stopped: true };
    }
    if (this.maxTail <= 0) {
      const emit = this.buffer;
      this.buffer = "";
      return { emit, stopped: false };
    }
    if (this.buffer.length <= this.maxTail) {
      return { emit: "", stopped: false };
    }
    const cut = this.buffer.length - this.maxTail;
    const emit = this.buffer.slice(0, cut);
    this.buffer = this.buffer.slice(cut);
    return { emit, stopped: false };
  }

  flush(): string {
    if (this.stopped || this.buffer.length === 0) {
      this.buffer = "";
      return "";
    }
    const out = this.buffer;
    this.buffer = "";
    return out;
  }
}
