import http from "node:http";
import type { AddressInfo } from "node:net";
import type { SdkAdapter } from "../adapter/types.js";
import { readApiKey } from "../config/load-config.js";
import { isModelAllowed } from "../config/model-allowlist.js";
import { ADMIN_SECRET_HEADER, verifyAdminSecret } from "../lifecycle/admin-control.js";
import { ContentLogger } from "../logger/content-logger.js";
import { JsonLogger } from "../logger/json-logger.js";
import { HTTP, type OpenAIErrorBody, openAIError } from "../openai/errors.js";
import { authenticateRequest, parseBearerHeader } from "../tokens/auth.js";
import type { TokenStore } from "../tokens/store.js";
import type { ResolvedProfile } from "../types/profile.js";
import { type ChatCompletionRequest, ChatHandler, ServerError } from "./chat-handler.js";
import { ConcurrencyLimiter } from "./concurrency.js";
import { ModelsCache } from "./models-cache.js";
import { PinnedSessionStore, type PinnedSessionStoreOptions } from "./pinned-session-store.js";
import { ResponseSessionStore, type ResponseSessionStoreOptions } from "./response-store.js";
import { type ResponsesCreateRequest, ResponsesHandler } from "./responses-handler.js";

const MAX_BODY_BYTES = 20 * 1024 * 1024;

export interface HttpServerHandle {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

export interface CreateServerOptions {
  profile: ResolvedProfile;
  adapter: SdkAdapter;
  tokenStore: TokenStore;
  responseStoreOptions?: ResponseSessionStoreOptions;
  pinnedStoreOptions?: PinnedSessionStoreOptions;
  adminSecret?: string;
}

export async function createHttpServer(options: CreateServerOptions): Promise<HttpServerHandle> {
  const { profile, adapter, tokenStore } = options;
  const log = JsonLogger.forProfile(profile);
  const apiKey = readApiKey(profile);
  if (!apiKey) {
    throw new Error(`${profile.apiKeyEnv} is not set`);
  }

  const modelsCache = new ModelsCache();
  const contentLog = profile.logContentPath
    ? new ContentLogger(profile.logContentPath, {
        onError: (e) => log.warn("content log write failed", { error: String(e) }),
      })
    : null;
  if (contentLog) {
    log.info("content logging enabled", { file: contentLog.filePath });
  }
  const limiter = new ConcurrencyLimiter(profile.maxConcurrent);
  const pinnedStore = new PinnedSessionStore({
    ttlMs: profile.pinnedSessionTtlMs,
    ...options.pinnedStoreOptions,
  });
  const chat = new ChatHandler(profile, adapter, apiKey, log, contentLog, limiter, pinnedStore);
  const responseStore = new ResponseSessionStore(options.responseStoreOptions);
  const responses = new ResponsesHandler(
    profile,
    adapter,
    apiKey,
    log,
    responseStore,
    limiter,
    pinnedStore,
  );

  const server = http.createServer(async (req, res) => {
    const requestId = cryptoRandomId();
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      sendJson(res, 400, HTTP.badRequest("Invalid request URL").body);
      return;
    }

    try {
      if (url.pathname === "/v1/models") {
        if (req.method !== "GET") {
          sendJson(res, 405, HTTP.methodNotAllowed("Only GET is allowed for /v1/models").body);
          return;
        }
        await handleModels(req, res, {
          profile,
          adapter,
          apiKey,
          modelsCache,
          tokenStore,
          log,
          requestId,
        });
        return;
      }

      const modelIdMatch = matchSingleSegment(url.pathname, "/v1/models/");
      if (modelIdMatch !== null) {
        if (req.method !== "GET") {
          sendJson(res, 405, HTTP.methodNotAllowed("Only GET is allowed for /v1/models/{id}").body);
          return;
        }
        await handleModelById(req, res, modelIdMatch, {
          profile,
          adapter,
          apiKey,
          modelsCache,
          tokenStore,
          log,
          requestId,
        });
        return;
      }

      if (url.pathname === "/_gbc/sessions/reset") {
        if (req.method !== "POST") {
          sendJson(
            res,
            405,
            HTTP.methodNotAllowed("Only POST is allowed for /_gbc/sessions/reset").body,
          );
          return;
        }
        await handleAdminSessionReset(req, res, {
          adminSecret: options.adminSecret,
          pinnedStore,
          log,
          requestId,
        });
        return;
      }

      if (url.pathname === "/v1/chat/completions") {
        if (req.method !== "POST") {
          sendJson(
            res,
            405,
            HTTP.methodNotAllowed("Only POST is allowed for /v1/chat/completions").body,
          );
          return;
        }
        await handleChat(req, res, { profile, tokenStore, chat, pinnedStore, log, requestId });
        return;
      }

      if (url.pathname === "/v1/responses") {
        if (req.method !== "POST") {
          sendJson(res, 405, HTTP.methodNotAllowed("Only POST is allowed for /v1/responses").body);
          return;
        }
        await handleResponsesCreate(req, res, {
          profile,
          tokenStore,
          responses,
          pinnedStore,
          log,
          requestId,
        });
        return;
      }

      const responseIdMatch = matchSingleSegment(url.pathname, "/v1/responses/");
      if (responseIdMatch !== null) {
        if (req.method === "GET") {
          await handleResponseGet(req, res, responseIdMatch, {
            profile,
            tokenStore,
            responseStore,
            log,
            requestId,
          });
          return;
        }
        if (req.method === "DELETE") {
          await handleResponseDelete(req, res, responseIdMatch, {
            profile,
            tokenStore,
            responseStore,
            pinnedStore,
            log,
            requestId,
          });
          return;
        }
        sendJson(
          res,
          405,
          HTTP.methodNotAllowed("Only GET and DELETE are allowed for /v1/responses/{id}").body,
        );
        return;
      }

      sendJson(
        res,
        404,
        HTTP.notFound(`Invalid URL (${req.method ?? "GET"} ${url.pathname})`, null, "unknown_url")
          .body,
      );
    } catch (err) {
      if (err instanceof ServerError) {
        sendJson(res, err.status, openAIError(err.message, err.type, err.code, err.param));
        return;
      }
      log.error("unhandled", { requestId, error: String(err) });
      sendJson(res, 500, HTTP.apiError("Internal error").body);
    }
  });

