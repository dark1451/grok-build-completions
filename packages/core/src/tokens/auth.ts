import crypto from "node:crypto";
import { readTokenOverride } from "../config/load-config.js";
import type { ResolvedProfile } from "../types/profile.js";
import { isExpired } from "./expiry.js";
import { hashToken, type TokenRecord, type TokenStore, timingSafeEqualHex } from "./store.js";

export interface AuthSuccess {
  ok: true;
  tokenId: string;
  source: "override" | "store";
  pinSession: boolean;
}

export interface AuthFailure {
  ok: false;
  reason: "missing" | "invalid" | "expired";
}

export type AuthResult = AuthSuccess | AuthFailure;

export function parseBearerHeader(authorization: string | undefined): string | undefined {
  if (!authorization) {
    return undefined;
  }
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!m) {
    return undefined;
  }
  return m[1].trim();
}

export function authenticateRequest(
  profile: ResolvedProfile,
  store: TokenStore,
  bearer: string | undefined,
): AuthResult {
  const override = readTokenOverride(profile);
  if (override) {
    if (!bearer || !timingSafeEqualString(bearer, override)) {
      return { ok: false, reason: "invalid" };
    }
    return { ok: true, tokenId: "override", source: "override", pinSession: false };
  }

  if (!bearer) {
    return { ok: false, reason: "missing" };
  }

  const match = store.findByPlainForProfile(profile.name, bearer);
  if (match) {
    return {
      ok: true,
      tokenId: match.id,
      source: "store",
      pinSession: match.pinSession === true,
    };
  }

  const h = hashToken(bearer);
  const expired = store.list().find((t: TokenRecord) => {
    if (t.profile !== profile.name) {
      return false;
    }
    return timingSafeEqualHex(t.hash, h) && isExpired(t.expiresAt);
  });
  if (expired) {
    return { ok: false, reason: "expired" };
  }

  return { ok: false, reason: "invalid" };
}

function timingSafeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}
