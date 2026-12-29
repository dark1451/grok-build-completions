import type { SdkSession } from "../adapter/types.js";
import type { ParsedImage } from "../openai/images.js";
import { type ChatMessage, messagesToPrompt } from "../openai/prompt-builder.js";
import {
  type NormalizedResponseFormat,
  responseFormatInstructions,
} from "../openai/response-format.js";
import {
  buildToolInstructions,
  type NormalizedToolChoice,
  type ToolDefinition,
} from "../openai/tool-emulator.js";

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_SEEN_ASSISTANT_TURNS = 200;

export interface RecordedAssistantTurn {
  text: string | null;
  toolCallIds: string[];
}

export interface PinnedSessionState {
  seenAssistantTurns: RecordedAssistantTurn[];
  issuedToolCallIds: Set<string>;
  deliveredToolCallIds: Set<string>;
  latestResponseId: string | null;
  latestResponseRequestedModel: string | null;
  lastSystemPrompt: string | null;
  lastToolsSignature: string | null;
  lastResponseFormatSignature: string | null;
  hadTools: boolean;
  lastEffectiveTools: ToolDefinition[];
  lastResponseFormat: NormalizedResponseFormat | null;
}

export interface PinnedSessionEntry {
  tokenId: string;
  session: SdkSession;
  modelId: string;
  modelParamsKey: string;
  lastActiveAt: number;
  inUse: boolean;
  resetRequested?: boolean;
  epoch?: number;
  state: PinnedSessionState;
}

export interface PinnedSessionStoreOptions {
  ttlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

export function createInitialPinnedState(init?: {
  systemPrompt?: string | null;
  toolsSignature?: string | null;
  responseFormatSignature?: string | null;
  hadTools?: boolean;
}): PinnedSessionState {
  return {
    seenAssistantTurns: [],
    issuedToolCallIds: new Set<string>(),
    deliveredToolCallIds: new Set<string>(),
    latestResponseId: null,
    latestResponseRequestedModel: null,
    lastSystemPrompt: init?.systemPrompt ?? null,
    lastToolsSignature: init?.toolsSignature ?? null,
    lastResponseFormatSignature: init?.responseFormatSignature ?? null,
    hadTools: init?.hadTools ?? false,
    lastEffectiveTools: [],
    lastResponseFormat: null,
  };
}

export function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
    } else if (part && typeof part === "object") {
      const p = part as Record<string, unknown>;
      if (p.type === "text" && typeof p.text === "string") {
        parts.push(p.text);
      }
    }
  }
  return parts.join("\n");
}

