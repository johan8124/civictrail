import assert from "node:assert/strict";
import {
  normalizeClientKey,
  resolveClientId,
  UNKNOWN_CLIENT_ID,
} from "../lib/security/client-ip";

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

function makeRequest(vercelIp?: string, extra: Record<string, string> = {}): Request {
  const headers = new Headers();
  if (vercelIp !== undefined) headers.set("x-vercel-forwarded-for", vercelIp);
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return new Request("http://localhost/api/triage", { headers });
}

function keyFor(vercelIp: string, extra: Record<string, string> = {}): string {
  return resolveClientId(makeRequest(vercelIp, extra));
}

test("IPv4 from x-vercel-forwarded-for produces a namespaced key", () => {
  assert.equal(keyFor("203.0.113.10"), "ip:203.0.113.10");
});

test("IPv6 equivalent representations collapse to one canonical key", () => {
  const compressedV6 = keyFor("::1");
  const expandedV6 = keyFor("0:0:0:0:0:0:0:1");
  assert.equal(compressedV6, "ip:::1");
  assert.equal(expandedV6, compressedV6);

  const upperV6 = keyFor("2001:0DB8:0000:0000:0000:0000:0000:0001");
  const compressedDocV6 = keyFor("2001:db8::1");
  assert.equal(upperV6, "ip:2001:db8::1");
  assert.equal(compressedDocV6, upperV6);
  assert.notEqual(compressedV6, upperV6);
});

test("caller-supplied forwarding headers never override the Vercel header", () => {
  const resolved = keyFor("203.0.113.10", {
    "x-forwarded-for": "198.51.100.99",
    "x-real-ip": "192.0.2.99",
  });
  assert.equal(resolved, "ip:203.0.113.10");
});

test("missing Vercel header never falls back to caller-supplied headers", () => {
  assert.equal(
    resolveClientId(makeRequest(undefined, { "x-forwarded-for": "198.51.100.99" })),
    UNKNOWN_CLIENT_ID,
  );
  assert.equal(
    resolveClientId(makeRequest(undefined, { "x-real-ip": "192.0.2.99" })),
    UNKNOWN_CLIENT_ID,
  );
  assert.equal(resolveClientId(makeRequest()), UNKNOWN_CLIENT_ID);
});

test("comma-separated, oversized, and empty values resolve to unknown", () => {
  assert.equal(keyFor("203.0.113.10, 198.51.100.10"), UNKNOWN_CLIENT_ID);
  assert.equal(keyFor("a".repeat(257)), UNKNOWN_CLIENT_ID);
  assert.equal(keyFor("   "), UNKNOWN_CLIENT_ID);
  assert.equal(keyFor(""), UNKNOWN_CLIENT_ID);
});

test("malformed IP values resolve to unknown", () => {
  for (const value of [
    "not-an-ip",
    "203.0.113.10:8080",
    "[::1]",
    "fe80::1%eth0",
    "010.1.1.1",
  ]) {
    assert.equal(keyFor(value), UNKNOWN_CLIENT_ID, `unexpected key for ${value}`);
  }
});

test("normalizeClientKey defensively rejects arbitrary keys", () => {
  assert.equal(normalizeClientKey(UNKNOWN_CLIENT_ID), UNKNOWN_CLIENT_ID);
  assert.equal(normalizeClientKey("203.0.113.10"), UNKNOWN_CLIENT_ID);
  assert.equal(normalizeClientKey("ip:not-an-ip"), UNKNOWN_CLIENT_ID);
  assert.equal(normalizeClientKey(`ip:${"a".repeat(300)}`), UNKNOWN_CLIENT_ID);
  assert.equal(normalizeClientKey("ip:2001:0DB8:0:0:0:0:0:1"), "ip:2001:db8::1");
});

test("resolved key never equals raw untrusted input", () => {
  const raw = "198.51.100.99";
  assert.notEqual(keyFor("203.0.113.10", { "x-forwarded-for": raw }), raw);
  assert.notEqual(keyFor("bad,value"), "bad,value");
});

console.log(`\n${passed} client-ip tests passed`);
