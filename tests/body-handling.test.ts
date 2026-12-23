import assert from "node:assert/strict";
import { POST } from "../app/api/triage/route";

const MAX_BYTES = 1024 * 1024;
const ENCODER = new TextEncoder();
const TOO_LARGE = { ok: false, error: "Request body too large." };
const INVALID_JSON = { ok: false, error: "Request body must be valid JSON." };
const READ_FAILED = { ok: false, error: "Failed to read request body." };

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

interface StreamOptions {
  chunkSize?: number;
  extraHeaders?: Record<string, string>;
  failRead?: boolean;
  failCancel?: boolean;
}

interface StreamHarness {
  request: Request;
  state: { reads: number; cancelled: boolean; bytesDelivered: number };
}

function streamRequest(
  vercelIp: string,
  bytes: Uint8Array,
  options: StreamOptions = {},
): StreamHarness {
  const chunkSize = options.chunkSize ?? 64 * 1024;
  const state = { reads: 0, cancelled: false, bytesDelivered: 0 };
  let offset = 0;

  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.failRead) throw new Error("unreadable test stream");
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      state.reads += 1;
      const end = Math.min(offset + chunkSize, bytes.length);
      const chunk = bytes.subarray(offset, end);
      state.bytesDelivered += chunk.byteLength;
      offset = end;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
      if (options.failCancel) return Promise.reject(new Error("cancel failed"));
    },
  });

  const init = {
    method: "POST",
    headers: { "x-vercel-forwarded-for": vercelIp, ...(options.extraHeaders ?? {}) },
    body,
    duplex: "half",
  } as RequestInit & { duplex: "half" };

  return { request: new Request("http://localhost/api/triage", init), state };
}

