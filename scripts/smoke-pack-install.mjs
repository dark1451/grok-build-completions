import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeDir = dirname(process.execPath);

// Windows에서는 pnpm/npm이 .cmd 셸이라 이름만으로는 실행되지 않습니다.
// shell 없이 실행하도록 pnpm 실행 파일과 npm CLI 스크립트를 직접 찾습니다.
function runTarget(target, args, opts) {
  return /\.[cm]?js$/i.test(target)
    ? execFileSync(process.execPath, [target, ...args], opts)
    : execFileSync(target, args, opts);
}

function runPnpm(args, opts = {}) {
  if (process.platform !== "win32") {
    return execFileSync("pnpm", args, opts);
  }
  // pnpm 스크립트로 실행됐다면 그 pnpm(npm_execpath)을 그대로 사용합니다.
  // npm run은 npm_execpath를 npm-cli.js로 설정하므로, 파일 이름이 pnpm인 경우만 재사용합니다.
  const execpath = process.env.npm_execpath;
  if (execpath && existsSync(execpath) && /^pnpm(\.(exe|[cm]?js))?$/i.test(basename(execpath))) {
    return runTarget(execpath, args, opts);
  }
  // 그 외에는 PATH 순서대로, 각 폴더에서 pnpm 명령이 실제로 가리키는 실행 파일을 찾습니다.
  const dirs = (process.env.PATH ?? process.env.Path ?? "").split(";").filter(Boolean);
  for (const dir of dirs) {
    const exe = join(dir, "pnpm.exe");
    if (existsSync(exe)) {
      return execFileSync(exe, args, opts);
    }
    if (!existsSync(join(dir, "pnpm.cmd")) && !existsSync(join(dir, "pnpm"))) {
      continue;
    }
    for (const rel of [
      ["node_modules", "pnpm", "pnpm.exe"],
      ["node_modules", "pnpm", "bin", "pnpm.cjs"],
      ["node_modules", "pnpm", "bin", "pnpm.mjs"],
      ["node_modules", "corepack", "dist", "pnpm.js"],
    ]) {
      const candidate = join(dir, ...rel);
      if (existsSync(candidate)) {
        return runTarget(candidate, args, opts);
      }
    }
  }
  throw new Error("pnpm executable not found on Windows (pnpm.exe or pnpm CLI script)");
}

function runNpm(args, opts = {}) {
  const cli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(cli)) {
    return execFileSync(process.execPath, [cli, ...args], opts);
  }
  return execFileSync("npm", args, opts);
}

const packDest = mkdtempSync(join(tmpdir(), "gbc-pack-"));
const prefix = mkdtempSync(join(tmpdir(), "gbc-prefix-"));

try {
  runPnpm(["--filter", "grok-build-completions", "build"], {
    cwd: repoRoot,
    stdio: "inherit",
  });

  const packOut = runPnpm(
    ["--filter", "grok-build-completions", "pack", "--pack-destination", packDest],
    { cwd: repoRoot, encoding: "utf8" },
  );

  const listed = readdirSync(packDest).filter((f) => f.endsWith(".tgz"));
  const fromOutput = packOut.match(/grok-build-completions-[^\s/]+\.tgz/);
  const tgzName = listed[0] ?? (fromOutput ? fromOutput[0] : null);
  if (!tgzName) {
    throw new Error(`pack tarball not found (dest=${packDest}, output=${packOut.slice(0, 200)})`);
  }
  const tgz = join(packDest, tgzName);

  runNpm(["install", "-g", `file:${tgz}`, "--prefix", prefix, "--ignore-scripts"], {
    stdio: "inherit",
  });

  // 전역 설치 위치: Windows는 prefix/node_modules, 그 외는 prefix/lib/node_modules.
  // 셸 스크립트(gbc, gbc.cmd) 대신 설치된 cli.js를 node로 직접 실행합니다.
  const installed = [
    join(prefix, "node_modules", "grok-build-completions", "dist", "cli.js"),
    join(prefix, "lib", "node_modules", "grok-build-completions", "dist", "cli.js"),
  ].find((p) => existsSync(p));
  if (!installed) {
    throw new Error(`installed gbc cli.js not found under ${prefix}`);
  }
  execFileSync(process.execPath, [installed, "--help"], { stdio: "inherit" });
  execFileSync(process.execPath, [installed, "--version"], { stdio: "inherit" });
  console.log("smoke pack install ok:", tgzName);
} finally {
  rmSync(packDest, { recursive: true, force: true });
  rmSync(prefix, { recursive: true, force: true });
}
