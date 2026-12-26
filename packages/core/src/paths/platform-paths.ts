import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const APP_DIR_NAME = "grok-build-completions";

export function getDefaultConfigPath(): string {
  return path.join(getDataDir(), "config.json");
}

export function getDataDir(): string {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      return path.join(appData, APP_DIR_NAME);
    }
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), ".config", APP_DIR_NAME);
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) {
    return path.join(xdg, APP_DIR_NAME);
  }
  return path.join(os.homedir(), ".config", APP_DIR_NAME);
}

export function ensureDataDir(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dataDir, 0o700);
    } catch {
      // best effort
    }
  }
}

export function getTokenStorePath(dataDir: string): string {
  return path.join(dataDir, "tokens.json");
}

export function getRunDir(dataDir: string): string {
  return path.join(dataDir, "run");
}

export function getLockPath(dataDir: string, profile: string): string {
  return path.join(getRunDir(dataDir), `${profile}.lock`);
}

export function defaultStateDir(dataDir: string, profile: string): string {
  return path.join(dataDir, "state", profile);
}

export function getCursorProjectsDir(): string {
  return path.join(os.homedir(), ".cursor", "projects");
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}
