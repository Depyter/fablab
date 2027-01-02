// Pure webhook URL kernel: SSRF-safe URL validation, shared header constants,
// and signature tolerance; HMAC signing/verification lives in
// convex/webhooks/service/signing.ts.
export const WEBHOOK_SIGNATURE_HEADER = "x-fablab-signature";
export const WEBHOOK_EVENT_HEADER = "x-fablab-event";
export const WEBHOOK_EVENT_ID_HEADER = "x-fablab-event-id";
export const WEBHOOK_DELIVERY_HEADER = "x-fablab-delivery";
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
type IPv4 = readonly [number, number, number, number];
function parseIPv4Octet(part: string): number | null {
  // Reject leading-zero (octal-looking) octets fail-closed.
  if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
  const value = Number(part);
  return value >= 0 && value <= 255 ? value : null;
}
function parseIPv4(host: string): IPv4 | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const [a, b, c, d] = parts;
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined
  ) {
    return null;
  }
  const first = parseIPv4Octet(a);
  const second = parseIPv4Octet(b);
  const third = parseIPv4Octet(c);
  const fourth = parseIPv4Octet(d);
  if (first === null || second === null || third === null || fourth === null) {
    return null;
  }
  return [first, second, third, fourth];
}
function isBlockedIPv4([a, b, c]: IPv4): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 &&
      ((b === 0 && (c === 0 || c === 2)) ||
        (b === 31 && c === 196) ||
        (b === 52 && c === 193) ||
        (b === 88 && c === 99) ||
        b === 168 ||
        (b === 175 && c === 48))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}
function parseIPv6Groups(parts: ReadonlyArray<string>): number[] | null {
  if (!parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => Number.parseInt(p, 16));
}
function parseIPv6(hostRaw: string): number[] | null {
  let text = hostRaw.trim().toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  if (!text.includes(":") || text.includes("%")) return null;
  // Convert embedded dotted IPv4 tail (e.g. ::ffff:127.0.0.1) to two groups.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIPv4(tail);
    if (!octets) return null;
    const [o0, o1, o2, o3] = octets;
    text = `${text.slice(0, lastColon + 1)}${((o0 << 8) | o1).toString(16)}:${((o2 << 8) | o3).toString(16)}`;
  }
  const doubleColon = text.indexOf("::");
  if (doubleColon !== -1 && doubleColon !== text.lastIndexOf("::")) return null;
  if (doubleColon === -1) {
    const parts = text.split(":");
    const parsed = parts.length === 8 ? parseIPv6Groups(parts) : null;
    return parsed?.length === 8 ? parsed : null;
  }
  const leftText = text.slice(0, doubleColon);
  const rightText = text.slice(doubleColon + 2);
  const leftParts = leftText === "" ? [] : leftText.split(":");
  const rightParts = rightText === "" ? [] : rightText.split(":");
  if (leftParts.includes("") || rightParts.includes("")) return null;
  if (leftParts.length + rightParts.length >= 8) return null;
  const left = parseIPv6Groups(leftParts);
  const right = parseIPv6Groups(rightParts);
  if (!left || !right) return null;
  return [
    ...left,
    ...new Array<number>(8 - left.length - right.length).fill(0),
    ...right,
  ];
}
function isBlockedIPv6(groups: ReadonlyArray<number>): boolean {
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  // Fail closed outside global unicast 2000::/3 (RFC 4291 / RFC 6890).
  if ((g0 & 0xe000) !== 0x2000) return true;
  if (g0 === 0x2001 && ((g1 & 0xfe00) === 0 || g1 === 0x0db8)) return true;
  if (g0 === 0x2002) return true;
  return g0 === 0x3fff && (g1 & 0xf000) === 0;
}
const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".lan",
  ".corp",
  ".intranet",
  ".private",
  ".home",
  ".test",
  ".invalid",
];
function isPublicHostname(hostname: string): boolean {
  return (
    hostname !== "" &&
    hostname !== "localhost" &&
    hostname.includes(".") &&
    !BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  );
}
function validateHostname(hostname: string): void {
  if (hostname.startsWith("[") || hostname.includes(":")) {
    const groups = parseIPv6(hostname);
    if (!groups) throw new Error("url host must be a valid IPv6 address");
    if (isBlockedIPv6(groups)) {
      throw new Error("url host must not be a local or private address");
    }
    return;
  }
  const host = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    throw new Error("url host must not contain empty labels");
  }
  if (/^[\d.]+$/.test(host)) {
    const octets = parseIPv4(host);
    if (!octets) throw new Error("url host must be a valid IPv4 address");
    if (isBlockedIPv4(octets)) {
      throw new Error("url host must not be a local or private address");
    }
    return;
  }
  if (!isPublicHostname(host)) {
    throw new Error("url host must not be a local or private address");
  }
}
/**
 * Validates and canonicalizes an outbound webhook URL (pure; no DNS).
 * https only, no credentials/control chars, no local/private hosts or
 * non-public IP literals; IPv6 outside global unicast 2000::/3 fails closed.
 */
export function validateWebhookUrl(raw: string): string {
  if (typeof raw !== "string") throw new Error("url must be a string");
  if (/[\p{Cc}]/u.test(raw)) {
    throw new Error("url must not contain control characters");
  }
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("url must not be empty");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("url must be a valid https URL");
  }
  if (parsed.protocol !== "https:") throw new Error("url must use https");
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("url must not contain credentials");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) throw new Error("url must include a hostname");
  validateHostname(hostname);
  return parsed.toString();
}