export function extractSystemPrompt(messages: ChatMessage[]): string | null {
  const parts: string[] = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      const text = extractMessageText(msg.content).trim();
      if (text) {
        parts.push(text);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

export function extractToolCallIdsFromMessage(msg: ChatMessage): string[] {
  if (!Array.isArray(msg.tool_calls)) {
    return [];
  }
  const ids: string[] = [];
  for (const tc of msg.tool_calls) {
    if (tc && typeof tc === "object") {
      const id = (tc as { id?: unknown }).id;
      if (typeof id === "string" && id.length > 0) {
        ids.push(id);
      }
    }
  }
  return ids;
}

export function collectToolResultIds(messages: ChatMessage[]): string[] {
  const ids: string[] = [];
  for (const msg of messages) {
    if (
      msg.role === "tool" &&
      typeof msg.tool_call_id === "string" &&
      msg.tool_call_id.length > 0
    ) {
      ids.push(msg.tool_call_id);
    }
  }
  return ids;
}

function matchesRecordedAssistant(msg: ChatMessage, state: PinnedSessionState): boolean {
  const tcIds = extractToolCallIdsFromMessage(msg);
  if (tcIds.length > 0) {
    return tcIds.some((id) => state.issuedToolCallIds.has(id));
  }
  const text = extractMessageText(msg.content).trim();
  if (!text) {
    return false;
  }
  for (let i = state.seenAssistantTurns.length - 1; i >= 0; i--) {
    const turn = state.seenAssistantTurns[i];
    if (turn.toolCallIds.length === 0 && turn.text !== null && turn.text.trim() === text) {
      return true;
    }
  }
  return false;
}

export interface DeltaExtractionResult {
  deltaMessages: ChatMessage[];
  newToolCallIds: string[];
}

/**
 * Extracts only the messages the pinned agent has not seen yet, without
 * comparing history prefixes.
 *
 * 1. Scans backward for the latest assistant message that matches a turn
 *    previously emitted by this pinned session (by issued tool_call.id or
 *    recorded assistant text).
 * 2. If none matches (for example, a new task with a trimmed or summarized
 *    older assistant reply), anchors at the latest assistant message in the
 *    request so older context already known to the agent is not re-sent.
 * 3. Collects all non-system messages after the anchor, skipping any tool
 *    result whose tool_call_id was already delivered (handling correction
 *    retries where a client drops a rejected assistant call and appends a
 *    user note after older tool results).
 */
export function extractDeltaMessages(
  messages: ChatMessage[],
  state: PinnedSessionState,
): DeltaExtractionResult {
  let anchorIdx = -1;

  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant" && matchesRecordedAssistant(messages[i], state)) {
      anchorIdx = i;
      break;
    }
  }

  if (anchorIdx === -1) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") {
        anchorIdx = i;
        break;
      }
    }
  }

  const deltaMessages: ChatMessage[] = [];
  const newToolCallIds: string[] = [];
  const collectedToolIds = new Set<string>();

  // Capture any unseen tool outputs for issued tool calls that appear before the anchor
  // (for example, interleaved function_call / function_call_output items).
  for (let i = 0; i <= anchorIdx; i++) {
    const msg = messages[i];
    if (
      msg.role === "tool" &&
      typeof msg.tool_call_id === "string" &&
      msg.tool_call_id.length > 0 &&
      state.issuedToolCallIds.has(msg.tool_call_id) &&
      !state.deliveredToolCallIds.has(msg.tool_call_id) &&
      !collectedToolIds.has(msg.tool_call_id)
    ) {
      collectedToolIds.add(msg.tool_call_id);
      newToolCallIds.push(msg.tool_call_id);
      deltaMessages.push(msg);
    }
  }

  for (let i = anchorIdx + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "system" || msg.role === "developer") {
      continue;
    }
    if (
      msg.role === "tool" &&
      typeof msg.tool_call_id === "string" &&
      msg.tool_call_id.length > 0
    ) {
      if (
        state.deliveredToolCallIds.has(msg.tool_call_id) ||
        collectedToolIds.has(msg.tool_call_id)
      ) {
        continue;
      }
      collectedToolIds.add(msg.tool_call_id);
      newToolCallIds.push(msg.tool_call_id);
    }
    deltaMessages.push(msg);
  }

  return { deltaMessages, newToolCallIds };
}

export interface PinnedTurnPromptResult {
  text: string;
  images: ParsedImage[];
  newToolCallIds: string[];
  systemPrompt: string | null;
  toolsSignature: string | null;
  responseFormatSignature: string | null;
}

export function buildPinnedTurnPrompt(params: {
  messages: ChatMessage[];
  state: PinnedSessionState;
  effectiveTools: ToolDefinition[];
  parallelToolCalls: boolean;
  toolChoice: NormalizedToolChoice;
  responseFormat: NormalizedResponseFormat | null;
  preserveSystemPromptWhenNull?: boolean;
}): PinnedTurnPromptResult {
  const {
    messages,
    state,
    effectiveTools,
    parallelToolCalls,
    toolChoice,
    responseFormat,
    preserveSystemPromptWhenNull,
  } = params;
  const { deltaMessages, newToolCallIds } = extractDeltaMessages(messages, state);
  const extractedSystem = extractSystemPrompt(messages);
  const systemPrompt =
    preserveSystemPromptWhenNull && extractedSystem === null
      ? state.lastSystemPrompt
      : extractedSystem;
  const toolsSignature = effectiveTools.length > 0 ? JSON.stringify(effectiveTools) : null;
  const responseFormatSignature = responseFormat ? JSON.stringify(responseFormat) : null;

  const includeFullToolsJson =
    toolsSignature !== null && toolsSignature !== state.lastToolsSignature;
  const toolInstructions =
    effectiveTools.length > 0
      ? buildToolInstructions({ parallelToolCalls, toolChoice })
      : undefined;
  const rfInstructions =
    responseFormat && effectiveTools.length === 0
      ? responseFormatInstructions(responseFormat)
      : responseFormat
        ? `If you answer in plain text, the "text" field must contain a JSON string satisfying: ${responseFormatInstructions(responseFormat)}`
        : undefined;

  const built = messagesToPrompt(deltaMessages, includeFullToolsJson ? toolsSignature : null, {
    toolInstructions: includeFullToolsJson ? toolInstructions : undefined,
    responseFormatInstructions: rfInstructions,
  });

  const sections: string[] = [];

  if (systemPrompt !== state.lastSystemPrompt) {
    sections.push(
      systemPrompt
        ? `[SYSTEM]\n${systemPrompt}`
        : "[SYSTEM]\nSystem instructions have been cleared for this turn.",
    );
  }

  if (built.text) {
    sections.push(built.text);
  }

  if (effectiveTools.length > 0 && !includeFullToolsJson && toolInstructions) {
    sections.push(toolInstructions);
  } else if (effectiveTools.length === 0 && state.hadTools) {
    sections.push(
      "[SYSTEM]\nNo tools are available for this turn. Respond with plain text only and do not wrap your answer in a tool call JSON envelope.",
    );
  }

  if (!responseFormat && state.lastResponseFormatSignature !== null) {
    sections.push(
      "[SYSTEM]\nNo structured JSON response format is required for this turn. Respond normally.",
    );
  }

  const finalText = sections.join("\n\n").trim() || "[USER]\nContinue.";
  return {
    text: finalText,
    images: built.images,
    newToolCallIds,
    systemPrompt,
    toolsSignature,
    responseFormatSignature,
  };
}

