import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/cli.ts"],
  format: ["esm"],
  target: "node24",
  platform: "node",
  clean: true,
  sourcemap: true,
  dts: false,
  outDir: "dist",
  external: ["@cursor/sdk"],
  noExternal: ["@gbc/core"],
  banner: {
    js: "#!/usr/bin/env node",
  },
});
