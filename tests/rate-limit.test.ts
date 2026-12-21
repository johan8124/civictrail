import assert from "node:assert/strict";
import { createRateLimiter, type RateLimiter } from "../lib/security/rate-limit";
import { resolveClientId, UNKNOWN_CLIENT_ID } from "../lib/security/client-ip";

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

function keyFor(ip: string): string {
  return resolveClientId(
    new Request("http://localhost/api/triage", {
      headers: { "x-vercel-forwarded-for": ip },
    }),
  );
}

// Distinct, valid IPv4 identities generated deterministically.
function ipv4(index: number): string {
  const b = (index >> 16) & 255;
  const c = (index >> 8) & 255;
  const d = index & 255;
  return `10.${b}.${c}.${d}`;
}

test("each isolated limiter enforces 20 requests per 60-second window", () => {
  const limiter: RateLimiter = createRateLimiter();
  const key = keyFor("203.0.113.10");

  for (let i = 1; i <= 20; i += 1) {
    const result = limiter.check(key);
    assert.equal(result.allowed, true, `request ${i} should be allowed`);
    assert.equal(result.remaining, 20 - i);
  }

  const denied = limiter.check(key);
  assert.equal(denied.allowed, false);
  assert.equal(denied.remaining, 0);
  assert.ok(denied.resetMs > Date.now());
});

test("distinct limiter instances do not share counters", () => {
  const a = createRateLimiter();
  const b = createRateLimiter();
  const key = keyFor("198.51.100.10");

  for (let i = 0; i < 20; i += 1) assert.equal(a.check(key).allowed, true);
  assert.equal(a.check(key).allowed, false);
  assert.equal(b.check(key).allowed, true);
});

test("defensively invalid keys share the unknown bucket", () => {
  const limiter = createRateLimiter();

  for (let i = 0; i < 20; i += 1) {
    assert.equal(limiter.check("garbage").allowed, true);
  }
  assert.equal(limiter.check("garbage").allowed, false);
  assert.equal(limiter.check(`ip:${"a".repeat(300)}`).allowed, false);

  // A valid identity keeps its own independent bucket.
  assert.equal(limiter.check(keyFor("203.0.113.10")).allowed, true);
  assert.equal(limiter.check(UNKNOWN_CLIENT_ID).allowed, false);
});

test("10,000 distinct valid identities fill the map and the 10,001st fails closed", () => {
  const limiter = createRateLimiter();

  for (let i = 0; i < 10_000; i += 1) {
    const result = limiter.check(keyFor(ipv4(i)));
    assert.equal(result.allowed, true, `identity ${i} should be admitted`);
  }

  const overflow = limiter.check(keyFor(ipv4(10_000)));
  assert.equal(overflow.allowed, false);
  assert.equal(overflow.remaining, 0);
  assert.ok(overflow.resetMs > Date.now());
});

console.log(`\n${passed} rate-limit tests passed`);
