import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const packDest = mkdtempSync(join(tmpdir(), "gbc-pack-"));
const prefix = mkdtempSync(join(tmpdir(), "gbc-prefix-"));

try {
  execFileSync("pnpm", ["--filter", "grok-build-completions", "build"], {
    cwd: repoRoot,
    stdio: "inherit",
  });

  const packOut = execFileSync(
    "pnpm",
    ["--filter", "grok-build-completions", "pack", "--pack-destination", packDest],
    { cwd: repoRoot, encoding: "utf8" },
  );

  const listed = readdirSync(packDest).filter((f) => f.endsWith(".tgz"));
  const fromOutput = packOut.match(/grok-build-completions-[^\s/]+\.tgz/);
  const tgzName = listed[0] ?? (fromOutput ? fromOutput[0] : null);
  if (!tgzName) {
    throw new Error(`pack tarball not found (dest=${packDest}, output=${packOut.slice(0, 200)})`);
  }
  const tgz = join(packDest, tgzName.includes(".tgz") ? tgzName : `${tgzName}`);

  execFileSync("npm", ["install", "-g", `file:${tgz}`, "--prefix", prefix, "--ignore-scripts"], {
    stdio: "inherit",
  });

  const gbc = join(prefix, "bin", "gbc");
  execFileSync(gbc, ["--help"], { stdio: "inherit" });
  execFileSync(gbc, ["--version"], { stdio: "inherit" });
  console.log("smoke pack install ok:", tgzName);
} finally {
  rmSync(packDest, { recursive: true, force: true });
  rmSync(prefix, { recursive: true, force: true });
}
