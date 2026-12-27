import http from "node:http";
import type { AddressInfo } from "node:net";
import type { SdkAdapter } from "../adapter/types.js";
import { readApiKey } from "../config/load-config.js";
import { isModelAllowed } from "../config/model-allowlist.js";
import { ContentLogger } from "../logger/content-logger.js";
import { JsonLogger } from "../logger/json-logger.js";
import { HTTP, type OpenAIErrorBody } from "../openai/errors.js";
import { authenticateRequest, parseBearerHeader } from "../tokens/auth.js";
import type { TokenStore } from "../tokens/store.js";
import type { ResolvedProfile } from "../types/profile.js";
import { type ChatCompletionRequest, ChatHandler, ServerError } from "./chat-handler.js";
import { ModelsCache } from "./models-cache.js";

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
  const chat = new ChatHandler(profile, adapter, apiKey, log, contentLog);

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
      if (req.method === "GET" && url.pathname === "/v1/models") {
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
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        await handleChat(req, res, { profile, tokenStore, chat, log, requestId });
        return;
      }
      sendJson(res, 404, HTTP.notFound("Not found").body);
    } catch (err) {
      if (err instanceof ServerError) {
        sendJson(res, err.status, openAIErr(err.type, err.message));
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
    close: () =>
      new Promise((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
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
    let models = ctx.modelsCache.get();
    if (!models) {
      models = await abortable(ctx.adapter.listModels(ctx.apiKey, controller.signal), controller);
      controller.signal.throwIfAborted();
      ctx.modelsCache.set(models);
    }
    const allowed = models.filter((m) => isModelAllowed(m.id, ctx.profile.allowedModels));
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

async function handleChat(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    profile: ResolvedProfile;
    tokenStore: TokenStore;
    chat: ChatHandler;
    log: JsonLogger;
    requestId: string;
  },
): Promise<void> {
  const auth = requireAuth(ctx.profile, ctx.tokenStore, req, ctx.log, ctx.requestId);
  if (!auth.ok) {
    sendJson(res, 401, auth.body);
    return;
  }

  let body: ChatCompletionRequest;
  try {
    body = JSON.parse(await readBody(req, MAX_BODY_BYTES)) as ChatCompletionRequest;
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Invalid JSON";
    if (msg.includes("too large")) {
      sendJson(res, 413, HTTP.payloadTooLarge(msg).body);
      return;
    }
    sendJson(res, 400, HTTP.badRequest(msg).body);
    return;
  }

  if (!Array.isArray(body.messages)) {
    sendJson(res, 400, HTTP.badRequest("messages is required").body);
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ctx.profile.requestTimeoutMs);
  const abortRequest = (): void => controller.abort();
  req.on("close", abortRequest);
  req.on("aborted", abortRequest);

  try {
    if (body.stream === true) {
      res.on("close", abortRequest);
      await ctx.chat.handleStream(
        body,
        { requestId: ctx.requestId, signal: controller.signal },
        res,
      );
    } else {
      const completion = await ctx.chat.handle(body, {
        requestId: ctx.requestId,
        signal: controller.signal,
      });
      sendJson(res, 200, completion);
    }
    if (auth.tokenId !== "override") {
      ctx.tokenStore.touchLastUsed(auth.tokenId);
    }
  } catch (err) {
    if (res.headersSent) {
      ctx.log.error("stream error after headers", { requestId: ctx.requestId, error: String(err) });
      return;
    }
    if (err instanceof ServerError) {
      sendJson(res, err.status, openAIErr(err.type, err.message));
      return;
    }
    if (controller.signal.aborted) {
      sendJson(res, 504, HTTP.timeout("Request timed out").body);
      return;
    }
    sendJson(res, 502, HTTP.apiError(err instanceof Error ? err.message : "SDK error").body);
  } finally {
    clearTimeout(timeout);
  }
}

function requireAuth(
  profile: ResolvedProfile,
  tokenStore: TokenStore,
  req: http.IncomingMessage,
  log: JsonLogger,
  requestId: string,
): { ok: true; tokenId: string } | { ok: false; body: OpenAIErrorBody } {
  const bearer = parseBearerHeader(req.headers.authorization);
  const result = authenticateRequest(profile, tokenStore, bearer);
  if (!result.ok) {
    const message =
      result.reason === "expired" ? "Access token expired" : "Incorrect API key provided";
    log.warn("auth failed", { requestId, reason: result.reason });
    return { ok: false, body: HTTP.unauthorized(message).body };
  }
  return { ok: true, tokenId: result.tokenId };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(payload);
}

function openAIErr(type: string, message: string): OpenAIErrorBody {
  return {
    error: {
      message,
      type,
      param: null,
      code: null,
    },
  };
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
