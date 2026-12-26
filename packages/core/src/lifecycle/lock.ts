import fs from "node:fs";
import { getLockPath, getRunDir } from "../paths/platform-paths.js";

export interface LockInfo {
  pid: number;
  port: number;
  profile: string;
}

export function readLock(dataDir: string, profile: string): LockInfo | null {
  const path = getLockPath(dataDir, profile);
  if (!fs.existsSync(path)) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path, "utf8")) as LockInfo;
    if (typeof raw.pid === "number" && typeof raw.port === "number") {
      return { ...raw, profile };
    }
  } catch {
    return null;
  }
  return null;
}

export function writeLock(dataDir: string, profile: string, port: number): void {
  fs.mkdirSync(getRunDir(dataDir), { recursive: true });
  const info: LockInfo = { pid: process.pid, port, profile };
  fs.writeFileSync(getLockPath(dataDir, profile), `${JSON.stringify(info, null, 2)}\n`, "utf8");
}

export function removeLock(dataDir: string, profile: string): void {
  const path = getLockPath(dataDir, profile);
  if (fs.existsSync(path)) {
    fs.unlinkSync(path);
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