export function recordPinnedTurnSuccess(
  state: PinnedSessionState,
  update: {
    assistantText: string | null;
    issuedToolCallIds: string[];
    deliveredToolCallIds: string[];
    systemPrompt: string | null;
    toolsSignature: string | null;
    responseFormatSignature: string | null;
    hadTools: boolean;
    effectiveTools?: ToolDefinition[];
    responseFormat?: NormalizedResponseFormat | null;
  },
): void {
  for (const id of update.deliveredToolCallIds) {
    state.deliveredToolCallIds.add(id);
  }
  for (const id of update.issuedToolCallIds) {
    state.issuedToolCallIds.add(id);
  }
  state.seenAssistantTurns.push({
    text: update.assistantText,
    toolCallIds: [...update.issuedToolCallIds],
  });
  if (state.seenAssistantTurns.length > MAX_SEEN_ASSISTANT_TURNS) {
    state.seenAssistantTurns.splice(0, state.seenAssistantTurns.length - MAX_SEEN_ASSISTANT_TURNS);
  }
  state.lastSystemPrompt = update.systemPrompt;
  state.lastToolsSignature = update.toolsSignature;
  state.lastResponseFormatSignature = update.responseFormatSignature;
  state.hadTools = update.hadTools;
  if (update.effectiveTools !== undefined) {
    state.lastEffectiveTools = update.effectiveTools;
  }
  if (update.responseFormat !== undefined) {
    state.lastResponseFormat = update.responseFormat;
  }
}

export function modelParamsSignature(modelParams: Record<string, unknown> | undefined): string {
  if (!modelParams) {
    return "";
  }
  const keys = Object.keys(modelParams).sort();
  const normalized: Record<string, unknown> = {};
  for (const k of keys) {
    normalized[k] = modelParams[k];
  }
  return JSON.stringify(normalized);
}

export class PinnedSessionStore {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, PinnedSessionEntry>();
  private readonly queues = new Map<string, Promise<void>>();
  private globalResetEpoch = 0;
  private readonly tokenResetEpochs = new Map<string, number>();
  private readonly sweepTimer: ReturnType<typeof setInterval> | null;

