import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const out = execFileSync(
  "pnpm",
  ["--filter", "grok-build-completions", "pack", "--dry-run", "--json"],
  { encoding: "utf8", shell: process.platform === "win32" },
);

const info = JSON.parse(out);
const files = (info.files ?? []).map((f) => (typeof f === "string" ? f : f.path));

const bad = files.filter(
  (f) =>
    (/(^|\/)\.env($|\.)/.test(f) && f !== ".env.example") ||
    /\.(pem|key)$/.test(f) ||
    /(^|\/)tests?\//.test(f) ||
    /(^|\/)src\//.test(f),
);

if (bad.length > 0) {
  console.error("게시하면 안 되는 파일이 있습니다:", bad.join(", "));
  process.exit(1);
}

const manifest = info.manifest ?? {};
const deps = { ...(manifest.dependencies ?? {}), ...(manifest.optionalDependencies ?? {}) };
const ws = Object.entries(deps).filter(([, v]) => String(v).startsWith("workspace:"));

if (ws.length > 0) {
  console.error("게시 패키지에 workspace: 의존성이 남아 있습니다:", ws.map(([k]) => k).join(", "));
  process.exit(1);
}

if (manifest.name !== "grok-build-completions") {
  console.error("패키지 name이 grok-build-completions가 아닙니다:", manifest.name);
  process.exit(1);
}
if (manifest.license !== "MIT") {
  console.error("license가 MIT가 아닙니다:", manifest.license);
  process.exit(1);
}
if (!manifest.bin?.gbc || !manifest.bin?.["grok-build-completions"]) {
  console.error("bin.gbc / bin.grok-build-completions가 없습니다");
  process.exit(1);
}
// npm publish는 ./로 시작하는 bin 경로를 invalid로 보고 제거합니다. 대상 파일도 패키지에 있어야 합니다.
for (const [binName, binTarget] of Object.entries(manifest.bin)) {
  const target = String(binTarget);
  if (target.startsWith("./") || target.startsWith("/") || target.split("/").includes("..")) {
    console.error(`bin.${binName} 경로가 npm publish에서 제거됩니다:`, target);
    process.exit(1);
  }
  if (!files.includes(target)) {
    console.error(`bin.${binName} 대상 파일이 패키지에 없습니다:`, target);
    process.exit(1);
  }
}
if (manifest.dependencies?.["@cursor/sdk"] !== "1.7.0") {
  console.error(
    "@cursor/sdk가 1.7.0으로 고정되어 있지 않습니다:",
    manifest.dependencies?.["@cursor/sdk"],
  );
  process.exit(1);
}
if (manifest.dependencies?.["@gbc/core"]) {
  console.error("@gbc/core가 dependencies에 남아 있습니다 (번들되어야 함)");
  process.exit(1);
}
const nodeEngine = String(manifest.engines?.node ?? "");
if (!/24/.test(nodeEngine)) {
  console.error("engines.node에 Node 24 요구사항이 없습니다:", nodeEngine);
  process.exit(1);
}

const secretPatterns = [
  /GROK_BUILD_API_KEY\s*=\s*["'][^"']+["']/,
  /\b(sk|api)[-_][a-zA-Z0-9]{24,}\b/,
];
const distDir = join(repoRoot, "apps/cli/dist");
for (const name of readdirSync(distDir).filter((f) => f.endsWith(".map"))) {
  const body = readFileSync(join(distDir, name), "utf8");
  for (const re of secretPatterns) {
    if (re.test(body)) {
      console.error("소스맵에서 민감 패턴이 의심됩니다:", name, re);
      process.exit(1);
    }
  }
}

console.log("pack check ok:", files.length, "files");
