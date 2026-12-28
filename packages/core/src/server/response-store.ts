import type { SdkSession } from "../adapter/types.js";
import type { OpenAIResponsesUsage } from "../openai/usage.js";

export type ResponseOutputItem =
  | {
      id: string;
      type: "message";
      status: "in_progress" | "completed" | "incomplete";
      role: "assistant";
      content: Array<{
        type: "output_text";
        text: string;
        annotations: unknown[];
      }>;
    }
  | {
      id: string;
      type: "function_call";
      status: "in_progress" | "completed";
      call_id: string;
      name: string;
      arguments: string;
    };

export interface OpenAIResponseObject {
  id: string;
  object: "response";
  created_at: number;
  completed_at: number | null;
  status: "in_progress" | "completed" | "incomplete" | "failed";
  error: { code: string; message: string } | null;
  incomplete_details: { reason: string } | null;
  instructions: string | null;
  max_output_tokens: number | null;
  model: string;
  output: ResponseOutputItem[];
  parallel_tool_calls: boolean;
  previous_response_id: string | null;
  store: boolean;
  temperature: number;
  text: { format: Record<string, unknown> };
  tool_choice: unknown;
  tools: unknown[];
  top_p: number;
  truncation: string;
  usage: OpenAIResponsesUsage | null;
  user: string | null;
  metadata: Record<string, string>;
}

export interface SessionPromptState {
  instructions: string | null;
  toolsSignature: string;
  hadTools: boolean;
  responseFormatSignature: string;
}

export interface StoredResponseEntry {
  response: OpenAIResponseObject;
  session: SdkSession | null;
  busy: boolean;
  lastAccessedAt: number;
  modelId: string;
  requestedModel: string;
  ownerTokenId: string;
  sessionState: SessionPromptState;
}

export interface ResponseSessionStoreOptions {
  /** Idle TTL before a stored response and its live SDK session are evicted. */
  idleTtlMs?: number;
  /** Maximum number of stored responses kept in memory. */
  maxEntries?: number;
  /** Sweep interval for idle expiry. */
  sweepIntervalMs?: number;
}

const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;

export class ResponseSessionStore {
  private readonly entries = new Map<string, StoredResponseEntry>();
  private readonly idleTtlMs: number;
  private readonly maxEntries: number;
  private readonly timer: ReturnType<typeof setInterval> | null;
  private closed = false;

  constructor(options?: ResponseSessionStoreOptions) {
    this.idleTtlMs = options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const sweepMs = options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (sweepMs > 0) {
      this.timer = setInterval(() => {
        void this.evictExpired();
      }, sweepMs);
      this.timer.unref();
    } else {
      this.timer = null;
    }
  }

  get size(): number {
    return this.entries.size;
  }

  async getResponse(id: string, ownerTokenId?: string): Promise<OpenAIResponseObject | null> {
    await this.evictExpired();
    const entry = this.entries.get(id);
    if (!entry) {
      return null;
    }
    if (ownerTokenId !== undefined && entry.ownerTokenId !== ownerTokenId) {
      return null;
    }
    entry.lastAccessedAt = Date.now();
    this.touchOrder(id, entry);
    return entry.response;
  }

  /**
   * Acquires the live session attached to a previous response ID for exclusive
   * use during one turn. Returns:
   * - `not_found`: unknown, expired, or owned by a different token
   * - `busy`: another turn is currently running on that session
   * - `superseded`: a newer response already advanced this session
   * - `ok`: locked entry with its live session
   */
  async acquireForContinuation(
    id: string,
    ownerTokenId?: string,
  ): Promise<
    | { status: "ok"; entry: StoredResponseEntry; session: SdkSession }
    | { status: "not_found" | "busy" | "superseded" }
  > {
    await this.evictExpired();
    const entry = this.entries.get(id);
    if (!entry) {
      return { status: "not_found" };
    }
    if (ownerTokenId !== undefined && entry.ownerTokenId !== ownerTokenId) {
      return { status: "not_found" };
    }
    if (entry.busy) {
      return { status: "busy" };
    }
    if (!entry.session) {
      return { status: "superseded" };
    }
    entry.busy = true;
    entry.lastAccessedAt = Date.now();
    this.touchOrder(id, entry);
    return { status: "ok", entry, session: entry.session };
  }

  /**
   * Releases a continuation lock. Returns `true` if the parent entry still
   * exists in the store, or `false` if it was deleted while busy.
   */
  releaseContinuation(id: string, transferredToNewResponse: boolean): boolean {
    const entry = this.entries.get(id);
    if (!entry) {
      return false;
    }
    entry.busy = false;
    entry.lastAccessedAt = Date.now();
    if (transferredToNewResponse) {
      entry.session = null;
    }
    return true;
  }

  async save(
    response: OpenAIResponseObject,
    session: SdkSession | null,
    modelId: string,
    requestedModel: string,
    ownerTokenId: string,
    sessionState: SessionPromptState,
  ): Promise<void> {
    if (this.closed) {
      if (session) {
        await session.dispose().catch(() => undefined);
      }
      return;
    }
    await this.evictExpired();
    if (this.closed) {
      if (session) {
        await session.dispose().catch(() => undefined);
      }
      return;
    }
    const now = Date.now();
    this.entries.set(response.id, {
      response,
      session,
      busy: false,
      lastAccessedAt: now,
      modelId,
      requestedModel,
      ownerTokenId,
      sessionState,
    });
    await this.evictOverflow(response.id);
  }

  async delete(id: string, ownerTokenId?: string): Promise<boolean> {
    await this.evictExpired();
    const entry = this.entries.get(id);
    if (!entry) {
      return false;
    }
    if (ownerTokenId !== undefined && entry.ownerTokenId !== ownerTokenId) {
      return false;
    }
    this.entries.delete(id);
    // If a continuation is currently running on this entry, it owns the live
    // session and will either transfer it to the new response or dispose it on failure.
    if (!entry.busy && entry.session) {
      await entry.session.dispose().catch(() => undefined);
    }
    return true;
  }

  async evictExpired(now = Date.now()): Promise<number> {
    const toDispose: SdkSession[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.busy) {
        continue;
      }
      if (now - entry.lastAccessedAt >= this.idleTtlMs) {
        this.entries.delete(id);
        if (entry.session) {
          toDispose.push(entry.session);
        }
      }
    }
    for (const s of toDispose) {
      await s.dispose().catch(() => undefined);
    }
    return toDispose.length;
  }

  private async evictOverflow(protectId?: string): Promise<void> {
    const toDispose: SdkSession[] = [];
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) {
        break;
      }
      if (entry.busy || id === protectId) {
        continue;
      }
      this.entries.delete(id);
      if (entry.session) {
        toDispose.push(entry.session);
      }
    }
    for (const s of toDispose) {
      await s.dispose().catch(() => undefined);
    }
  }

  private touchOrder(id: string, entry: StoredResponseEntry): void {
    this.entries.delete(id);
    this.entries.set(id, entry);
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
    }
    const sessions: SdkSession[] = [];
    for (const entry of this.entries.values()) {
      if (entry.session) {
        sessions.push(entry.session);
      }
    }
    this.entries.clear();
    await Promise.all(sessions.map((s) => s.dispose().catch(() => undefined)));
  }
}
