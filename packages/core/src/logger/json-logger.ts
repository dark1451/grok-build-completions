import type { LogLevel, ResolvedProfile } from "../types/profile.js";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogFields {
  requestId?: string;
  endpoint?: string;
  model?: string;
  durationMs?: number;
  status?: number;
  error?: string;
  [key: string]: unknown;
}

export class JsonLogger {
  constructor(private readonly minLevel: LogLevel) {}

  static forProfile(profile: ResolvedProfile): JsonLogger {
    return new JsonLogger(profile.logLevel);
  }

  private shouldLog(level: LogLevel): boolean {
    return LEVEL_RANK[level] >= LEVEL_RANK[this.minLevel];
  }

  log(level: LogLevel, msg: string, fields: LogFields = {}): void {
    if (!this.shouldLog(level)) {
      return;
    }
    const redacted = redactFields(fields);
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg,
      ...redacted,
    });
    if (level === "error" || level === "warn") {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  info(msg: string, fields?: LogFields): void {
    this.log("info", msg, fields);
  }

  warn(msg: string, fields?: LogFields): void {
    this.log("warn", msg, fields);
  }

  error(msg: string, fields?: LogFields): void {
    this.log("error", msg, fields);
  }

  debug(msg: string, fields?: LogFields): void {
    this.log("debug", msg, fields);
  }
}

export function redactFields(fields: LogFields): LogFields {
  const out: LogFields = { ...fields };
  for (const key of Object.keys(out)) {
    const lower = key.toLowerCase();
    if (lower.includes("authorization") || lower.includes("apikey") || lower.includes("token")) {
      out[key] = "[REDACTED]";
    }
  }
  return out;
}

export function redactAuthorization(value: string | undefined): string | undefined {
  if (!value) {
    return value;
  }
  return "[REDACTED]";
}
