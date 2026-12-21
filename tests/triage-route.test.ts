import assert from "node:assert/strict";
import { POST } from "../app/api/triage/route";

let passed = 0;
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`ok - ${name}`);
    });
}

function post(
  vercelIp: string,
  body: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-vercel-forwarded-for": vercelIp,
    ...extraHeaders,
  });
  return POST(
    new Request("http://localhost/api/triage", {
      method: "POST",
      headers,
      body,
    }),
  );
}

const INVALID_JSON = "{not json";
const VALID_BODY = JSON.stringify({
  description: "A seller delivered a defective product and refuses the warranty refund.",
  workflow: "consumer_grievance",
  evidence: {},
});

async function main(): Promise<void> {
  // ------------------------------------------------------------------
  // Suite A: invalid-JSON requests exercise rate limiting only.
  // These tests never assert a 200 response.
  // ------------------------------------------------------------------
  const rateLimitIp = "203.0.113.10";
  let finalStatus = 0;
  let finalBody: { ok?: unknown; error?: unknown } = {};
  let finalRetryAfter: string | null = null;

  for (let i = 0; i < 20; i += 1) {
    const response = await post(rateLimitIp, INVALID_JSON);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      ok: false,
      error: "Request body must be valid JSON.",
    });
  }

  const denied = await post(rateLimitIp, INVALID_JSON);
  finalStatus = denied.status;
  finalBody = (await denied.json()) as { ok?: unknown; error?: unknown };
  finalRetryAfter = denied.headers.get("retry-after");

  await test("invalid-JSON requests are rate limited after 20 attempts", () => {
    assert.equal(finalStatus, 429);
    assert.deepEqual(finalBody, {
      ok: false,
      error: "Too many requests. Please try again later.",
    });
    assert.ok(finalRetryAfter !== null);
  });

  await test("rotating caller-supplied IP headers does not bypass the limit", async () => {
    const rotationIp = "203.0.113.11";
    for (let i = 0; i < 20; i += 1) {
      const response = await post(rotationIp, INVALID_JSON, {
        "x-forwarded-for": `198.51.100.${i + 1}`,
        "x-real-ip": `192.0.2.${i + 1}`,
      });
      assert.equal(response.status, 400);
    }
    const blocked = await post(rotationIp, INVALID_JSON, {
      "x-forwarded-for": "198.51.100.99",
    });
    assert.equal(blocked.status, 429);
  });

  // ------------------------------------------------------------------
  // Suite B: valid requests verify the real 200 response contract.
  // Model keys are removed so runTriage takes its deterministic fallback.
  // ------------------------------------------------------------------
  const savedGemini = process.env.GEMINI_API_KEY;
  const savedGroq = process.env.GROQ_API_KEY;
  const savedConsoleError = console.error;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GROQ_API_KEY;
  console.error = () => undefined; // expected MissingGroqConfigError is caught by runTriage

  try {
    const contractIp = "198.51.100.10";
    const first = await post(contractIp, VALID_BODY);

    await test("valid request returns the unchanged 200 response contract", async () => {
      assert.equal(first.status, 200);
      assert.equal(first.headers.get("cache-control"), "no-store");
      assert.equal(first.headers.get("ratelimit-limit"), "20");
      assert.match(first.headers.get("ratelimit-remaining") ?? "", /^\d+$/);
      assert.match(first.headers.get("ratelimit-reset") ?? "", /^\d+$/);
      const body = (await first.json()) as { ok?: unknown };
      assert.equal(body.ok, true);
    });

    for (let i = 1; i < 20; i += 1) {
      const response = await post(contractIp, VALID_BODY);
      assert.equal(response.status, 200);
    }
    const deniedValid = await post(contractIp, VALID_BODY);

    await test("200 responses remain intact through 20 requests, then 429", () => {
      assert.equal(deniedValid.status, 429);
      assert.equal(deniedValid.headers.get("retry-after") !== null, true);
    });

    await test("schema-invalid body still returns the original 400 contract", async () => {
      const response = await post("192.0.2.10", JSON.stringify({}));
      assert.equal(response.status, 400);
      const body = (await response.json()) as { ok: boolean; error: string; issues: unknown };
      assert.equal(body.ok, false);
      assert.equal(body.error, "Invalid request.");
      assert.ok(Array.isArray(body.issues));
    });

    await test("oversized body still returns the original 413 contract", async () => {
      const response = await post("192.0.2.11", "x".repeat(1024 * 1024 + 1));
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), {
        ok: false,
        error: "Request body too large.",
      });
    });
  } finally {
    console.error = savedConsoleError;
    if (savedGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGemini;
    if (savedGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = savedGroq;
  }

  console.log(`\n${passed} triage route regression tests passed`);
}

main().catch((error: unknown) => {
  console.error("triage route regression tests FAILED", error);
  process.exitCode = 1;
});
