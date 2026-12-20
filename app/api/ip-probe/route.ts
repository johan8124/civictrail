const SENTINELS = {
  xVercelForwardedFor: "203.0.113.77", // RFC 5737 TEST-NET-3
  xForwardedFor: "198.51.100.77",      // RFC 5737 TEST-NET-2
  xRealIp: "192.0.2.77",               // RFC 5737 TEST-NET-1
} as const;

const HEADERS = {
  xVercelForwardedFor: "x-vercel-forwarded-for",
  xForwardedFor: "x-forwarded-for",
  xRealIp: "x-real-ip",
} as const;

export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  const output: Record<string, boolean> = {};

  for (const key of Object.keys(HEADERS) as (keyof typeof HEADERS)[]) {
    const raw = request.headers.get(HEADERS[key]);
    const value = (raw ?? "").trim();

    output[`${key}.present`] = raw !== null && value.length > 0;
    output[`${key}.singleValue`] = raw !== null && value.length > 0 && !value.includes(",");
    output[`${key}.equalsSentinel`] = raw !== null && value === SENTINELS[key];
  }

  return Response.json(output, { headers: { "Cache-Control": "no-store" } });
}
