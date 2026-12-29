import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ensureDataDir, getTokenStorePath } from "../paths/platform-paths.js";
import type { TokenExpiryOption } from "../types/profile.js";
import { expiryToDate, isExpired } from "./expiry.js";

export interface TokenRecord {
  id: string;
  profile: string;
  label: string | null;
  hash: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  pinSession?: boolean;
}

export interface CreateTokenOptions {
  pinSession?: boolean;
}

export interface UpdateTokenOptions {
  pinSession?: boolean;
}

const recordSchema = z.object({
  id: z.string(),
  profile: z.string(),
  label: z.string().nullable(),
  hash: z.string(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  pinSession: z.boolean().optional(),
});

const storeSchema = z.object({
  tokens: z.array(recordSchema),
});

export function hashToken(plain: string): string {
  return crypto.createHash("sha256").update(plain, "utf8").digest("hex");
}

export function generateTokenPlain(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function generateTokenId(): string {
  return crypto.randomBytes(8).toString("hex");
}

export class TokenStore {
  private readonly filePath: string;
  private data: { tokens: TokenRecord[] };
  private dirtyLastUsed = new Map<string, string>();
  private lastFlushById = new Map<string, number>();
  private readonly flushIntervalMs = 60_000;

  constructor(dataDir: string) {
    ensureDataDir(dataDir);
    this.filePath = getTokenStorePath(dataDir);
    this.data = this.readFromDisk();
  }

  /** Re-read tokens.json so CLI create/update/revoke/rotate is visible to a running server. */
  reloadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) {
      this.data = { tokens: [] };
      return;
    }
    const fresh = this.parseFile();
    for (const [id, at] of this.dirtyLastUsed) {
      const idx = fresh.tokens.findIndex((t) => t.id === id);
      if (idx !== -1) {
        fresh.tokens[idx] = { ...fresh.tokens[idx], lastUsedAt: at };
      }
    }
    this.data = fresh;
  }

  list(): TokenRecord[] {
    this.reloadFromDisk();
    return [...this.data.tokens];
  }

  get(id: string): TokenRecord | undefined {
    this.reloadFromDisk();
    return this.data.tokens.find((t) => t.id === id);
  }

  create(
    profile: string,
    label: string | null,
    expires: TokenExpiryOption,
    options?: CreateTokenOptions,
  ): { record: TokenRecord; plain: string } {
    this.reloadFromDisk();
    const plain = generateTokenPlain();
    const exp = expiryToDate(expires);
    const record: TokenRecord = {
      id: generateTokenId(),
      profile,
      label,
      hash: hashToken(plain),
      createdAt: new Date().toISOString(),
      expiresAt: exp ? exp.toISOString() : null,
      lastUsedAt: null,
      ...(options?.pinSession ? { pinSession: true } : {}),
    };
    this.data.tokens.push(record);
    this.writeAtomic();
    return { record, plain };
  }

  update(id: string, patch: UpdateTokenOptions): TokenRecord | undefined {
    this.reloadFromDisk();
    const idx = this.data.tokens.findIndex((t) => t.id === id);
    if (idx === -1) {
      return undefined;
    }
    const existing = this.data.tokens[idx];
    const updated: TokenRecord = { ...existing };
    if (patch.pinSession !== undefined) {
      if (patch.pinSession) {
        updated.pinSession = true;
      } else {
        delete updated.pinSession;
      }
    }
    this.data.tokens[idx] = updated;
    this.writeAtomic();
    return updated;
  }

  rotate(id: string): { record: TokenRecord; plain: string } | undefined {
    this.reloadFromDisk();
    const idx = this.data.tokens.findIndex((t) => t.id === id);
    if (idx === -1) {
      return undefined;
    }
    const plain = generateTokenPlain();
    const existing = this.data.tokens[idx];
    const updated: TokenRecord = {
      ...existing,
      hash: hashToken(plain),
      lastUsedAt: null,
    };
    this.data.tokens[idx] = updated;
    this.writeAtomic();
    return { record: updated, plain };
  }

  revoke(id: string): boolean {
    this.reloadFromDisk();
    const before = this.data.tokens.length;
    this.data.tokens = this.data.tokens.filter((t) => t.id !== id);
    if (this.data.tokens.length === before) {
      return false;
    }
    this.writeAtomic();
    return true;
  }

  pruneExpired(): number {
    this.reloadFromDisk();
    const before = this.data.tokens.length;
    this.data.tokens = this.data.tokens.filter((t) => !isExpired(t.expiresAt));
    const removed = before - this.data.tokens.length;
    if (removed > 0) {
      this.writeAtomic();
    }
    return removed;
  }

  hasUsableTokenForProfile(profile: string): boolean {
    return this.data.tokens.some((t) => t.profile === profile && !isExpired(t.expiresAt));
  }

  touchLastUsed(id: string): void {
    const now = new Date().toISOString();
    this.dirtyLastUsed.set(id, now);
    const last = this.lastFlushById.get(id) ?? 0;
    if (Date.now() - last >= this.flushIntervalMs) {
      this.flushLastUsed(id, now);
    }
  }

  flushAllLastUsed(): void {
    this.reloadFromDisk();
    for (const [id, at] of this.dirtyLastUsed) {
      const idx = this.data.tokens.findIndex((t) => t.id === id);
      if (idx !== -1) {
        this.data.tokens[idx] = { ...this.data.tokens[idx], lastUsedAt: at };
      }
    }
    if (this.dirtyLastUsed.size > 0) {
      this.dirtyLastUsed.clear();
      this.writeAtomic();
    }
  }

  private flushLastUsed(id: string, at: string): void {
    this.reloadFromDisk();
    const idx = this.data.tokens.findIndex((t) => t.id === id);
    if (idx !== -1) {
      this.data.tokens[idx] = { ...this.data.tokens[idx], lastUsedAt: at };
      this.writeAtomic();
      this.lastFlushById.set(id, Date.now());
      this.dirtyLastUsed.delete(id);
    }
  }

  findByPlainForProfile(profile: string, plain: string): TokenRecord | undefined {
    this.reloadFromDisk();
    const h = hashToken(plain);
    return this.data.tokens.find((t) => {
      if (t.profile !== profile) {
        return false;
      }
      if (isExpired(t.expiresAt)) {
        return false;
      }
      return timingSafeEqualHex(t.hash, h);
    });
  }

  private readFromDisk(): { tokens: TokenRecord[] } {
    if (!fs.existsSync(this.filePath)) {
      this.writeAtomic({ tokens: [] });
      return { tokens: [] };
    }
    return this.parseFile();
  }

  private parseFile(): { tokens: TokenRecord[] } {
    const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
    return storeSchema.parse(parsed);
  }

  private writeAtomic(data: { tokens: TokenRecord[] } = this.data): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.tokens.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // best effort
      }
    }
    this.data = data;
  }
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}
