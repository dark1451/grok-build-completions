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
      if (process.platform !== "win32") {
        // mode only applies when the file is created; tighten pre-existing files too.
        try {
          fs.chmodSync(this.filePath, 0o600);
        } catch {
          // best effort
        }
      }
    } catch (error) {
      this.onError?.(error);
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
    fs.rmSync(`${this.filePath}.1`, { force: true });
    fs.renameSync(this.filePath, `${this.filePath}.1`);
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

const SECRET_KEY =
  /^(authorization|proxy-authorization|api[-_]?key|x-api-key|token|access[-_]?token|secret|password|cookie|set-cookie)$/i;

const DATA_URL_HEAD = /data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(?:;[a-z0-9.+-]+=?[^;,\s]*)*;base64,/gi;
const BASE64_CHAR = /[A-Za-z0-9+/=_-]/;
const WRAPPED_BASE64_MIN = 16;
/data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?((?:;[a-z0-9.+-]+=?[^;,\s]*)*)?;base64,\s*([a-z0-9+/=_\s-]*[a-z0-9+/=_-])?/gi;
const BEARER = /\b(bearer)\s+[^\s"']+/gi;
const CURSOR_KEY = /\b(crsr_|key_)[a-z0-9_-]{16,}/gi;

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

/** Replaces base64 data URLs and credential-looking substrings inside a string. */
/**
 * Finds the end of a base64 payload that may be wrapped: whitespace directly after the
 * comma, or line breaks inside the payload, are part of it. Other whitespace ends the
 * payload unless the next whitespace-separated word is a long base64 chunk.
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
    let j = i;
    while (j < value.length && /\s/.test(value[j] as string)) {
      j++;
    }
    if (j === i || j >= value.length) {
      return i;
    }
    const gap = value.slice(i, j);
    let k = j;
    while (k < value.length && BASE64_CHAR.test(value[k] as string)) {
      k++;
    }
    const nextLen = k - j;
    if (nextLen === 0 || (!/[\r\n]/.test(gap) && nextLen < WRAPPED_BASE64_MIN)) {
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
  return redactDataUrls(value).replace(BEARER, "$1 [REDACTED]").replace(CURSOR_KEY, "[REDACTED]");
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
    if (SECRET_KEY.test(key)) {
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
  if (!/^data:/i.test(url) && url.length > 256 && /^[A-Za-z0-9+/=_-]+$/.test(url)) {
    return imagePlaceholder(undefined, base64ByteLength(url));
  }
  return redactString(url);
}