  await listen(server, profile.host, profile.port);
  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
      });
      await Promise.all([responseStore.closeAll(), pinnedStore.closeAll()]);
    },
  };
}

function matchSingleSegment(pathname: string, prefix: string): string | null {
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rest = pathname.slice(prefix.length);
  if (!rest || rest.includes("/")) {
    return null;
  }
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

async function loadAllowedModels(ctx: {
  profile: ResolvedProfile;
  adapter: SdkAdapter;
  apiKey: string;
  modelsCache: ModelsCache;
  controller: AbortController;
}) {
  let models = ctx.modelsCache.get();
  if (!models) {
    models = await abortable(
      ctx.adapter.listModels(ctx.apiKey, ctx.controller.signal),
      ctx.controller,
    );
    ctx.controller.signal.throwIfAborted();
    ctx.modelsCache.set(models);
  }
  return models.filter((m) => isModelAllowed(m.id, ctx.profile.allowedModels));
}

async function handleModels(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    profile: ResolvedProfile;
    adapter: SdkAdapter;
    apiKey: string;
    modelsCache: ModelsCache;
    tokenStore: TokenStore;
    log: JsonLogger;
    requestId: string;
  },
): Promise<void> {
  const auth = requireAuth(ctx.profile, ctx.tokenStore, req, ctx.log, ctx.requestId);
  if (!auth.ok) {
    sendJson(res, 401, auth.body);
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ctx.profile.modelsTimeoutMs);
  req.on("close", () => controller.abort());

  try {
    const allowed = await loadAllowedModels({ ...ctx, controller });
    sendJson(res, 200, {
      object: "list",
      data: allowed.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: "gbc" })),
    });
  } catch {
    if (controller.signal.aborted) {
      sendJson(res, 504, HTTP.timeout("/v1/models timed out").body);
    } else {
      sendJson(res, 502, HTTP.apiError("Failed to list models").body);
    }
  } finally {
    clearTimeout(timeout);
    if (auth.tokenId !== "override") {
      ctx.tokenStore.touchLastUsed(auth.tokenId);
    }
  }
}

