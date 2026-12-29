import { type ChildProcess, execSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// CI runs tests before build, so build the bundled CLI (and core) when dist is missing.
beforeAll(() => {
  const coreDist = fileURLToPath(new URL("../../../packages/core/dist/index.js", import.meta.url));
  if (!fs.existsSync(cliPath) || !fs.existsSync(coreDist)) {
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    execSync("pnpm build", { cwd: repoRoot, stdio: "ignore" });
  }
}, 120000);
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const c of children) {
    if (c.exitCode === null) c.kill();
  }
  children.length = 0;
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  dirs.length = 0;
});

function tempConfig(profile: Record<string, unknown>): { dir: string; configPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gbc-cli-"));
  dirs.push(dir);
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({ defaultProfile: "default", profiles: { default: profile } }),
  );
  return { dir, configPath };
}

function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, GROK_BUILD_API_KEY: "test-key" },
    });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString();
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString();
    });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("gbc token create", () => {
  it("rejects an invalid --expires value without creating a token", async () => {
    const { dir, configPath } = tempConfig({ port: 47831 });
    const res = await runCli(["token", "create", "--expires", "1y", "--config", configPath]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Invalid --expires value: 1y");
    const storePath = path.join(dir, "tokens.json");
    const count = fs.existsSync(storePath)
      ? (JSON.parse(fs.readFileSync(storePath, "utf8")) as { tokens: unknown[] }).tokens.length
      : 0;
    expect(count).toBe(0);
  });

  it("uses tokenDefaultExpiry from the profile when --expires is omitted", async () => {
    const { configPath } = tempConfig({ port: 47831, tokenDefaultExpiry: "never" });
    const res = await runCli(["token", "create", "--config", configPath]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Expires: never");
  });

  it("still defaults to 12m when the profile does not set tokenDefaultExpiry", async () => {
    const { configPath } = tempConfig({ port: 47831 });
    const res = await runCli(["token", "create", "--config", configPath]);
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain("Expires: never");
    const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith("Expires: ")) ?? "";
    const expires = Date.parse(line.slice("Expires: ".length));
    const months = (expires - Date.now()) / (1000 * 60 * 60 * 24 * 30);
    expect(months).toBeGreaterThan(11);
    expect(months).toBeLessThan(13);
  });
});

describe("gbc start --allowed-models", () => {
  it("refuses to start when the default model is not in the config allowedModels", async () => {
    const { configPath } = tempConfig({
      port: 47831,
      model: "grok-4.7",
      allowedModels: ["composer-*"],
    });
    await runCli(["token", "create", "--config", configPath]);
    const res = await runCli(["start", "--config", configPath]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Default model "grok-4.7" is not in allowedModels (composer-*)');
  });

  it("lets --allowed-models override the config list", async () => {
    const { configPath } = tempConfig({
      port: 47831,
      model: "grok-4.7",
      allowedModels: ["grok-*"],
    });
    await runCli(["token", "create", "--config", configPath]);
    const res = await runCli(["start", "--config", configPath, "--allowed-models", "composer-*"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Default model "grok-4.7" is not in allowedModels (composer-*)');
  });

  it("rejects a malformed --allowed-models value instead of allowing all", async () => {
    const { configPath } = tempConfig({
      port: 47831,
      model: "grok-4.7",
      allowedModels: ["grok-*"],
    });
    await runCli(["token", "create", "--config", configPath]);
    for (const value of [",", " , ", "   "]) {
      const res = await runCli(["start", "--config", configPath, "--allowed-models", value]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("Invalid --allowed-models value");
    }
  });
});

describe("gbc token pin-session and session reset", () => {
  it("creates a pinned token and toggles pin-session with token update", async () => {
    const { configPath } = tempConfig({ port: 47831 });
    const created = await runCli([
      "token",
      "create",
      "--label",
      "client-a",
      "--pin-session",
      "--config",
      configPath,
    ]);
    expect(created.code).toBe(0);
    expect(created.stdout).toContain("Pin session: on");
    const idLine = created.stdout.split(/\r?\n/).find((l) => l.startsWith("Token id: ")) ?? "";
    const tokenId = idLine.slice("Token id: ".length).trim();
    expect(tokenId.length).toBeGreaterThan(0);

    const list1 = await runCli(["token", "list", "--config", configPath]);
    expect(list1.code).toBe(0);
    expect(list1.stdout).toContain(`${tokenId}\t`);
    expect(list1.stdout).toContain("\tpinned");

    const updOff = await runCli([
      "token",
      "update",
      tokenId,
      "--no-pin-session",
      "--config",
      configPath,
    ]);
    expect(updOff.code).toBe(0);
    expect(updOff.stdout).toContain("pin-session=off");

    const list2 = await runCli(["token", "list", "--config", configPath]);
    expect(list2.code).toBe(0);
    expect(list2.stdout).not.toContain("\tpinned");

    const updOn = await runCli([
      "token",
      "update",
      tokenId,
      "--pin-session",
      "--config",
      configPath,
    ]);
    expect(updOn.code).toBe(0);
    expect(updOn.stdout).toContain("pin-session=on");

    // Reject update without flag
    const updMissing = await runCli(["token", "update", tokenId, "--config", configPath]);
    expect(updMissing.code).toBe(1);
    expect(updMissing.stderr).toContain("Specify --pin-session or --no-pin-session");
  });

  it("handles gbc session reset cleanly when no server is running", async () => {
    const { configPath } = tempConfig({ port: 47831 });
    const res = await runCli(["session", "reset", "--config", configPath]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("No running gbc server found");
  });
});
