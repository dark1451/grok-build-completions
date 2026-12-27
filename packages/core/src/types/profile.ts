export type LogLevel = "debug" | "info" | "warn" | "error";

export type TokenExpiryOption = "3m" | "6m" | "12m" | "never";

export interface ProfileConfig {
  host?: string;
  port?: number;
  model?: string;
  logLevel?: LogLevel;
  apiKeyEnv?: string;
  tokenEnv?: string;
  runtime?: "local" | "cloud";
  modelMap?: Record<string, ModelMapEntry>;
  allowedModels?: string[];
  requestTimeoutMs?: number;
  modelsTimeoutMs?: number;
  maxRepairRetries?: number;
  maxConcurrent?: number;
  poolSize?: number;
  tokenDefaultExpiry?: TokenExpiryOption;
  stateDir?: string;
}

export interface ModelMapEntry {
  id: string;
  params?: Record<string, unknown>;
}

export interface AppConfigFile {
  defaultProfile: string;
  profiles: Record<string, ProfileConfig>;
}

export interface ResolvedProfile {
  name: string;
  host: string;
  port: number;
  model: string;
  logLevel: LogLevel;
  apiKeyEnv: string;
  tokenEnv: string | undefined;
  runtime: "local" | "cloud";
  modelMap: Record<string, ModelMapEntry>;
  /** Empty means every model is allowed. */
  allowedModels: string[];
  requestTimeoutMs: number;
  modelsTimeoutMs: number;
  maxRepairRetries: number;
  maxConcurrent: number;
  poolSize: number;
  tokenDefaultExpiry: TokenExpiryOption;
  stateDir: string;
  configPath: string;
  dataDir: string;
}

export interface StartOverrides {
  host?: string;
  port?: number;
  model?: string;
  logLevel?: LogLevel;
  configPath?: string;
  allowedModels?: string[];
}
