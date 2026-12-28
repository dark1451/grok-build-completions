export class ConcurrencyLimiter {
  private inflight = 0;

  constructor(private readonly maxConcurrent: number) {}

  tryAcquire(): boolean {
    if (this.inflight >= this.maxConcurrent) {
      return false;
    }
    this.inflight++;
    return true;
  }

  release(): void {
    if (this.inflight > 0) {
      this.inflight--;
    }
  }
}
