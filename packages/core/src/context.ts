import { loadDefaultProfile } from "./config/load-config.js";
import { ensureDataDir } from "./paths/platform-paths.js";
import { TokenStore } from "./tokens/store.js";
import type { ResolvedProfile, StartOverrides } from "./types/profile.js";

export interface ProfileContext {
  profile: ResolvedProfile;
  tokenStore: TokenStore;
}

export function createProfileContext(overrides: StartOverrides = {}): ProfileContext {
  const profile = loadDefaultProfile(overrides);
  ensureDataDir(profile.dataDir);
  const tokenStore = new TokenStore(profile.dataDir);
  return { profile, tokenStore };
}