async function main(): Promise<void> {
  await test("chunked body exceeding 1 MB without Content-Length returns 413 and cancels early", async () => {
    const bytes = ENCODER.encode("x".repeat(2 * MAX_BYTES));
    const { request, state } = streamRequest("203.0.113.70", bytes);
    assert.equal(request.headers.get("content-length"), null);

    const response = await POST(request);
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), TOO_LARGE);
    assert.equal(state.cancelled, true);
    // The handler stops accumulating at the first chunk crossing 1 MB; the
    // ReadableStream source may enqueue one additional prefetched chunk before
    // cancel() is observed.
    assert.ok(state.bytesDelivered <= MAX_BYTES + 2 * 64 * 1024);
    assert.ok(state.bytesDelivered < bytes.byteLength);
  });

  await test("multibyte UTF-8 body over 1 MB bytes but under 1 MB UTF-16 code units returns 413", async () => {
    const text = "\uD83D\uDE00".repeat(400_000); // 1.6 MB UTF-8, 800,000 code units
    const bytes = ENCODER.encode(text);
    assert.ok(bytes.byteLength > MAX_BYTES);
    assert.ok(text.length < MAX_BYTES);

    const { request, state } = streamRequest("203.0.113.71", bytes);
    const response = await POST(request);
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), TOO_LARGE);
    assert.equal(state.cancelled, true);
  });

  await test("UTF-8 body just below the byte limit is accepted by the size check", async () => {
    const text = "\uD83D\uDE00".repeat(250_000); // 1,000,000 bytes, 500,000 code units
    const bytes = ENCODER.encode(text);
    assert.ok(bytes.byteLength < MAX_BYTES);

    const { request, state } = streamRequest("203.0.113.72", bytes);
    const response = await POST(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), INVALID_JSON);
    assert.equal(state.cancelled, false);
  });

  await test("exact 1 MB streaming boundary passes the size check", async () => {
    const { request, state } = streamRequest(
      "203.0.113.73",
      ENCODER.encode("x".repeat(MAX_BYTES)),
    );
    const response = await POST(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), INVALID_JSON);
    assert.equal(state.cancelled, false);
  });

  await test("exact 1 MB + 1 streaming boundary returns 413", async () => {
    const { request } = streamRequest(
      "203.0.113.74",
      ENCODER.encode("x".repeat(MAX_BYTES + 1)),
    );
    const response = await POST(request);
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), TOO_LARGE);
    // With only one byte over the limit, the source may already be closed
    // before reader.cancel() reaches it; the 2 MB case verifies cancellation.
  });

  await test("malformed Content-Length values defer to the streaming byte cap", async () => {
    for (const [index, value] of ["1e7", "1048577abc", "-5", "abc"].entries()) {
      const oversized = streamRequest(`203.0.113.${80 + index}`, ENCODER.encode("x".repeat(2 * MAX_BYTES)), {
        extraHeaders: { "content-length": value },
      });
      const overResponse = await POST(oversized.request);
      assert.equal(overResponse.status, 413, `malformed Content-Length ${value} with oversized body`);
      assert.deepEqual(await overResponse.json(), TOO_LARGE);
      assert.equal(oversized.state.cancelled, true);

      const small = streamRequest(`203.0.114.${80 + index}`, ENCODER.encode("{bad"), {
        extraHeaders: { "content-length": value },
      });
      const smallResponse = await POST(small.request);
      assert.equal(smallResponse.status, 400, `malformed Content-Length ${value} with small body`);
      assert.deepEqual(await smallResponse.json(), INVALID_JSON);
    }
  });

  await test("empty body returns the original 400 invalid-JSON response", async () => {
    const absent = new Request("http://localhost/api/triage", {
      method: "POST",
      headers: { "x-vercel-forwarded-for": "203.0.113.90" },
    });
    const absentResponse = await POST(absent);
    assert.equal(absentResponse.status, 400);
    assert.deepEqual(await absentResponse.json(), INVALID_JSON);

    const empty = streamRequest("203.0.113.91", new Uint8Array(0));
    const emptyResponse = await POST(empty.request);
    assert.equal(emptyResponse.status, 400);
    assert.deepEqual(await emptyResponse.json(), INVALID_JSON);
  });

  await test("invalid UTF-8 bytes return the original 400 invalid-JSON response", async () => {
    const { request } = streamRequest("203.0.113.92", new Uint8Array([0xff, 0xfe, 0xfd]));
    const response = await POST(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), INVALID_JSON);
  });

  await test("unreadable request stream returns the original 400 read-failure response", async () => {
    const { request } = streamRequest("203.0.113.93", ENCODER.encode("{}"), { failRead: true });
    const response = await POST(request);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), READ_FAILED);
  });

  await test("cancellation errors do not replace the 413 result", async () => {
    const { request, state } = streamRequest(
      "203.0.113.94",
      ENCODER.encode("x".repeat(2 * MAX_BYTES)),
      { failCancel: true },
    );
    const response = await POST(request);
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), TOO_LARGE);
    assert.equal(state.cancelled, true);
  });

  await test("oversized requests still consume the rate-limit budget", async () => {
    const ip = "203.0.113.95";
    for (let i = 0; i < 20; i += 1) {
      const { request } = streamRequest(ip, ENCODER.encode("x".repeat(MAX_BYTES + 1)));
      const response = await POST(request);
      assert.equal(response.status, 413);
    }
    const { request } = streamRequest(ip, ENCODER.encode("{}"));
    const denied = await POST(request);
    assert.equal(denied.status, 429);
    assert.deepEqual(await denied.json(), {
      ok: false,
      error: "Too many requests. Please try again later.",
    });
    assert.ok(denied.headers.get("retry-after") !== null);
  });

  // Valid streamed JSON verifies chunk assembly and UTF-8 decoding end to end.
  const savedGemini = process.env.GEMINI_API_KEY;
  const savedGroq = process.env.GROQ_API_KEY;
  const savedError = console.error;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GROQ_API_KEY;
  console.error = () => undefined;
  try {
    await test("valid streamed JSON body is assembled and decoded across chunks", async () => {
      const valid = JSON.stringify({
        description: "A seller delivered a defective product and refuses the warranty refund.",
        workflow: "consumer_grievance",
        evidence: {},
      });
      const { request, state } = streamRequest("203.0.113.96", ENCODER.encode(valid), {
        chunkSize: 7,
      });
      const response = await POST(request);
      assert.ok(state.reads > 1);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("ratelimit-limit"), "20");
      const body = (await response.json()) as { ok?: unknown };
      assert.equal(body.ok, true);
    });

    await test("multibyte UTF-8 character split across 1-byte chunks is decoded correctly", async () => {
      const emoji = "\uD83D\uDE00";
      const valid = JSON.stringify({
        description: "A seller delivered a defective product and refuses the warranty refund.",
        workflow: "consumer_grievance",
        evidence: { sellerOrProvider: `Demo seller ${emoji}` },
      });
      const { request, state } = streamRequest("203.0.113.97", ENCODER.encode(valid), {
        chunkSize: 1,
      });
      const response = await POST(request);
      assert.ok(state.reads > 1);
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        ok?: unknown;
        readiness?: { findings?: Array<{ evidence: string }> };
      };
      assert.equal(body.ok, true);
      // Deterministic presence rule echoes the decoded evidence value.
      assert.ok(
        (body.readiness?.findings ?? []).some((f) =>
          f.evidence.includes(`Demo seller ${emoji}`),
        ),
        "expected decoded emoji-containing evidence in deterministic findings",
      );
    });
  } finally {
    console.error = savedError;
    if (savedGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGemini;
    if (savedGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = savedGroq;
  }

  console.log(`\n${passed} body-handling tests passed`);
}

main().catch((error: unknown) => {
  console.error("body-handling tests FAILED", error);
  process.exitCode = 1;
});
