import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, TokenStore, timingSafeEqualHex } from "./store.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  dirs.length = 0;
});

describe("TokenStore", () => {
  it("stores hash only and finds by plain", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-tok-"));
    dirs.push(dir);
    const store = new TokenStore(dir);
    const { plain, record } = store.create("default", "test", "12m");
    expect(record.hash).toBe(hashToken(plain));
    expect(store.list()[0]?.label).toBe("test");
    const found = store.findByPlainForProfile("default", plain);
    expect(found?.id).toBe(record.id);
    const raw = fs.readFileSync(path.join(dir, "tokens.json"), "utf8");
    expect(raw.includes(plain)).toBe(false);
  });

  it("reloadFromDisk picks up tokens written by another process", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-tok-"));
    dirs.push(dir);
    const writer = new TokenStore(dir);
    const { plain, record } = writer.create("default", "cli", "12m");
    const reader = new TokenStore(dir);
    reader.reloadFromDisk();
    expect(reader.findByPlainForProfile("default", plain)?.id).toBe(record.id);
  });

  it("compares hashes in constant time", () => {
    const a = hashToken("a");
    const b = hashToken("b");
    expect(timingSafeEqualHex(a, a)).toBe(true);
    expect(timingSafeEqualHex(a, b)).toBe(false);
  });
});