async function handleModelById(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  modelId: string,
  ctx: {
    profile: ResolvedProfile;
    adapter: SdkAdapter;
    apiKey: string;
    modelsCache: ModelsCache;
    tokenStore: TokenStore;
    log: JsonLogger;
    requestId: string;
  },
): Promise<void> {
  const auth = requireAuth(ctx.profile, ctx.tokenStore, req, ctx.log, ctx.requestId);
  if (!auth.ok) {
    sendJson(res, 401, auth.body);
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ctx.profile.modelsTimeoutMs);
  req.on("close", () => controller.abort());

  try {
    const allowed = await loadAllowedModels({ ...ctx, controller });
    const found = allowed.find((m) => m.id === modelId);
    if (!found) {
      sendJson(
        res,
        404,
        HTTP.notFound(`The model '${modelId}' does not exist`, "model", "model_not_found").body,
      );
      return;
    }
    sendJson(res, 200, { id: found.id, object: "model", created: 0, owned_by: "gbc" });
  } catch {
    if (controller.signal.aborted) {
      sendJson(res, 504, HTTP.timeout("/v1/models timed out").body);
    } else {
      sendJson(res, 502, HTTP.apiError("Failed to list models").body);
    }
  } finally {
    clearTimeout(timeout);
    if (auth.tokenId !== "override") {
      ctx.tokenStore.touchLastUsed(auth.tokenId);
    }
  }
}

async function handleAdminSessionReset(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    adminSecret: string | undefined;
    pinnedStore: PinnedSessionStore;
    log: JsonLogger;
    requestId: string;
  },
): Promise<void> {
  const headerVal = req.headers[ADMIN_SECRET_HEADER];
  const provided = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (!verifyAdminSecret(ctx.adminSecret, provided)) {
    ctx.log.warn("admin auth failed", { requestId: ctx.requestId });
    sendJson(res, 401, HTTP.unauthorized("Invalid admin secret").body);
    return;
  }
  const parsed = await parseJsonObjectBody(req, res);
  if (!parsed) {
    return;
  }
  const rawTokenId = parsed.tokenId;
  if (rawTokenId !== undefined && typeof rawTokenId !== "string") {
    sendJson(res, 400, HTTP.badRequest("tokenId must be a string", "tokenId").body);
    return;
  }
  const tokenId = rawTokenId && rawTokenId.trim().length > 0 ? rawTokenId.trim() : undefined;
  const reset = await ctx.pinnedStore.reset(tokenId);
  ctx.log.info("pinned session reset", {
    requestId: ctx.requestId,
    tokenId: tokenId ?? "all",
    reset,
  });
  sendJson(res, 200, { reset, tokenId: tokenId ?? null });
}

