import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultStateDir,
  getDataDir,
  getDefaultConfigPath,
  getLockPath,
  getTokenStorePath,
} from "./platform-paths.js";

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value, configurable: true });
}

const app = "grok-build-completions";
const fallback = () => path.join(os.homedir(), ".config", app);
const absoluteXdg = () => path.resolve(os.tmpdir(), "gbc-xdg-config");

beforeEach(() => {
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  setPlatform("linux");
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (originalPlatform) {
    Object.defineProperty(process, "platform", originalPlatform);
  }
});

describe("platform paths", () => {
  it("uses ~/.config on Linux when XDG_CONFIG_HOME is unset", () => {
    expect(getDataDir()).toBe(fallback());
    expect(getDefaultConfigPath()).toBe(path.join(fallback(), "config.json"));
  });

  it("uses XDG_CONFIG_HOME on Linux when it is an absolute path", () => {
    vi.stubEnv("XDG_CONFIG_HOME", absoluteXdg());
    expect(getDataDir()).toBe(path.join(absoluteXdg(), app));
    expect(getDefaultConfigPath()).toBe(path.join(absoluteXdg(), app, "config.json"));
  });

  it.each(["", "relative/config", ".", "..", "./config", "../config", "~/config"])(
    "ignores XDG_CONFIG_HOME=%j on Linux and falls back to ~/.config",
    (value) => {
      vi.stubEnv("XDG_CONFIG_HOME", value);
      expect(getDataDir()).toBe(fallback());
      expect(getDefaultConfigPath()).toBe(path.join(fallback(), "config.json"));
    },
  );

  it("keeps tokens, locks, and state under the data directory", () => {
    vi.stubEnv("XDG_CONFIG_HOME", absoluteXdg());
    vi.stubEnv("XDG_STATE_HOME", path.resolve(os.tmpdir(), "gbc-xdg-state"));
    const dir = getDataDir();
    expect(dir).toBe(path.join(absoluteXdg(), app));
    expect(getTokenStorePath(dir)).toBe(path.join(dir, "tokens.json"));
    expect(getLockPath(dir, "default")).toBe(path.join(dir, "run", "default.lock"));
    expect(defaultStateDir(dir, "default")).toBe(path.join(dir, "state", "default"));
  });

  it("keeps ~/.config on macOS regardless of XDG_CONFIG_HOME", () => {
    setPlatform("darwin");
    vi.stubEnv("XDG_CONFIG_HOME", absoluteXdg());
    expect(getDataDir()).toBe(fallback());
    vi.stubEnv("XDG_CONFIG_HOME", "relative/config");
    expect(getDataDir()).toBe(fallback());
  });

  it("uses APPDATA on Windows", () => {
    setPlatform("win32");
    const appData = path.resolve(os.tmpdir(), "gbc-appdata");
    vi.stubEnv("APPDATA", appData);
    vi.stubEnv("XDG_CONFIG_HOME", absoluteXdg());
    expect(getDataDir()).toBe(path.join(appData, app));
  });
});
