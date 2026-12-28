import fs from "node:fs";
import path from "node:path";

/**
 * Opt-in request/response content log (JSONL). Off unless the profile sets
 * `logContent` or `gbc start --log-content` is given.
 *
 * Image bytes / base64 and credentials are replaced before anything is written.
 */

export const DEFAULT_CONTENT_LOG_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_CONTENT_LOG_FILE = "request-content.jsonl";

export interface ContentLoggerOptions {
  maxBytes?: number;
  onError?: (error: unknown) => void;
}

export class ContentLogger {
  private readonly maxBytes: number;
  private readonly onError?: (error: unknown) => void;

  constructor(
    readonly filePath: string,
    options: ContentLoggerOptions = {},
  ) {
    this.maxBytes = options.maxBytes ?? DEFAULT_CONTENT_LOG_MAX_BYTES;
    this.onError = options.onError;
  }

  /** Appends one JSON line. Never throws: logging must not break a request. */
  write(record: Record<string, unknown>): void {
    try {
      const line = `${JSON.stringify(sanitizeForContentLog(record))}\n`;
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.rotateIfNeeded(Buffer.byteLength(line));
      fs.appendFileSync(this.filePath, line, { encoding: "utf8", mode: 0o600 });
      this.tighten(this.filePath);
      this.tighten(`${this.filePath}.1`);
    } catch (error) {
      try {
        this.onError?.(error);
      } catch {
        // reporting a logging failure must not fail the request
      }
    }
  }

  /** mode only applies when a file is created; tighten pre-existing files too (non-Windows). */
  private tighten(file: string): void {
    if (process.platform === "win32") {
      return;
    }
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best effort (e.g. file does not exist)
    }
  }

  private rotateIfNeeded(incomingBytes: number): void {
    let size = 0;
    try {
      size = fs.statSync(this.filePath).size;
    } catch {
      return;
    }
    if (size === 0 || size + incomingBytes <= this.maxBytes) {
      return;
    }
    const rotated = `${this.filePath}.1`;
    const stash = `${this.filePath}.1.rotating`;
    let stashed = false;
    try {
      try {
        fs.rmSync(stash, { force: true });
        fs.renameSync(rotated, stash);
        stashed = true;
      } catch {
        // no previous backup
      }
      fs.renameSync(this.filePath, rotated);
      if (stashed) {
        fs.rmSync(stash, { force: true });
      }
    } catch {
      // Rotation failed: restore the previous backup if needed and keep appending
      // to the current file so this record is not dropped.
      if (stashed && !fs.existsSync(rotated)) {
        try {
          fs.renameSync(stash, rotated);
        } catch {
          // best effort
        }
      }
    }
  }
}

/** Resolves the configured value to an absolute file path, or null when logging is off. */
export function resolveContentLogPath(
  value: boolean | string | undefined,
  stateDir: string,
): string | null {
  if (value === undefined || value === false || value === "") {
    return null;
  }
  if (value === true) {
    return path.join(stateDir, DEFAULT_CONTENT_LOG_FILE);
  }
  return path.resolve(value);
}

const SECRET_NAMES =
  "(?:authorization|proxy-authorization|api[-_]?key|x-api-key|access[-_]?token|token|secret|password|cookie|set-cookie)";
// Also compound names such as refresh_token, client_secret, private_key, accessToken.
// Plural "*_tokens" names (max_tokens, prompt_tokens, total_tokens) are counts, not secrets.
const TOKEN_COUNT_KEY =
  /^(?:max|min|num|prompt|completion|total|input|output|cached|reasoning|context)[-_]?tokens$/i;
const SECRET_KEY = new RegExp(
  `^(?:${SECRET_NAMES}|.*(?:token|secret|passw(?:or)?d|api[-_]?key|private[-_]?key|credential)s?)$`,
  "i",
);

