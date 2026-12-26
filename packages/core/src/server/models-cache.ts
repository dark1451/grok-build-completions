import type { ModelInfo } from "../adapter/types.js";

export class ModelsCache {
  private cached: { at: number; models: ModelInfo[] } | null = null;

  constructor(private readonly ttlMs: number = 30_000) {}

  get(): ModelInfo[] | null {
    if (!this.cached) {
      return null;
    }
    if (Date.now() - this.cached.at > this.ttlMs) {
      this.cached = null;
      return null;
    }
    return this.cached.models;
  }

  set(models: ModelInfo[]): void {
    this.cached = { at: Date.now(), models };
  }
}
