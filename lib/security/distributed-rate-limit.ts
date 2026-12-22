/**
 * CT-02: distributed rate limiting via the Vercel Firewall SDK.
 *
 * CT-01 identity handling is deliberately untouched: callers pass the
 * canonical key produced by resolveClientId() and it is always supplied to
 * the SDK explicitly as `rateLimitKey`. The SDK's default key (x-real-ip) is
 * never used.
 *
 * The local limiter runs unconditionally. A remote rejection can deny a
 * request, but a remote result can never grant a request the local limiter
 * denies. Any remote failure falls back to the local result, so the system is
 * never unlimited.
 */
import { checkRateLimit as checkFirewallRateLimit } from "@vercel/firewall";
import {
  createRateLimiter,
  type RateLimitResult,
  type RateLimiter,
} from "./rate-limit";

/** Must match the Rate Limit ID configured in the Vercel Firewall rule. */
export const DISTRIBUTED_RATE_LIMIT_ID = "civictrail-triage-v1";

/** Bounds the remote check; timeout rejects with a TimeoutError in the SDK. */
const REMOTE_TIMEOUT_MS = 1_000;

export interface RemoteRateLimitResult {
  rateLimited: boolean;
  error?: "not-found" | "blocked";
}

export type RemoteChecker = (input: {
  request: Request;
  rateLimitKey: string;
  timeout: number;
}) => Promise<RemoteRateLimitResult>;

export interface DistributedRateLimiter {
  check(request: Request, clientId: string): Promise<RateLimitResult>;
}

const productionChecker: RemoteChecker = ({ request, rateLimitKey, timeout }) =>
  checkFirewallRateLimit(DISTRIBUTED_RATE_LIMIT_ID, {
    request,
    rateLimitKey,
    timeout,
  });

/**
 * Only allow a small, non-sensitive reason string into logs. Never pass raw
 * errors, headers, keys, or request contents to logging.
 */
function safeReason(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return "unexpected-error";
}

function warnDegraded(reason: string): void {
  console.warn(
    `[CivicTrail] Distributed rate limit unavailable (${reason}); using local limiter.`,
  );
}

/**
 * Injectable so tests can prove remote enforcement separately from local
 * fallback. The production instance uses the SDK and enables the remote check
 * only on Vercel, avoiding the SDK's development fail-open behavior.
 */
export function createDistributedRateLimiter(options?: {
  remote?: RemoteChecker;
  local?: RateLimiter;
  enableRemote?: boolean;
}): DistributedRateLimiter {
  const remote = options?.remote ?? productionChecker;
  const local = options?.local ?? createRateLimiter();
  const enableRemote = options?.enableRemote ?? process.env.VERCEL === "1";

  return {
    async check(request: Request, clientId: string): Promise<RateLimitResult> {
      // Always run locally: it supplies fallback enforcement and the header
      // values (which are local-instance estimates, not global values).
      const localResult = local.check(clientId);

      if (!enableRemote) return localResult;

      try {
        const remoteResult = await remote({
          request,
          rateLimitKey: clientId,
          timeout: REMOTE_TIMEOUT_MS,
        });

        if (remoteResult.error === "blocked") {
          // Firewall blocked the request. This is a denial, not a service
          // failure: never fall back and never treat it as permission.
          console.warn("[CivicTrail] Request blocked by Vercel Firewall.");
          return { allowed: false, remaining: 0, resetMs: localResult.resetMs };
        }

        if (remoteResult.error === "not-found") {
          // Rule missing/misconfigured: remote is unusable, not a grant.
          warnDegraded("not-found");
          return localResult;
        }

        if (remoteResult.rateLimited) {
          return { allowed: false, remaining: 0, resetMs: localResult.resetMs };
        }

        // Remote allows; local remains authoritative as well.
        return localResult;
      } catch (error) {
        warnDegraded(safeReason(error));
        return localResult;
      }
    },
  };
}
