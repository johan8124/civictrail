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
import { resolveClientId } from "@/lib/security/client-ip";
import { createDistributedRateLimiter } from "@/lib/security/distributed-rate-limit";

const distributedLimiter = createDistributedRateLimiter();

/** Maximum request body size in bytes (1 MB). App Router route handlers do
 *  not inherit Pages Router bodyParser.sizeLimit, so this is enforced manually. */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

function contentLengthExceedsLimit(request: Request): boolean {
  const contentLength = request.headers.get("content-length");
  if (contentLength === null || !/^\d+$/.test(contentLength)) {
    return false; // absent or malformed — enforce via bounded streaming read
  }
  return Number(contentLength) > MAX_REQUEST_BODY_BYTES;
}

type BodyReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" | "read_failed" };

/**
 * Reads the request body with a byte budget, cancelling the stream as soon as
 * the configured limit is exceeded. Decoding happens once after all accepted
 * chunks are combined, matching `request.text()` UTF-8 semantics without
 * corrupting multibyte characters split across chunks.
 */
async function readBoundedBody(request: Request): Promise<BodyReadResult> {
  if (request.body === null) return { ok: true, text: "" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_REQUEST_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // Cancellation failures must not replace the oversized-body result.
        }
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    try {
      await reader.cancel();
    } catch {
      // Cleanup failure must not replace the read-failed result.
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock release is best effort.
    }
    return { ok: false, reason: "read_failed" };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

export async function POST(request: Request): Promise<Response> {
  const clientId = resolveClientId(request);
  const rateLimit = await distributedLimiter.check(request, clientId);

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

  const bodyRead = await readBoundedBody(request);
  if (!bodyRead.ok) {
    return Response.json(
      bodyRead.reason === "too_large"
        ? { ok: false, error: "Request body too large." }
        : { ok: false, error: "Failed to read request body." },
      { status: bodyRead.reason === "too_large" ? 413 : 400 },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(bodyRead.text);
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
