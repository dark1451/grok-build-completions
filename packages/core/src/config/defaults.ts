import path from "node:path";
import { resolveContentLogPath } from "../logger/content-logger.js";
import { defaultStateDir, getDataDir, getDefaultConfigPath } from "../paths/platform-paths.js";
import type { AppConfigFile, ProfileConfig, ResolvedProfile } from "../types/profile.js";

export const BUILTIN_DEFAULT_PROFILE = "default";

export const DEFAULT_PINNED_SESSION_TTL_MS = 30 * 60 * 1000;

export const DEFAULT_PROFILE_VALUES: Required<
  Pick<
    ProfileConfig,
    | "host"
    | "port"
    | "model"
    | "logLevel"
    | "apiKeyEnv"
    | "runtime"
    | "requestTimeoutMs"
    | "modelsTimeoutMs"
    | "maxRepairRetries"
    | "maxConcurrent"
    | "poolSize"
    | "pinnedSessionTtlMs"
    | "tokenDefaultExpiry"
  >
> = {
  host: "127.0.0.1",
  port: 47831,
  model: "grok-4.7",
  logLevel: "info",
  apiKeyEnv: "GROK_BUILD_API_KEY",
  runtime: "local",
  requestTimeoutMs: 80_000,
  modelsTimeoutMs: 6_000,
  maxRepairRetries: 1,
  maxConcurrent: 2,
  poolSize: 0,
  pinnedSessionTtlMs: DEFAULT_PINNED_SESSION_TTL_MS,
  tokenDefaultExpiry: "12m",
};

export function defaultConfigFile(): AppConfigFile {
  return {
    defaultProfile: BUILTIN_DEFAULT_PROFILE,
    profiles: {
      [BUILTIN_DEFAULT_PROFILE]: {
        host: DEFAULT_PROFILE_VALUES.host,
        port: DEFAULT_PROFILE_VALUES.port,
        model: DEFAULT_PROFILE_VALUES.model,
        logLevel: DEFAULT_PROFILE_VALUES.logLevel,
      },
    },
  };
}

export function resolveProfile(
  profileName: string,
  raw: ProfileConfig | undefined,
  options: { configPath?: string; dataDir?: string },
): ResolvedProfile {
  const dataDir = options.dataDir ?? getDataDir();
  const configPath = options.configPath ?? getDefaultConfigPath();
  const p = raw ?? {};
  const stateDir = p.stateDir ? path.resolve(p.stateDir) : defaultStateDir(dataDir, profileName);

  return {
    name: profileName,
    host: p.host ?? DEFAULT_PROFILE_VALUES.host,
    port: p.port ?? DEFAULT_PROFILE_VALUES.port,
    model: p.model ?? DEFAULT_PROFILE_VALUES.model,
    logLevel: p.logLevel ?? DEFAULT_PROFILE_VALUES.logLevel,
    logContentPath: resolveContentLogPath(p.logContent, stateDir),
    apiKeyEnv: p.apiKeyEnv ?? DEFAULT_PROFILE_VALUES.apiKeyEnv,
    tokenEnv: profileName === BUILTIN_DEFAULT_PROFILE ? (p.tokenEnv ?? "GBC_TOKEN") : p.tokenEnv,
    runtime: p.runtime ?? DEFAULT_PROFILE_VALUES.runtime,
    modelMap: p.modelMap ?? {},
    allowedModels: p.allowedModels ?? [],
    requestTimeoutMs: p.requestTimeoutMs ?? DEFAULT_PROFILE_VALUES.requestTimeoutMs,
    modelsTimeoutMs: p.modelsTimeoutMs ?? DEFAULT_PROFILE_VALUES.modelsTimeoutMs,
    maxRepairRetries: p.maxRepairRetries ?? DEFAULT_PROFILE_VALUES.maxRepairRetries,
    maxConcurrent: p.maxConcurrent ?? DEFAULT_PROFILE_VALUES.maxConcurrent,
    poolSize: p.poolSize ?? DEFAULT_PROFILE_VALUES.poolSize,
    pinnedSessionTtlMs: p.pinnedSessionTtlMs ?? DEFAULT_PROFILE_VALUES.pinnedSessionTtlMs,
    tokenDefaultExpiry: p.tokenDefaultExpiry ?? DEFAULT_PROFILE_VALUES.tokenDefaultExpiry,
    stateDir,
    configPath,
    dataDir,
  };
}
