import { execFileSync } from "node:child_process";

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
    /(^|\/)tests?\//.test(f),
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

console.log("pack check ok:", files.length, "files");
