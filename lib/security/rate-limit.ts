/**
 * CivicTrail per-instance request rate limiter.
 *
 * IMPORTANT LIMITATION: This is an in-memory, per-instance limiter. It works
 * for single-instance deployments but does NOT provide distributed rate
 * limiting across multiple serverless instances (e.g. Vercel edge functions
 * running in parallel). Because CivicTrail is deployed on serverless
 * infrastructure where each invocation may run on a different instance, this
 * limiter provides best-effort protection per instance only.
 *
 * Reliable distributed rate limiting requires external infrastructure
 * (Redis, Vercel Rate Limiting, or similar) which would introduce paid
 * dependencies outside CivicTrail's scope (Amendment F). This limiter is a
 * reasonable per-instance safeguard; production deployments should evaluate
 * adding platform-level rate limiting.
 *
 * Window: fixed 60-second window. Limit: 20 requests per window per IP.
 * Keys older than 5 minutes are evicted to prevent unbounded memory growth.
 */

interface RateLimitEntry {
  count: number;
  windowStart: number;
}

const WINDOW_MS = 60 * 1000; // 60 seconds
const MAX_REQUESTS = 20; // requests per window per IP
const EVICT_AFTER_MS = 5 * 60 * 1000; // evict keys not seen for 5 minutes

const clients = new Map<string, RateLimitEntry>();

function now(): number {
  return Date.now();
}

function evictStaleEntries(): void {
  const cutoff = now() - EVICT_AFTER_MS;
  for (const [key, entry] of clients) {
    if (entry.windowStart < cutoff) {
      clients.delete(key);
    }
  }
}

/**
 * Identifier for rate limiting. Prefers X-Forwarded-For (first hop) when
 * behind a proxy, falls back to the socket remote address, then "unknown".
 * Callers must pass the resolved identifier.
 */
export function identifyClient(ip?: string | null): string {
  return ip && ip.length > 0 ? ip : "unknown";
}

/**
 * Checks whether a request from the given client identifier is allowed.
 * Returns { allowed: boolean; remaining: number; resetMs: number }.
 * When not allowed, remaining is 0 and resetMs is when the window resets.
 */
export function checkRateLimit(clientId: string): {
  allowed: boolean;
  remaining: number;
  resetMs: number;
} {
  evictStaleEntries();

  const entry = clients.get(clientId);
  const currentTime = now();

  if (!entry || currentTime - entry.windowStart >= WINDOW_MS) {
    // Start a new window.
    clients.set(clientId, { count: 1, windowStart: currentTime });
    return {
      allowed: true,
      remaining: MAX_REQUESTS - 1,
      resetMs: currentTime + WINDOW_MS,
    };
  }

  // Same window — increment.
  entry.count += 1;
  const remaining = Math.max(0, MAX_REQUESTS - entry.count);
  return {
    allowed: entry.count <= MAX_REQUESTS,
    remaining,
    resetMs: entry.windowStart + WINDOW_MS,
  };
}