const DATA_URL_HEAD = /data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(?:;[a-z0-9.+-]+=?[^;,\s]*)*;base64,/gi;
const BASE64_CHAR = /[A-Za-z0-9+/=_-]/;
const WRAPPED_BASE64_MIN = 16;
const BEARER = /\b(bearer)\s+[^\s"']+/gi;
const CURSOR_KEY = /\b(crsr_|key_)[a-z0-9_-]{16,}/gi;
const ESCAPED_BREAK = /^\\+[rn]/;
const BS = String.fromCharCode(92);

/**
 * A quote closes a string when the backslashes before it, minus those that belong to
 * the (escaped) delimiter itself, are even: a trailing escaped backslash does not escape it.
 */
function closesString(backslashes: number, delimiterBackslashes: number): boolean {
  return backslashes >= delimiterBackslashes && (backslashes - delimiterBackslashes) % 2 === 0;
}

function isSecretKey(name: string): boolean {
  return SECRET_KEY.test(name) && !TOKEN_COUNT_KEY.test(name);
}

/** True when the quote at quoteIndex is followed by a JSON value terminator. */
function followedByValueEnd(s: string, quoteIndex: number, delimiterBackslashes = 0): boolean {
  let i = quoteIndex + 1;
  while (s[i] === " " || s[i] === "\t") {
    i++;
  }
  const ch = s[i];
  return (
    ch === undefined ||
    ch === "," ||
    ch === "}" ||
    ch === "]" ||
    (delimiterBackslashes === 0 &&
      (ch === "." || ch === ")" || ch === "!" || ch === "?" || ch === ";")) ||
    ch === "\n" ||
    ch === "\r"
  );
}

/**
 * A quote that opens a JSON string is preceded by ":", "{", "[" or "," (after the
 * backslashes of its own delimiter). Such a quote starts the next key or value, so it
 * must not be taken as the end of the secret being scanned.
 */
function opensString(s: string, quoteIndex: number): boolean {
  let i = quoteIndex - 1;
  while (i >= 0 && s[i] === BS) {
    i--;
  }
  while (i >= 0 && (s[i] === " " || s[i] === "\t")) {
    i--;
  }
  const ch = s[i];
  return ch === ":" || ch === "{" || ch === "[" || ch === ",";
}
function skipBackslashes(s: string, i: number): number {
  while (s[i] === BS) {
    i++;
  }
  return i;
}

/** Returns the index just past the bracket group starting at start (or end of text). */
function skipBalanced(s: string, start: number): number {
  let depth = 0;
  /** Backslashes before the quote that opened the current string; null outside strings. */
  let stringEscapes: number | null = null;
  let i = start;
  while (i < s.length) {
    let bs = 0;
    while (s[i] === BS) {
      bs++;
      i++;
    }
    const ch = s[i];
    if (ch === undefined) {
      break;
    }
    if (ch === '"') {
      if (stringEscapes === null) {
        stringEscapes = bs;
      } else if (bs === stringEscapes) {
        stringEscapes = null;
      }
      i++;
      continue;
    }
    if (bs > 0) {
      // Escaped non-quote character.
      i++;
      continue;
    }
    if (stringEscapes === null) {
      if (ch === "{" || ch === "[") {
        depth++;
      } else if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 0) {
          return i + 1;
        }
      }
    }
    i++;
  }
  return s.length;
}

/**
 * Redacts values of secret-named JSON fields embedded in larger text, at any level of
 * quote escaping.
 */
function redactEmbeddedSecrets(value: string): string {
  let out = "";
  let i = 0;
  while (i < value.length) {
    const q = value.indexOf('"', i);
    if (q === -1) {
      break;
    }
    let k = q + 1;
    const nameStart = k;
    while (k < value.length && /[A-Za-z_-]/.test(value[k] as string)) {
      k++;
    }
    const name = value.slice(nameStart, k);
    const afterName = skipBackslashes(value, k);
    if (!isSecretKey(name) || value[afterName] !== '"') {
      out += value.slice(i, q + 1);
      i = q + 1;
      continue;
    }
    let c = afterName + 1;
    while (c < value.length && /\s/.test(value[c] as string)) {
      c++;
    }
    if (value[c] !== ":") {
      out += value.slice(i, q + 1);
      i = q + 1;
      continue;
    }
    c++;
    while (c < value.length && /\s/.test(value[c] as string)) {
      c++;
    }
    const valueQuote = skipBackslashes(value, c);
    if (value[valueQuote] !== '"') {
      let e = c;
      if (value[c] === "{" || value[c] === "[") {
        e = skipBalanced(value, c);
      } else {
        while (e < value.length && !/[,}\]\s]/.test(value[e] as string)) {
          e++;
        }
      }
      out += value.slice(i, c) + "[REDACTED]";
      i = e;
      continue;
    }
    let e = valueQuote + 1;
    let close = -1;
    while (e < value.length) {
      if (value[e] === BS) {
        const next = skipBackslashes(value, e);
        if (value[next] === '"') {
          if (closesString(next - e, valueQuote - c)) {
            if (!opensString(value, next) && followedByValueEnd(value, next, valueQuote - c)) {
              close = e;
              break;
            }
          }
          e = next + 1;
          continue;
        }
        e = next + 1;
        continue;
      }
      if (value[e] === '"' && valueQuote === c && closesString(0, 0)) {
        if (!opensString(value, e) && followedByValueEnd(value, e)) {
          close = e;
          break;
        }
      }
      e++;
    }
    if (close === -1) {
      // No closing quote is followed by a JSON terminator. The real end may be
      // unrecognizable, so redact through the end of the text instead of
      // stopping at a candidate that could sit inside the secret.
      out += value.slice(i, valueQuote + 1) + "[REDACTED]";
      i = value.length;
      break;
    }
    out += value.slice(i, valueQuote + 1) + "[REDACTED]";
    i = close;
  }
  return out + value.slice(i);
}

/**
 * Strings may themselves carry JSON (e.g. tool_calls[].function.arguments), so parse
 * JSON-looking strings and redact secret-named keys inside them too.
 */
function sanitizeString(value: string, depth: number): string {
  const trimmed = value.trim();
  if (depth < 32 && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object") {
        return JSON.stringify(sanitizeForContentLog(parsed, depth + 1));
      }
    } catch {
      // not JSON; fall through to text redaction
    }
  }
  return redactString(value);
}

