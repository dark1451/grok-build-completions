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

  it("server sees CLI create and revoke, and flushes do not undo them", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-tok-"));
    dirs.push(dir);
    const server = new TokenStore(dir);
    const first = server.create("default", "first", "12m");
    server.touchLastUsed(first.record.id);

    const cli = new TokenStore(dir);
    const second = cli.create("default", "second", "12m");
    expect(server.findByPlainForProfile("default", second.plain)?.id).toBe(second.record.id);

    expect(cli.revoke(first.record.id)).toBe(true);
    server.touchLastUsed(first.record.id);
    server.flushAllLastUsed();
    expect(server.findByPlainForProfile("default", first.plain)).toBeUndefined();
    const ids = server.list().map((t) => t.id);
    expect(ids).toContain(second.record.id);
    expect(ids).not.toContain(first.record.id);
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "tokens.json"), "utf8")) as {
      tokens: Array<{ id: string }>;
    };
    expect(onDisk.tokens.map((t) => t.id)).toEqual([second.record.id]);
  });

  it("rotated token value from another process replaces the old one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-tok-"));
    dirs.push(dir);
    const server = new TokenStore(dir);
    const original = server.create("default", "rotate", "12m");
    const cli = new TokenStore(dir);
    const rotated = cli.rotate(original.record.id);
    expect(rotated).toBeDefined();
    expect(server.findByPlainForProfile("default", original.plain)).toBeUndefined();
    expect(server.findByPlainForProfile("default", rotated?.plain ?? "")?.id).toBe(
      original.record.id,
    );
  });
  it("persists pinSession on create and toggles via update across processes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-tok-"));
    dirs.push(dir);
    const server = new TokenStore(dir);
    const created = server.create("default", "pinned", "12m", { pinSession: true });
    expect(created.record.pinSession).toBe(true);
    expect(server.findByPlainForProfile("default", created.plain)?.pinSession).toBe(true);

    const cli = new TokenStore(dir);
    const disabled = cli.update(created.record.id, { pinSession: false });
    expect(disabled?.pinSession).toBeUndefined();
    expect(server.findByPlainForProfile("default", created.plain)?.pinSession).toBeUndefined();

    const enabled = cli.update(created.record.id, { pinSession: true });
    expect(enabled?.pinSession).toBe(true);
    expect(server.findByPlainForProfile("default", created.plain)?.pinSession).toBe(true);
    expect(cli.update("nonexistent", { pinSession: true })).toBeUndefined();
  });

  it("compares hashes in constant time", () => {
    const a = hashToken("a");
    const b = hashToken("b");
    expect(timingSafeEqualHex(a, a)).toBe(true);
    expect(timingSafeEqualHex(a, b)).toBe(false);
  });
});