async function handleChat(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    profile: ResolvedProfile;
    tokenStore: TokenStore;
    chat: ChatHandler;
    pinnedStore: PinnedSessionStore;
    log: JsonLogger;
    requestId: string;
  },
): Promise<void> {
  const auth = requireAuth(ctx.profile, ctx.tokenStore, req, ctx.log, ctx.requestId);
  if (!auth.ok) {
    sendJson(res, 401, auth.body);
    return;
  }
  if (!auth.pinSession && ctx.pinnedStore.has(auth.tokenId)) {
    await ctx.pinnedStore.reset(auth.tokenId);
  }

  const parsed = await parseJsonObjectBody(req, res);
  if (!parsed) {
    return;
  }
  const body = parsed as unknown as ChatCompletionRequest;
  if (!Array.isArray(body.messages)) {
    sendJson(res, 400, HTTP.badRequest("messages is required", "messages").body);
    return;
  }

  const controller = new AbortController();
  // For pinned requests, the per-turn timeout starts once the request leaves the per-token queue.
  const timeout = auth.pinSession
    ? null
    : setTimeout(() => controller.abort(), ctx.profile.requestTimeoutMs);
  const abortRequest = (): void => controller.abort();
  req.on("close", abortRequest);
  req.on("aborted", abortRequest);

  try {
    if (body.stream === true) {
      res.on("close", abortRequest);
      await ctx.chat.handleStream(
        body,
        {
          requestId: ctx.requestId,
          signal: controller.signal,
          tokenId: auth.tokenId,
          pinSession: auth.pinSession,
        },
        res,
      );
    } else {
      const completion = await ctx.chat.handle(body, {
        requestId: ctx.requestId,
        signal: controller.signal,
        tokenId: auth.tokenId,
        pinSession: auth.pinSession,
      });
      sendJson(res, 200, completion);
    }
    if (auth.tokenId !== "override") {
      ctx.tokenStore.touchLastUsed(auth.tokenId);
    }
  } catch (err) {
    handleStreamOrJsonError(res, err, controller, ctx.log, ctx.requestId);
  } finally {
    if (timeout !== null) {
      clearTimeout(timeout);
    }
  }
}

async function handleResponsesCreate(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    profile: ResolvedProfile;
    tokenStore: TokenStore;
    responses: ResponsesHandler;
    pinnedStore: PinnedSessionStore;
    log: JsonLogger;
    requestId: string;
  },
): Promise<void> {
  const auth = requireAuth(ctx.profile, ctx.tokenStore, req, ctx.log, ctx.requestId);
  if (!auth.ok) {
    sendJson(res, 401, auth.body);
    return;
  }
  if (!auth.pinSession && ctx.pinnedStore.has(auth.tokenId)) {
    await ctx.pinnedStore.reset(auth.tokenId);
  }

  const parsed = await parseJsonObjectBody(req, res);
  if (!parsed) {
    return;
  }
  const body = parsed as unknown as ResponsesCreateRequest;

  const controller = new AbortController();
  // For pinned requests, the per-turn timeout starts once the request leaves the per-token queue.
  const timeout = auth.pinSession
    ? null
    : setTimeout(() => controller.abort(), ctx.profile.requestTimeoutMs);
  const abortRequest = (): void => controller.abort();
  req.on("close", abortRequest);
  req.on("aborted", abortRequest);

  try {
    if (body.stream === true) {
      res.on("close", abortRequest);
      await ctx.responses.handleStream(
        body,
        {
          requestId: ctx.requestId,
          signal: controller.signal,
          tokenId: auth.tokenId,
          pinSession: auth.pinSession,
        },
        res,
      );
    } else {
      const responseObj = await ctx.responses.handle(body, {
        requestId: ctx.requestId,
        signal: controller.signal,
        tokenId: auth.tokenId,
        pinSession: auth.pinSession,
      });
      sendJson(res, 200, responseObj);
    }
    if (auth.tokenId !== "override") {
      ctx.tokenStore.touchLastUsed(auth.tokenId);
    }
  } catch (err) {
    handleStreamOrJsonError(res, err, controller, ctx.log, ctx.requestId);
  } finally {
    if (timeout !== null) {
      clearTimeout(timeout);
    }
  }
}

