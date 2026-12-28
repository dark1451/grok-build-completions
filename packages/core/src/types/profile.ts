export type LogLevel = "debug" | "info" | "warn" | "error";

export type TokenExpiryOption = "3m" | "6m" | "12m" | "never";

export interface ProfileConfig {
  host?: string;
  port?: number;
  model?: string;
  logLevel?: LogLevel;
  /**
   * Opt-in request/response content log. `false`/omitted = off,
   * `true` = `<stateDir>/request-content.jsonl`, string = file path.
   */
  logContent?: boolean | string;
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
  /**
   * Load ambient settings (rules, skills, plugins) from the host machine into
   * each completion. Default false.
   */
  includeHostSettings?: boolean;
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
  /** Absolute path of the content log file, or null when content logging is off. */
  logContentPath: string | null;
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
  /** Load ambient host settings into each completion. Default false. */
  includeHostSettings: boolean;
  configPath: string;
  dataDir: string;
}

export interface StartOverrides {
  host?: string;
  port?: number;
  model?: string;
  logLevel?: LogLevel;
  /** `true` = default file in the state dir, string = file path. */
  logContent?: boolean | string;
  configPath?: string;
  allowedModels?: string[];
}
