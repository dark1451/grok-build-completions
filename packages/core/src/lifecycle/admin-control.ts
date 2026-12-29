import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { isProcessAlive } from "./lock.js";

export const ADMIN_SECRET_HEADER = "x-gbc-admin-secret";
const CONTROL_FILE = "admin-control.json";

export interface AdminControlInfo {
  pid: number;
  host: string;
  port: number;
  secret: string;
}

export function generateAdminSecret(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function getAdminControlPath(stateDir: string): string {
  return path.join(stateDir, CONTROL_FILE);
}

export function writeAdminControl(
  stateDir: string,
  info: Omit<AdminControlInfo, "pid"> & { pid?: number },
): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const filePath = getAdminControlPath(stateDir);
  const payload: AdminControlInfo = {
    pid: info.pid ?? process.pid,
    host: info.host,
    port: info.port,
    secret: info.secret,
  };
  const tmp = path.join(stateDir, `.admin-control.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // best effort
    }
  }
}

export function readAdminControl(stateDir: string): AdminControlInfo | null {
  const filePath = getAdminControlPath(stateDir);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<AdminControlInfo>;
    if (
      typeof raw.pid === "number" &&
      typeof raw.host === "string" &&
      typeof raw.port === "number" &&
      typeof raw.secret === "string" &&
      raw.secret.length > 0
    ) {
      return raw as AdminControlInfo;
    }
  } catch {
    return null;
  }
  return null;
}

export function removeAdminControl(stateDir: string): void {
  const filePath = getAdminControlPath(stateDir);
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // best effort
  }
}

export function verifyAdminSecret(
  expected: string | undefined,
  provided: string | undefined,
): boolean {
  if (!expected || !provided) {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export interface SessionResetResponse {
  serverRunning: boolean;
  reset: number;
}

function connectHostFor(bindHost: string): string {
  if (bindHost === "0.0.0.0") {
    return "127.0.0.1";
  }
  if (bindHost === "::") {
    return "::1";
  }
  return bindHost;
}

export async function requestSessionReset(
  stateDir: string,
  tokenId?: string,
  timeoutMs = 90_000,
): Promise<SessionResetResponse> {
  const info = readAdminControl(stateDir);
  if (!info || !isProcessAlive(info.pid)) {
    return { serverRunning: false, reset: 0 };
  }
  const body = JSON.stringify(tokenId ? { tokenId } : {});
  const host = connectHostFor(info.host);

  return new Promise<SessionResetResponse>((resolve, reject) => {
    const req = http.request(
      {
        host,
        port: info.port,
        path: "/_gbc/sessions/reset",
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          [ADMIN_SECRET_HEADER]: info.secret,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== 200) {
            reject(new Error(`Server returned HTTP ${res.statusCode}: ${text}`));
            return;
          }
          try {
            const parsed = JSON.parse(text) as { reset?: number };
            resolve({ serverRunning: true, reset: parsed.reset ?? 0 });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Timed out contacting gbc server"));
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT") {
        resolve({ serverRunning: false, reset: 0 });
        return;
      }
      reject(err);
    });
    req.write(body);
    req.end();
  });
}
