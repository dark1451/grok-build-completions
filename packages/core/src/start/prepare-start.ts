import fs from "node:fs";
import net from "node:net";
import type { SdkAdapter } from "../adapter/types.js";
import { loadDefaultProfile, readApiKey, readTokenOverride } from "../config/load-config.js";
import { isModelAllowed } from "../config/model-allowlist.js";
import { isProcessAlive, readLock } from "../lifecycle/lock.js";
import { isLoopbackHost } from "../paths/platform-paths.js";
import { TokenStore } from "../tokens/store.js";
import type { StartOverrides } from "../types/profile.js";
export interface StartPreparation {
  profile: ReturnType<typeof loadDefaultProfile>;
  tokenStore: TokenStore;
  warnings: string[];
}

export function prepareStart(overrides: StartOverrides): StartPreparation {
  const profile = loadDefaultProfile(overrides);
  const warnings: string[] = [];

  if (!isModelAllowed(profile.model, profile.allowedModels)) {
    throw new StartError(
      `Default model "${profile.model}" is not in allowedModels (${profile.allowedModels.join(", ")}).`,
    );
  }

  const apiKey = readApiKey(profile);
  if (!apiKey) {
    throw new StartError(`${profile.apiKeyEnv} is not set. Set your Grok Build API key and retry.`);
  }

  const tokenStore = new TokenStore(profile.dataDir);
  const override = readTokenOverride(profile);
  if (!override && !tokenStore.hasUsableTokenForProfile(profile.name)) {
    throw new StartError("No usable access token. Create one with: gbc token create");
  }

  const lock = readLock(profile.dataDir, profile.name);
  if (lock && isProcessAlive(lock.pid)) {
    throw new StartError(
      `Profile ${profile.name} is already running (pid ${lock.pid}, port ${lock.port}).`,
    );
  }

  if (!isLoopbackHost(profile.host)) {
    warnings.push(
      "WARNING: Binding to a non-loopback host exposes unencrypted HTTP; access tokens travel in plaintext on the network.",
    );
  }

  fs.mkdirSync(profile.stateDir, { recursive: true });

  return { profile, tokenStore, warnings };
}

export async function assertPortAvailable(host: string, port: number): Promise<void> {
  const free = await new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
  if (!free) {
    throw new StartError(`Port ${port} on ${host} is already in use.`);
  }
}

export class StartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartError";
  }
}

export async function listModelsForCli(
  adapter: SdkAdapter,
  overrides: StartOverrides,
): Promise<string[]> {
  const profile = loadDefaultProfile(overrides);
  const key = readApiKey(profile);
  if (!key) {
    throw new StartError(`${profile.apiKeyEnv} is not set`);
  }
  const models = await adapter.listModels(key);
  return models.map((m) => m.id).filter((id) => isModelAllowed(id, profile.allowedModels));
}
