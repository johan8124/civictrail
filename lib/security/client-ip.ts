import { isIP } from "node:net";

export const UNKNOWN_CLIENT_ID = "unknown";

const IP_PREFIX = "ip:";
const MAX_HEADER_CHARS = 256;
const MAX_KEY_CHARS = 64;

function canonicalIp(value: string): string | null {
  const v = value.trim();
  if (v.length === 0 || v.length > MAX_HEADER_CHARS || v.includes(",")) return null;

  const version = isIP(v);
  if (version === 4) return v;
  if (version === 6) {
    try {
      return new URL(`http://[${v}]/`).hostname.replace(/^\[|\]$/g, "");
    } catch {
      return null;
    }
  }
  return null;
}

export function normalizeClientKey(key: string): string {
  if (key === UNKNOWN_CLIENT_ID) return key;
  if (!key.startsWith(IP_PREFIX)) return UNKNOWN_CLIENT_ID;

  const canonical = canonicalIp(key.slice(IP_PREFIX.length));
  if (canonical === null) return UNKNOWN_CLIENT_ID;

  const normalized = `${IP_PREFIX}${canonical}`;
  return normalized.length <= MAX_KEY_CHARS ? normalized : UNKNOWN_CLIENT_ID;
}

export function resolveClientId(request: Request): string {
  const raw = request.headers.get("x-vercel-forwarded-for");
  if (raw === null) return UNKNOWN_CLIENT_ID;
  return normalizeClientKey(`${IP_PREFIX}${raw}`);
}
