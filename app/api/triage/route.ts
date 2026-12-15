/**
 * CivicTrail triage API.
 *
 * POST /api/triage
 *
 * Runs the Strands agent (classify + route lookup + evidence inspection +
 * packet validation via tools), then computes the authoritative readiness
 * result with the deterministic rule engine. The agent output never decides
 * readiness.
 *
 * Secrets: GROQ_API_KEY is only read server-side and is never included in
 * any response.
 *
 * Abuse controls: request body size is capped before JSON parsing to prevent
 * memory exhaustion from oversized payloads.
 */
import { TRIAGE_REQUEST_SCHEMA } from "@/lib/types/civictrail";
import type { TriageResponse } from "@/lib/types/civictrail";
import { runTriage } from "@/lib/agent/triage-orchestrator";
import { checkRateLimit } from "@/lib/security/rate-limit";

/** Maximum request body size in bytes (1 MB). App Router route handlers do
 *  not inherit Pages Router bodyParser.sizeLimit, so this is enforced manually. */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

function contentLengthExceedsLimit(request: Request): boolean {
  const contentLength = request.headers.get("content-length");
  if (contentLength === null) return false; // chunked encoding — check after read
  const length = Number.parseInt(contentLength, 10);
  return Number.isFinite(length) && length > MAX_REQUEST_BODY_BYTES;
}

function resolveClientId(request: Request): string {
  // Prefer X-Forwarded-For (first hop) when behind a proxy/load balancer.
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",")[0].trim() || "unknown";
  }
  const realIp = request.headers.get("x-real-ip");
  if (realIp) return realIp;
  return "unknown";
}

export async function POST(request: Request): Promise<Response> {
  const clientId = resolveClientId(request);
  const rateLimit = checkRateLimit(clientId);

  if (!rateLimit.allowed) {
    return Response.json(
      { ok: false, error: "Too many requests. Please try again later." },
      {
        status: 429,
        headers: {
          "Retry-After": String(Math.ceil((rateLimit.resetMs - Date.now()) / 1000)),
        },
      },
    );
  }

  if (contentLengthExceedsLimit(request)) {
    return Response.json(
      { ok: false, error: "Request body too large." },
      { status: 413 },
    );
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return Response.json({ ok: false, error: "Failed to read request body." }, { status: 400 });
  }

  if (rawBody.length > MAX_REQUEST_BODY_BYTES) {
    return Response.json(
      { ok: false, error: "Request body too large." },
      { status: 413 },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return Response.json({ ok: false, error: "Request body must be valid JSON." }, { status: 400 });
  }

  const parsed = TRIAGE_REQUEST_SCHEMA.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      {
        ok: false,
        error: "Invalid request.",
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400 },
    );
  }

  const result: TriageResponse = await runTriage(parsed.data);

  return Response.json(result, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
      "RateLimit-Limit": String(20),
      "RateLimit-Remaining": String(rateLimit.remaining),
      "RateLimit-Reset": String(Math.ceil(rateLimit.resetMs / 1000)),
    },
  });
}
