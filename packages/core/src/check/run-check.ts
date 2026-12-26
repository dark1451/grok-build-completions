import net from "node:net";
import type { SdkAdapter } from "../adapter/types.js";
import { loadDefaultProfile, readApiKey, readTokenOverride } from "../config/load-config.js";
import { isProcessAlive, readLock } from "../lifecycle/lock.js";
import { isLoopbackHost } from "../paths/platform-paths.js";
import { TokenStore } from "../tokens/store.js";
import type { StartOverrides } from "../types/profile.js";
export interface CheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export interface CheckResult {
  ok: boolean;
  items: CheckItem[];
}

export async function runCheck(
  overrides: StartOverrides,
  adapter: SdkAdapter,
): Promise<CheckResult> {
  const profile = loadDefaultProfile(overrides);
  const items: CheckItem[] = [];

  const key = readApiKey(profile);
  items.push({
    name: "GROK_BUILD_API_KEY",
    ok: Boolean(key),
    detail: key ? "set" : `${profile.apiKeyEnv} is missing or empty`,
  });

  const tokenStore = new TokenStore(profile.dataDir);
  const override = readTokenOverride(profile);
  const hasToken = Boolean(override) || tokenStore.hasUsableTokenForProfile(profile.name);
  items.push({
    name: "access token",
    ok: hasToken,
    detail: hasToken ? "usable token available" : "run: gbc token create",
  });

  const lock = readLock(profile.dataDir, profile.name);
  if (lock && isProcessAlive(lock.pid)) {
    items.push({
      name: "server lock",
      ok: true,
      detail: `profile ${profile.name} running (pid ${lock.pid}, port ${lock.port})`,
    });
  } else if (lock) {
    items.push({
      name: "server lock",
      ok: true,
      detail: "stale lock file (process not running)",
    });
  } else {
    items.push({ name: "server lock", ok: true, detail: "not running" });
  }

  const portFree = await isPortFree(profile.host, profile.port);
  const serverOnPort =
    Boolean(lock && isProcessAlive(lock.pid) && lock.port === profile.port) && !portFree;
  const portOk = portFree || serverOnPort;
  items.push({
    name: "port",
    ok: portOk,
    detail: portFree
      ? `${profile.host}:${profile.port} available`
      : serverOnPort
        ? `${profile.host}:${profile.port} in use by this profile (pid ${lock?.pid})`
        : `port ${profile.port} in use`,
  });

  if (key) {
    try {
      const models = await adapter.listModels(key);
      items.push({
        name: "SDK models",
        ok: models.length > 0,
        detail: `${models.length} models`,
      });
    } catch (e) {
      items.push({
        name: "SDK models",
        ok: false,
        detail: e instanceof Error ? e.message : "failed to list models",
      });
    }
  } else {
    items.push({ name: "SDK models", ok: false, detail: "skipped (no API key)" });
  }

  if (!isLoopbackHost(profile.host)) {
    items.push({
      name: "host",
      ok: true,
      detail: `non-loopback host ${profile.host} (HTTP, token visible on network)`,
    });
  }

  const ok = items.every((i) => i.ok);
  return { ok, items };
}

function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, host, () => {
      srv.close(() => resolve(true));
    });
  });
}
