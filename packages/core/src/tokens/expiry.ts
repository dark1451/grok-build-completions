import type { TokenExpiryOption } from "../types/profile.js";

export function expiryToDate(option: TokenExpiryOption, from = new Date()): Date | null {
  if (option === "never") {
    return null;
  }
  const d = new Date(from);
  if (option === "3m") {
    d.setMonth(d.getMonth() + 3);
  } else if (option === "6m") {
    d.setMonth(d.getMonth() + 6);
  } else if (option === "12m") {
    d.setMonth(d.getMonth() + 12);
  }
  return d;
}

export function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) {
    return false;
  }
  return Date.now() > Date.parse(expiresAt);
}
