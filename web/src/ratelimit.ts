// In-memory limits. One process serves the whole app, so a map is
// enough; a restart forgives everyone, which is acceptable here.

export interface Verdict {
  ok: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the limit fully recovers (bucket) or the window resets. */
  reset: number;
}

interface Bucket {
  tokens: number;
  updated: number;
}

interface Window {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly windows = new Map<string, Window>();

  /** Token bucket: `perSecond` sustained, `burst` at once. */
  take(key: string, perSecond: number, burst: number): Verdict {
    const now = Date.now();
    this.prune(now);
    const bucket = this.buckets.get(key) ?? { tokens: burst, updated: now };
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.updated) / 1000) * perSecond);
    bucket.updated = now;
    const ok = bucket.tokens >= 1;
    if (ok) bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    return {
      ok,
      limit: burst,
      remaining: Math.floor(bucket.tokens),
      reset: Math.ceil((burst - bucket.tokens) / perSecond),
    };
  }

  /** Fixed window: at most `max` hits per `windowMs`. */
  hit(key: string, max: number, windowMs: number): Verdict {
    const now = Date.now();
    this.prune(now);
    let window = this.windows.get(key);
    if (!window || window.resetAt <= now) window = { count: 0, resetAt: now + windowMs };
    const ok = window.count < max;
    if (ok) window.count += 1;
    this.windows.set(key, window);
    return { ok, limit: max, remaining: Math.max(0, max - window.count), reset: Math.ceil((window.resetAt - now) / 1000) };
  }

  private prune(now: number): void {
    if (this.buckets.size > 10_000) {
      for (const [key, bucket] of this.buckets) if (now - bucket.updated > 600_000) this.buckets.delete(key);
    }
    if (this.windows.size > 10_000) {
      for (const [key, window] of this.windows) if (window.resetAt <= now) this.windows.delete(key);
    }
  }
}
