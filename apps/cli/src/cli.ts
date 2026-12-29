import { createRequire } from "node:module";
import {
  assertPortAvailable,
  CursorSdkAdapter,
  createHttpServer,
  createProfileContext,
  generateAdminSecret,
  isTokenExpiryOption,
  listModelsForCli,
  prepareStart,
  removeAdminControl,
  removeLock,
  requestSessionReset,
  runCheck,
  StartError,
  type StartOverrides,
  type TokenExpiryOption,
  writeAdminControl,
  writeLock,
} from "@gbc/core";
import { Command } from "commander";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

const adapter = new CursorSdkAdapter();

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("gbc")
    .description("Grok Build OpenAI-compatible completions proxy")
    .version(pkg.version);

  program
    .command("start")
    .description("Run the HTTP server in the foreground")
    .option("--host <address>")
    .option("--port <port>")
    .option("--model <model>")
    .option("--log-level <level>")
    .option(
      "--log-content [file]",
      "Write request/response content to a JSONL file (default: <stateDir>/request-content.jsonl)",
    )
    .option("--config <path>")
    .option(
      "--allowed-models <list>",
      "comma-separated model ids or *-globs to allow (empty allows all)",
    )
    .action(async (opts) => {
      let allowedModels: string[] | undefined;
      if (opts.allowedModels !== undefined) {
        const raw = String(opts.allowedModels);
        allowedModels = raw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        // Only an explicitly empty value clears the list; a value like "," must not silently allow all.
        if (allowedModels.length === 0 && raw !== "") {
          console.error(
            `Invalid --allowed-models value: ${JSON.stringify(raw)} (use a comma-separated list, or "" to allow all)`,
          );
          process.exit(1);
        }
      }
      const overrides: StartOverrides = {
        host: opts.host,
        port: opts.port ? Number(opts.port) : undefined,
        model: opts.model,
        logLevel: opts.logLevel,
        logContent:
          opts.logContent === undefined
            ? undefined
            : opts.logContent === true
              ? true
              : String(opts.logContent),
        configPath: opts.config,
        allowedModels,
      };
      try {
        const prep = prepareStart(overrides);
        for (const w of prep.warnings) {
          console.warn(w);
        }
        await assertPortAvailable(prep.profile.host, prep.profile.port);
        const adminSecret = generateAdminSecret();
        const server = await createHttpServer({
          profile: prep.profile,
          adapter,
          tokenStore: prep.tokenStore,
          adminSecret,
        });
        writeLock(prep.profile.dataDir, prep.profile.name, server.port);
        writeAdminControl(prep.profile.stateDir, {
          host: prep.profile.host,
          port: server.port,
          secret: adminSecret,
        });
        console.log(
          `gbc listening on http://${prep.profile.host}:${server.port}/v1 (profile ${prep.profile.name})`,
        );

        let shuttingDown = false;
        const shutdown = async () => {
          if (shuttingDown) {
            return;
          }
          shuttingDown = true;
          prep.tokenStore.flushAllLastUsed();
          server.server.closeAllConnections?.();
          await server.close().catch(() => undefined);
          removeAdminControl(prep.profile.stateDir);
          removeLock(prep.profile.dataDir, prep.profile.name);
          process.exit(0);
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
        if (process.platform === "win32") {
          process.on("SIGBREAK", shutdown);
        }
      } catch (e) {
        if (e instanceof StartError) {
          console.error(e.message);
          process.exit(1);
        }
        throw e;
      }
    });

  program
    .command("check")
    .description("Verify API key, SDK, port, and access tokens")
    .option("--config <path>")
    .action(async (opts) => {
      const result = await runCheck({ configPath: opts.config }, adapter);
      for (const item of result.items) {
        console.log(`${item.ok ? "ok" : "FAIL"}  ${item.name}: ${item.detail}`);
      }
      process.exit(result.ok ? 0 : 1);
    });

  program
    .command("models")
    .description("List models available to your API key")
    .option("--config <path>")
    .action(async (opts) => {
      try {
        const ids = await listModelsForCli(adapter, { configPath: opts.config });
        for (const id of ids) {
          console.log(id);
        }
      } catch (e) {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
      }
    });

  const token = program.command("token").description("Manage access tokens");

  token
    .command("create")
    .description("Create an access token (shown once)")
    .option("--label <name>")
    .option("--expires <when>", "3m|6m|12m|never")
    .option("--pin-session", "Pin requests using this token to one long-lived SDK session")
    .option("--config <path>")
    .action((opts) => {
      const { profile, tokenStore } = createProfileContext({ configPath: opts.config });
      const expiryRaw = (opts.expires ?? profile.tokenDefaultExpiry) as string;
      if (!isTokenExpiryOption(expiryRaw)) {
        console.error(`Invalid --expires value: ${expiryRaw} (use 3m, 6m, 12m, or never)`);
        process.exit(1);
      }
      const expiry: TokenExpiryOption = expiryRaw;
      const { plain, record } = tokenStore.create(profile.name, opts.label ?? null, expiry, {
        pinSession: Boolean(opts.pinSession),
      });
      console.log(`Token id: ${record.id}`);
      console.log(`Expires: ${record.expiresAt ?? "never"}`);
      console.log(`Pin session: ${record.pinSession ? "on" : "off"}`);
      console.log("Copy this token now (shown once):");
      console.log(plain);
    });

  token
    .command("update <id>")
    .description("Update options on an existing token")
    .option("--pin-session", "Enable pinned session for this token")
    .option("--no-pin-session", "Disable pinned session for this token")
    .option("--config <path>")
    .action(async (id: string, opts: { pinSession?: boolean; config?: string }, cmd: Command) => {
      const source = cmd.getOptionValueSource("pinSession");
      if (source !== "cli") {
        console.error("Specify --pin-session or --no-pin-session");
        process.exit(1);
      }
      const { profile, tokenStore } = createProfileContext({ configPath: opts.config });
      const updated = tokenStore.update(id, { pinSession: Boolean(opts.pinSession) });
      if (!updated) {
        console.error("Token not found");
        process.exit(1);
      }
      if (!updated.pinSession) {
        await requestSessionReset(
          profile.stateDir,
          id,
          Math.max(profile.requestTimeoutMs + 5_000, 10_000),
        ).catch(() => undefined);
      }
      console.log(`Updated token ${updated.id}: pin-session=${updated.pinSession ? "on" : "off"}`);
    });

  token
    .command("list")
    .alias("status")
    .description("List token metadata (no secret values)")
    .option("--config <path>")
    .action((opts) => {
      const { tokenStore } = createProfileContext({ configPath: opts.config });
      for (const t of tokenStore.list()) {
        console.log(
          `${t.id}\t${t.profile}\t${t.label ?? "-"}\t${t.createdAt}\t${t.expiresAt ?? "never"}\t${t.lastUsedAt ?? "-"}\t${t.pinSession ? "pinned" : "-"}`,
        );
      }
    });

  token
    .command("rotate <id>")
    .description("Rotate a token value")
    .option("--config <path>")
    .action((id: string, opts: { config?: string }) => {
      const { tokenStore } = createProfileContext({ configPath: opts.config });
      const rotated = tokenStore.rotate(id);
      if (!rotated) {
        console.error("Token not found");
        process.exit(1);
      }
      console.log("New token (shown once):");
      console.log(rotated.plain);
    });

  token
    .command("revoke <id>")
    .description("Revoke a token")
    .option("--config <path>")
    .action(async (id: string, opts: { config?: string }) => {
      const { profile, tokenStore } = createProfileContext({ configPath: opts.config });
      if (!tokenStore.revoke(id)) {
        console.error("Token not found");
        process.exit(1);
      }
      await requestSessionReset(
        profile.stateDir,
        id,
        Math.max(profile.requestTimeoutMs + 5_000, 10_000),
      ).catch(() => undefined);
      console.log("Revoked", id);
    });

  token
    .command("prune")
    .description("Remove expired token records")
    .option("--config <path>")
    .action((opts) => {
      const { tokenStore } = createProfileContext({ configPath: opts.config });
      const n = tokenStore.pruneExpired();
      console.log(`Removed ${n} expired token(s)`);
    });

  const session = program.command("session").description("Manage pinned SDK sessions");

  session
    .command("reset [token-id]")
    .description("Reset the pinned SDK session for a token (or all tokens if omitted)")
    .option("--config <path>")
    .action(async (tokenId: string | undefined, opts: { config?: string }) => {
      const { profile, tokenStore } = createProfileContext({ configPath: opts.config });
      if (tokenId && !tokenStore.get(tokenId)) {
        console.error(`Token not found: ${tokenId}`);
        process.exit(1);
      }
      try {
        const res = await requestSessionReset(
          profile.stateDir,
          tokenId,
          Math.max(profile.requestTimeoutMs + 5_000, 10_000),
        );
        if (!res.serverRunning) {
          console.log("No running gbc server found; pinned sessions clear when the server stops.");
          return;
        }
        if (tokenId) {
          console.log(
            res.reset > 0
              ? `Reset pinned session for token ${tokenId}`
              : `No active pinned session for token ${tokenId}`,
          );
        } else {
          console.log(`Reset ${res.reset} pinned session(s)`);
        }
      } catch (e) {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
      }
    });

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