  constructor(options?: PinnedSessionStoreOptions) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options?.now ?? (() => Date.now());
    const sweepIntervalMs = options?.sweepIntervalMs ?? Math.min(this.ttlMs, 60_000);
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweepExpired();
      }, sweepIntervalMs);
      this.sweepTimer.unref?.();
    } else {
      this.sweepTimer = null;
    }
  }

  /**
   * Serializes requests for the same tokenId in FIFO order while respecting
   * AbortSignal if a queued request times out or disconnects before starting.
   */
  async runSerialized<T>(tokenId: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const prev = this.queues.get(tokenId) ?? Promise.resolve();
    let releaseSelf!: () => void;
    const selfDone = new Promise<void>((resolve) => {
      releaseSelf = resolve;
    });
    const tail = prev.then(() => selfDone);
    this.queues.set(tokenId, tail);
    void tail.finally(() => {
      if (this.queues.get(tokenId) === tail) {
        this.queues.delete(tokenId);
      }
    });

    try {
      await waitForPromiseOrAbort(prev, signal);
    } catch (err) {
      releaseSelf();
      throw err;
    }

    try {
      signal.throwIfAborted();
      return await fn();
    } finally {
      releaseSelf();
    }
  }

  async getActive(tokenId: string): Promise<PinnedSessionEntry | undefined> {
    const entry = this.entries.get(tokenId);
    if (!entry) {
      return undefined;
    }
    if (this.isResetRequested(tokenId, entry) || this.now() - entry.lastActiveAt > this.ttlMs) {
      this.entries.delete(tokenId);
      await entry.session.dispose().catch(() => undefined);
      return undefined;
    }
    return entry;
  }

  currentEpoch(tokenId: string): number {
    return Math.max(this.globalResetEpoch, this.tokenResetEpochs.get(tokenId) ?? 0);
  }

  isResetRequested(tokenId: string, entry: PinnedSessionEntry): boolean {
    if (entry.resetRequested) {
      return true;
    }
    return (entry.epoch ?? 0) < this.currentEpoch(tokenId);
  }

  async set(tokenId: string, entry: PinnedSessionEntry): Promise<void> {
    if (entry.epoch === undefined) {
      entry.epoch = this.currentEpoch(tokenId);
    }
    const existing = this.entries.get(tokenId);
    this.entries.set(tokenId, entry);
    if (existing && existing.session !== entry.session) {
      await existing.session.dispose().catch(() => undefined);
    }
  }

  async invalidate(tokenId: string): Promise<boolean> {
    const existing = this.entries.get(tokenId);
    if (!existing) {
      return false;
    }
    this.entries.delete(tokenId);
    await existing.session.dispose().catch(() => undefined);
    return true;
  }

  has(tokenId: string): boolean {
    return this.entries.has(tokenId) || this.queues.has(tokenId);
  }

  ownsLatestResponseId(tokenId: string, responseId: string): boolean {
    const entry = this.entries.get(tokenId);
    if (!entry) {
      return false;
    }
    if (this.isResetRequested(tokenId, entry) || this.now() - entry.lastActiveAt > this.ttlMs) {
      return false;
    }
    return entry.state.latestResponseId === responseId;
  }

  getInheritedTools(tokenId: string, responseId: string): ToolDefinition[] | undefined {
    const entry = this.entries.get(tokenId);
    if (
      !entry ||
      this.isResetRequested(tokenId, entry) ||
      this.now() - entry.lastActiveAt > this.ttlMs
    ) {
      return undefined;
    }
    if (entry.state.latestResponseId !== responseId) {
      return undefined;
    }
    return entry.state.lastEffectiveTools.length > 0 ? entry.state.lastEffectiveTools : undefined;
  }

  clearResponseId(tokenId: string, responseId: string): void {
    const entry = this.entries.get(tokenId);
    if (entry && entry.state.latestResponseId === responseId) {
      entry.state.latestResponseId = null;
      entry.state.latestResponseRequestedModel = null;
    }
  }

  async reset(tokenId?: string): Promise<number> {
    if (tokenId !== undefined) {
      this.tokenResetEpochs.set(tokenId, this.currentEpoch(tokenId) + 1);
      const entry = this.entries.get(tokenId);
      if (!entry) {
        return 0;
      }
      if (entry.inUse) {
        entry.resetRequested = true;
        return 1;
      }
      this.entries.delete(tokenId);
      await entry.session.dispose().catch(() => undefined);
      return 1;
    }
    this.globalResetEpoch++;
    let count = 0;
    const toDispose: PinnedSessionEntry[] = [];
    for (const [id, entry] of this.entries) {
      count++;
      if (entry.inUse) {
        entry.resetRequested = true;
      } else {
        this.entries.delete(id);
        toDispose.push(entry);
      }
    }
    await Promise.all(toDispose.map((e) => e.session.dispose().catch(() => undefined)));
    return count;
  }
  async sweepExpired(): Promise<number> {
    const now = this.now();
    const expired: PinnedSessionEntry[] = [];
    for (const [tokenId, entry] of this.entries) {
      if (!entry.inUse && now - entry.lastActiveAt > this.ttlMs) {
        this.entries.delete(tokenId);
        expired.push(entry);
      }
    }
    await Promise.all(expired.map((e) => e.session.dispose().catch(() => undefined)));
    return expired.length;
  }

  size(): number {
    return this.entries.size;
  }

  touch(entry: PinnedSessionEntry): void {
    entry.lastActiveAt = this.now();
  }

  async closeAll(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(entries.map((e) => e.session.dispose().catch(() => undefined)));
  }
}

function waitForPromiseOrAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
    );
  });
}

/**
 * Creates a per-turn AbortController linked to the client disconnect signal
 * plus a fresh requestTimeoutMs timer started only once the turn leaves the queue.
 */
export function createTurnTimeoutSignal(
  clientSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; isTimedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onClientAbort = (): void => {
    controller.abort(clientSignal.reason);
  };
  if (clientSignal.aborted) {
    controller.abort(clientSignal.reason);
  } else {
    clientSignal.addEventListener("abort", onClientAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Turn timed out", "TimeoutError"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      clientSignal.removeEventListener("abort", onClientAbort);
    },
  };
}
