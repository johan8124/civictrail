/**
 * CivicTrail per-instance request rate limiter.
 *
 * Keys are resolved by lib/security/client-ip.ts exclusively from the
 * Vercel-owned x-vercel-forwarded-for header and are defensively revalidated
 * here. Callers may pass any string; non-conforming keys are mapped to the
 * shared unknown-client bucket.
 *
 * IMPORTANT LIMITATION (CT-02, out of scope here): this is an in-memory,
 * per-instance limiter. It does NOT provide distributed rate limiting across
 * multiple serverless instances, so the effective limit scales with instance
 * count. No paid/shared infrastructure is introduced by this module.
 *
 * Window: fixed 60-second window. Limit: 20 requests per window per identity.
 * Keys older than 5 minutes are evicted; the map is capped at 10,000 keys and
 * new identities are rejected when the cap is reached (fail closed).
 */
import { normalizeClientKey } from "./client-ip";

interface RateLimitEntry {
  count: number;
  windowStart: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetMs: number;
}

export interface RateLimiter {
  check(clientId: string): RateLimitResult;
}

const WINDOW_MS = 60 * 1000;
const MAX_REQUESTS = 20;
const EVICT_AFTER_MS = 5 * 60 * 1000;
const MAX_KEYS = 10_000;

function now(): number {
  return Date.now();
}

/**
 * Constructs an independent limiter. The module's production entry point uses
 * one shared instance; tests use this same public factory for isolation.
 */
export function createRateLimiter(): RateLimiter {
  const clients = new Map<string, RateLimitEntry>();

  function evictStaleEntries(): void {
    const cutoff = now() - EVICT_AFTER_MS;
    for (const [key, entry] of clients) {
      if (entry.windowStart < cutoff) {
        clients.delete(key);
      }
    }
  }

  return {
    check(clientId: string): RateLimitResult {
      evictStaleEntries();

      const key = normalizeClientKey(clientId);
      const currentTime = now();
      const entry = clients.get(key);

      if (!entry || currentTime - entry.windowStart >= WINDOW_MS) {
        if (!entry && clients.size >= MAX_KEYS) {
          return { allowed: false, remaining: 0, resetMs: currentTime + WINDOW_MS };
        }
        clients.set(key, { count: 1, windowStart: currentTime });
        return {
          allowed: true,
          remaining: MAX_REQUESTS - 1,
          resetMs: currentTime + WINDOW_MS,
        };
      }

      entry.count += 1;
      const remaining = Math.max(0, MAX_REQUESTS - entry.count);
      return {
        allowed: entry.count <= MAX_REQUESTS,
        remaining,
        resetMs: entry.windowStart + WINDOW_MS,
      };
    },
  };
}

const defaultLimiter = createRateLimiter();

export function checkRateLimit(clientId: string): RateLimitResult {
  return defaultLimiter.check(clientId);
}
