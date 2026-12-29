import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveContentLogPath } from "../logger/content-logger.js";
import { ensureDataDir, getDataDir, getDefaultConfigPath } from "../paths/platform-paths.js";
import type { AppConfigFile, ResolvedProfile, StartOverrides } from "../types/profile.js";
import { BUILTIN_DEFAULT_PROFILE, defaultConfigFile, resolveProfile } from "./defaults.js";

const profileSchema = z
  .object({
    host: z.string().optional(),
    port: z.number().int().positive().optional(),
    model: z.string().optional(),
    logLevel: z.enum(["debug", "info", "warn", "error"]).optional(),
    logContent: z.union([z.boolean(), z.string().min(1)]).optional(),
    apiKeyEnv: z.string().optional(),
    tokenEnv: z.string().optional(),
    runtime: z.enum(["local", "cloud"]).optional(),
    modelMap: z
      .record(
        z.string(),
        z.object({ id: z.string(), params: z.record(z.string(), z.unknown()).optional() }),
      )
      .optional(),
    requestTimeoutMs: z.number().int().positive().optional(),
    modelsTimeoutMs: z.number().int().positive().optional(),
    maxRepairRetries: z.number().int().min(0).optional(),
    maxConcurrent: z.number().int().positive().optional(),
    poolSize: z.number().int().min(0).optional(),
    pinnedSessionTtlMs: z.number().int().positive().optional(),
    tokenDefaultExpiry: z.enum(["3m", "6m", "12m", "never"]).optional(),
    stateDir: z.string().optional(),
    allowedModels: z.array(z.string().min(1)).optional(),
  })
  .strict();

const configSchema = z
  .object({
    defaultProfile: z.string().min(1),
    profiles: z.record(z.string(), profileSchema),
  })
  .strict();

export function loadConfigFile(configPath: string): AppConfigFile {
  if (!fs.existsSync(configPath)) {
    const dataDir = path.dirname(configPath);
    ensureDataDir(dataDir);
    const defaults = defaultConfigFile();
    fs.writeFileSync(configPath, `${JSON.stringify(defaults, null, 2)}\n`, "utf8");
    return defaults;
  }
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
  return configSchema.parse(raw);
}

export function loadDefaultProfile(overrides: StartOverrides = {}): ResolvedProfile {
  const configPath = overrides.configPath ?? getDefaultConfigPath();
  const dataDir = overrides.configPath
    ? path.dirname(path.resolve(overrides.configPath))
    : getDataDir();
  ensureDataDir(dataDir);
  const file = loadConfigFile(configPath);
  const profileName = file.defaultProfile || BUILTIN_DEFAULT_PROFILE;
  const base = resolveProfile(profileName, file.profiles[profileName], { configPath, dataDir });

  return {
    ...base,
    host: overrides.host ?? base.host,
    port: overrides.port ?? base.port,
    model: overrides.model ?? base.model,
    logLevel: overrides.logLevel ?? base.logLevel,
    logContentPath:
      overrides.logContent !== undefined
        ? resolveContentLogPath(overrides.logContent, base.stateDir)
        : base.logContentPath,
    allowedModels: overrides.allowedModels ?? base.allowedModels,
  };
}

export function readApiKey(profile: ResolvedProfile): string | undefined {
  const value = process.env[profile.apiKeyEnv];
  if (value === undefined || value === "") {
    return undefined;
  }
  return value;
}

export function readTokenOverride(profile: ResolvedProfile): string | undefined {
  const envName = profile.tokenEnv;
  if (!envName) {
    return undefined;
  }
  const value = process.env[envName];
  if (!value) {
    return undefined;
  }
  return value;
}