export function base64ByteLength(b64: string): number {
  const clean = b64.replace(/[^A-Za-z0-9+/=_-]/g, "");
  if (clean.length === 0) {
    return 0;
  }
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export function imagePlaceholder(mimeType: string | undefined, bytes: number): string {
  return `[image omitted: ${mimeType && mimeType.length > 0 ? mimeType : "unknown"}; ${bytes} bytes]`;
}

/**
 * Length of a gap at position i made of whitespace and/or escaped line breaks
 * (\n, \\n, ...) as they appear inside JSON text.
 */
function readGap(value: string, i: number): { len: number; newline: boolean } {
  let j = i;
  let newline = false;
  for (;;) {
    const c = value[j];
    if (c !== undefined && /\s/.test(c)) {
      if (c === "\n" || c === "\r") {
        newline = true;
      }
      j++;
      continue;
    }
    const m = ESCAPED_BREAK.exec(value.substring(j, j + 66));
    if (m) {
      newline = true;
      j += m[0].length;
      continue;
    }
    break;
  }
  return { len: j - i, newline };
}

/**
 * Finds the end of a base64 payload that may be wrapped: whitespace directly after the
 * comma, or line breaks (literal or JSON-escaped) inside the payload, are part of it.
 * A padded payload (ending in "=") is complete. A following "data:" starts a new data URL.
 * Other whitespace ends the payload unless the next word is a long base64 chunk.
 */
function scanBase64Payload(value: string, from: number): number {
  let i = from;
  while (i < value.length && /\s/.test(value[i] as string)) {
    i++;
  }
  for (;;) {
    while (i < value.length && BASE64_CHAR.test(value[i] as string)) {
      i++;
    }
    if (value[i - 1] === "=") {
      return i;
    }
    const gap = readGap(value, i);
    const j = i + gap.len;
    if (gap.len === 0 || j >= value.length) {
      return i;
    }
    if (/^data:/i.test(value.slice(j, j + 5))) {
      return i;
    }
    let k = j;
    while (k < value.length && BASE64_CHAR.test(value[k] as string)) {
      k++;
    }
    const nextLen = k - j;
    if (nextLen === 0 || (!gap.newline && nextLen < WRAPPED_BASE64_MIN)) {
      return i;
    }
    i = k;
  }
}

function redactDataUrls(value: string): string {
  let out = "";
  let last = 0;
  DATA_URL_HEAD.lastIndex = 0;
  for (let m = DATA_URL_HEAD.exec(value); m; m = DATA_URL_HEAD.exec(value)) {
    const payloadStart = m.index + m[0].length;
    const payloadEnd = scanBase64Payload(value, payloadStart);
    out += value.slice(last, m.index);
    out += imagePlaceholder(m[1], base64ByteLength(value.slice(payloadStart, payloadEnd)));
    last = payloadEnd;
    DATA_URL_HEAD.lastIndex = payloadEnd;
  }
  return out + value.slice(last);
}

/** Replaces base64 data URLs and credential-looking substrings inside a string. */
export function redactString(value: string): string {
  return redactEmbeddedSecrets(redactDataUrls(value))
    .replace(BEARER, "$1 [REDACTED]")
    .replace(CURSOR_KEY, "[REDACTED]");
}

function isImageUrlPart(value: Record<string, unknown>): boolean {
  return value.type === "image_url";
}

/** Deep-copies a value, redacting images, base64 data URLs and secret-named fields. */
export function sanitizeForContentLog(value: unknown, depth = 0): unknown {
  if (depth > 32) {
    return "[truncated: too deep]";
  }
  if (typeof value === "string") {
    return sanitizeString(value, depth);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForContentLog(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(obj)) {
    if (isSecretKey(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    if (isImageUrlPart(obj) && key === "image_url") {
      out[key] = sanitizeImageUrl(v, depth + 1);
      continue;
    }
    out[key] = sanitizeForContentLog(v, depth + 1);
  }
  return out;
}

function sanitizeImageUrl(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return redactImageUrlString(value);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(obj)) {
      if (key === "url" && typeof v === "string") {
        out[key] = redactImageUrlString(v);
      } else {
        out[key] = sanitizeForContentLog(v, depth + 1);
      }
    }
    return out;
  }
  return sanitizeForContentLog(value, depth);
}

function redactImageUrlString(url: string): string {
  if (/^data:/i.test(url) && !/;base64,/i.test(url)) {
    // Non-base64 data URL (e.g. URL-encoded SVG): still image content, drop it.
    const mime = /^data:([^;,]+)/i.exec(url)?.[1];
    return imagePlaceholder(mime, Math.max(0, url.length - url.indexOf(",") - 1));
  }
  if (!/^data:/i.test(url) && url.length > 256 && /^[A-Za-z0-9+/=\s_-]+$/.test(url)) {
    return imagePlaceholder(undefined, base64ByteLength(url));
  }
  return redactString(url);
}