async function handleResponseGet(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  responseId: string,
  ctx: {
    profile: ResolvedProfile;
    tokenStore: TokenStore;
    responseStore: ResponseSessionStore;
    log: JsonLogger;
    requestId: string;
  },
): Promise<void> {
  const auth = requireAuth(ctx.profile, ctx.tokenStore, req, ctx.log, ctx.requestId);
  if (!auth.ok) {
    sendJson(res, 401, auth.body);
    return;
  }
  const found = await ctx.responseStore.getResponse(responseId, auth.tokenId);
  if (auth.tokenId !== "override") {
    ctx.tokenStore.touchLastUsed(auth.tokenId);
  }
  if (!found) {
    sendJson(
      res,
      404,
      HTTP.notFound(`Response '${responseId}' not found`, "response_id", "not_found").body,
    );
    return;
  }
  sendJson(res, 200, found);
}

async function handleResponseDelete(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  responseId: string,
  ctx: {
    profile: ResolvedProfile;
    tokenStore: TokenStore;
    responseStore: ResponseSessionStore;
    pinnedStore: PinnedSessionStore;
    log: JsonLogger;
    requestId: string;
  },
): Promise<void> {
  const auth = requireAuth(ctx.profile, ctx.tokenStore, req, ctx.log, ctx.requestId);
  if (!auth.ok) {
    sendJson(res, 401, auth.body);
    return;
  }
  const deleted = await ctx.responseStore.delete(responseId, auth.tokenId);
  if (deleted) {
    ctx.pinnedStore.clearResponseId(auth.tokenId, responseId);
  }
  if (auth.tokenId !== "override") {
    ctx.tokenStore.touchLastUsed(auth.tokenId);
  }
  if (!deleted) {
    sendJson(
      res,
      404,
      HTTP.notFound(`Response '${responseId}' not found`, "response_id", "not_found").body,
    );
    return;
  }
  sendJson(res, 200, { id: responseId, object: "response", deleted: true });
}

async function parseJsonObjectBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<Record<string, unknown> | null> {
  let rawBody: unknown;
  try {
    rawBody = JSON.parse(await readBody(req, MAX_BODY_BYTES)) as unknown;
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Invalid JSON";
    if (msg.includes("too large")) {
      sendJson(res, 413, HTTP.payloadTooLarge(msg).body);
      return null;
    }
    sendJson(res, 400, HTTP.badRequest(msg).body);
    return null;
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    sendJson(res, 400, HTTP.badRequest("Request body must be a JSON object").body);
    return null;
  }
  return rawBody as Record<string, unknown>;
}

function handleStreamOrJsonError(
  res: http.ServerResponse,
  err: unknown,
  controller: AbortController,
  log: JsonLogger,
  requestId: string,
): void {
  if (res.headersSent) {
    log.error("stream error after headers", { requestId, error: String(err) });
    return;
  }
  if (err instanceof ServerError) {
    sendJson(res, err.status, openAIError(err.message, err.type, err.code, err.param));
    return;
  }
  if (controller.signal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
    sendJson(res, 504, HTTP.timeout("Request timed out").body);
    return;
  }
  sendJson(res, 502, HTTP.apiError(err instanceof Error ? err.message : "SDK error").body);
}

function requireAuth(
  profile: ResolvedProfile,
  tokenStore: TokenStore,
  req: http.IncomingMessage,
  log: JsonLogger,
  requestId: string,
): { ok: true; tokenId: string; pinSession: boolean } | { ok: false; body: OpenAIErrorBody } {
  const bearer = parseBearerHeader(req.headers.authorization);
  const result = authenticateRequest(profile, tokenStore, bearer);
  if (!result.ok) {
    const message =
      result.reason === "expired" ? "Access token expired" : "Incorrect API key provided";
    log.warn("auth failed", { requestId, reason: result.reason });
    return { ok: false, body: HTTP.unauthorized(message).body };
  }
  return { ok: true, tokenId: result.tokenId, pinSession: result.pinSession };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(payload);
}

function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function listen(server: http.Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
}

function cryptoRandomId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function abortable<T>(promise: Promise<T>, controller: AbortController): Promise<T> {
  if (controller.signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DOMException("Aborted", "AbortError"));
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        controller.signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        controller.signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
