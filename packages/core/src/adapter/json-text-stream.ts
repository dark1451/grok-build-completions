/**
 * Tool requests ask the model for a JSON envelope:
 *   {"text":"..."} or {"tool":"<name>","arguments":{...}}
 * For a text envelope, decode the "text" string incrementally so SSE clients
 * receive content while the model is still generating. Tool envelopes stay buffered.
 */

export type EnvelopeKind = "pending" | "plain" | "text" | "tool";

export interface EnvelopeScan {
  kind: EnvelopeKind;
  /** Decoded text available so far (text envelopes only). */
  text: string;
  /** True when the closing quote of the text string has been seen. */
  closed: boolean;
}

function skipFence(raw: string): string {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith("`")) {
    return trimmed;
  }
  const nl = trimmed.indexOf("\n");
  if (nl === -1) {
    return "";
  }
  return trimmed.slice(nl + 1).trimStart();
}

function decodeJsonStringPrefix(src: string, start: number): { text: string; closed: boolean } {
  let out = "";
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') {
      return { text: out, closed: true };
    }
    if (ch !== "\\") {
      out += ch;
      i++;
      continue;
    }
    if (i + 1 >= src.length) {
      break;
    }
    const esc = src[i + 1];
    if (esc === "u") {
      if (i + 6 > src.length) {
        break;
      }
      const hex = src.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        break;
      }
      out += String.fromCharCode(Number.parseInt(hex, 16));
      i += 6;
      continue;
    }
    const map: Record<string, string> = {
      '"': '"',
      "\\": "\\",
      "/": "/",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
    };
    if (!(esc in map)) {
      break;
    }
    out += map[esc];
    i += 2;
  }
  return { text: out, closed: false };
}

export function scanToolEnvelope(raw: string): EnvelopeScan {
  const body = skipFence(raw);
  if (!body) {
    return { kind: "pending", text: "", closed: false };
  }
  if (!body.startsWith("{")) {
    return { kind: "plain", text: "", closed: false };
  }
  let i = 1;
  while (i < body.length && /\s/.test(body[i])) {
    i++;
  }
  if (i >= body.length) {
    return { kind: "pending", text: "", closed: false };
  }
  if (body[i] !== '"') {
    return { kind: "tool", text: "", closed: false };
  }
  const keyStart = i + 1;
  const keyEnd = body.indexOf('"', keyStart);
  if (keyEnd === -1) {
    const partial = body.slice(keyStart);
    if ("text".startsWith(partial) || "tool".startsWith(partial)) {
      return { kind: "pending", text: "", closed: false };
    }
    return { kind: "tool", text: "", closed: false };
  }
  const key = body.slice(keyStart, keyEnd);
  if (key === "tool") {
    return { kind: "tool", text: "", closed: false };
  }
  if (key !== "text") {
    return { kind: "tool", text: "", closed: false };
  }
  let j = keyEnd + 1;
  while (j < body.length && /\s/.test(body[j])) {
    j++;
  }
  if (j >= body.length) {
    return { kind: "text", text: "", closed: false };
  }
  if (body[j] !== ":") {
    return { kind: "tool", text: "", closed: false };
  }
  j++;
  while (j < body.length && /\s/.test(body[j])) {
    j++;
  }
  if (j >= body.length) {
    return { kind: "text", text: "", closed: false };
  }
  if (body[j] !== '"') {
    return { kind: "tool", text: "", closed: false };
  }
  const decoded = decodeJsonStringPrefix(body, j + 1);
  return { kind: "text", text: decoded.text, closed: decoded.closed };
}
