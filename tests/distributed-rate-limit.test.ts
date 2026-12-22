import assert from "node:assert/strict";
import {
  createDistributedRateLimiter,
  DISTRIBUTED_RATE_LIMIT_ID,
  type RemoteChecker,
  type RemoteRateLimitResult,
} from "../lib/security/distributed-rate-limit";
import { resolveClientId } from "../lib/security/client-ip";
import { createRateLimiter } from "../lib/security/rate-limit";

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

function makeRequest(): Request {
  return new Request("http://localhost/api/triage", {
    headers: {
      "x-vercel-forwarded-for": "203.0.113.10",
      // Spoofed values must never influence the bucket.
      "x-forwarded-for": "198.51.100.99",
      "x-real-ip": "192.0.2.99",
    },
  });
}

function remote(result: RemoteRateLimitResult): {
  checker: RemoteChecker;
  calls: Array<{ request: Request; rateLimitKey: string; timeout: number }>;
} {
  const calls: Array<{ request: Request; rateLimitKey: string; timeout: number }> = [];
  return {
    calls,
    checker: async (input) => {
      calls.push(input);
      return result;
    },
  };
}

async function captureWarnings<T>(fn: () => Promise<T>): Promise<{ value: T; warnings: string[] }> {
  const original = console.warn;
  const warnings: string[] = [];
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

async function main(): Promise<void> {
  const request = makeRequest();
  const clientId = resolveClientId(request);
  assert.equal(clientId, "ip:203.0.113.10");
  assert.equal(DISTRIBUTED_RATE_LIMIT_ID, "civictrail-triage-v1");

  // --- Distributed-enforcement proof (separate from local fallback) -------
  await test("explicit canonical rateLimitKey is sent to the SDK with a timeout", async () => {
    const fake = remote({ rateLimited: false });
    const limiter = createDistributedRateLimiter({
      remote: fake.checker,
      local: createRateLimiter(),
      enableRemote: true,
    });
    const result = await limiter.check(request, clientId);

    assert.equal(result.allowed, true);
    assert.equal(result.remaining, 19);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.rateLimitKey, clientId);
    assert.equal(fake.calls[0]?.timeout, 1_000);
    assert.equal(fake.calls[0]?.request, request);
  });

  await test("remote rejection denies even when the local limiter would allow", async () => {
    const fake = remote({ rateLimited: true });
    const limiter = createDistributedRateLimiter({
      remote: fake.checker,
      local: createRateLimiter(),
      enableRemote: true,
    });
    const result = await limiter.check(request, clientId);

    assert.equal(result.allowed, false);
    assert.equal(result.remaining, 0);
    assert.ok(result.resetMs > Date.now());
  });

  // --- Local fallback proof (not evidence of distributed enforcement) -----
  await test("remote allow cannot override local exhaustion", async () => {
    const fake = remote({ rateLimited: false });
    const limiter = createDistributedRateLimiter({
      remote: fake.checker,
      local: createRateLimiter(),
      enableRemote: true,
    });
    for (let i = 0; i < 20; i += 1) {
      assert.equal((await limiter.check(request, clientId)).allowed, true);
    }
    assert.equal((await limiter.check(request, clientId)).allowed, false);
    assert.equal(fake.calls.length, 21);
  });

  await test('error "not-found" falls back to the local limiter', async () => {
    const fake = remote({ rateLimited: false, error: "not-found" });
    const limiter = createDistributedRateLimiter({
      remote: fake.checker,
      local: createRateLimiter(),
      enableRemote: true,
    });
    const { value, warnings } = await captureWarnings(async () => {
      for (let i = 0; i < 20; i += 1) {
        assert.equal((await limiter.check(request, clientId)).allowed, true);
      }
      return limiter.check(request, clientId);
    });
    assert.equal(value.allowed, false);
    assert.ok(warnings.some((w) => w.includes("not-found")));
  });

  await test('error "blocked" denies even when the local limiter would allow', async () => {
    const fake = remote({ rateLimited: false, error: "blocked" });
    const limiter = createDistributedRateLimiter({
      remote: fake.checker,
      local: createRateLimiter(),
      enableRemote: true,
    });
    const { value, warnings } = await captureWarnings(async () =>
      limiter.check(request, clientId),
    );

    assert.equal(value.allowed, false);
    assert.equal(value.remaining, 0);
    assert.ok(value.resetMs > Date.now());
    assert.ok(warnings.some((w) => w.includes("blocked")));
  });

  await test("timeout falls back to the local limiter", async () => {
    let calls = 0;
    const checker: RemoteChecker = async () => {
      calls += 1;
      const error = new Error("detail must not be logged");
      error.name = "TimeoutError";
      throw error;
    };
    const limiter = createDistributedRateLimiter({
      remote: checker,
      local: createRateLimiter(),
      enableRemote: true,
    });
    const { value, warnings } = await captureWarnings(async () => {
      for (let i = 0; i < 20; i += 1) {
        assert.equal((await limiter.check(request, clientId)).allowed, true);
      }
      return limiter.check(request, clientId);
    });
    assert.equal(value.allowed, false);
    assert.equal(calls, 21);
    assert.ok(warnings.some((w) => w.includes("timeout")));
    assert.ok(warnings.every((w) => !w.includes("detail must not be logged")));
  });

  await test("unexpected errors fall back without logging IP or secrets", async () => {
    const checker: RemoteChecker = async () => {
      throw new Error("token=super-secret 203.0.113.10");
    };
    const limiter = createDistributedRateLimiter({
      remote: checker,
      local: createRateLimiter(),
      enableRemote: true,
    });
    const { value, warnings } = await captureWarnings(async () => {
      for (let i = 0; i < 20; i += 1) {
        assert.equal((await limiter.check(request, clientId)).allowed, true);
      }
      return limiter.check(request, clientId);
    });
    assert.equal(value.allowed, false);
    assert.ok(warnings.some((w) => w.includes("unexpected-error")));
    assert.ok(warnings.every((w) => !w.includes("super-secret")));
    assert.ok(warnings.every((w) => !w.includes("203.0.113.10")));
  });

  await test("remote is not called outside Vercel", async () => {
    let called = false;
    const checker: RemoteChecker = async () => {
      called = true;
      return { rateLimited: false };
    };
    const limiter = createDistributedRateLimiter({
      remote: checker,
      local: createRateLimiter(),
      enableRemote: false,
    });
    const result = await limiter.check(request, clientId);
    assert.equal(result.allowed, true);
    assert.equal(called, false);
  });

  console.log(`\n${passed} distributed rate-limit tests passed`);
}

main().catch((error: unknown) => {
  console.error("distributed rate-limit tests FAILED", error);
  process.exitCode = 1;
});
