// Pure webhook kernel: SSRF-safe URL validation, SHA-256/HMAC-SHA256 over
// UTF-8 bytes, signature headers, and constant-time verification.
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
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const SHA256_H0 = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
];
const SHA256_BLOCK_BYTES = 64;
function assertByteArray(bytes: readonly number[], field: string): void {
  if (!Array.isArray(bytes))
    throw new Error(`${field} must be an array of bytes`);
  if (bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) {
    throw new Error(`${field} must contain integers in [0, 255]`);
  }
}
/** Pure UTF-8 encoder (lone surrogates become U+FFFD). */
function utf8Encode(input: string): number[] {
  if (typeof input !== "string") throw new Error("input must be a string");
  const out: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) {
      out.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return out;
}
const rotr = (v: number, bits: number) =>
  ((v >>> bits) | (v << (32 - bits))) >>> 0;
function sha256Bytes(bytes: readonly number[]): number[] {
  assertByteArray(bytes, "bytes");
  const bitLength = bytes.length * 8;
  if (!Number.isSafeInteger(bitLength))
    throw new Error("input is too large to hash");
  const padded = [...bytes, 0x80];
  while (padded.length % SHA256_BLOCK_BYTES !== 56) padded.push(0);
  for (const word of [
    Math.floor(bitLength / 0x1_0000_0000) >>> 0,
    bitLength >>> 0,
  ]) {
    for (let shift = 24; shift >= 0; shift -= 8)
      padded.push((word >>> shift) & 0xff);
  }
  const hash = [...SHA256_H0];
  const w = new Array<number>(64);
  for (let offset = 0; offset < padded.length; offset += SHA256_BLOCK_BYTES) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        (((padded[j] as number) << 24) |
          ((padded[j + 1] as number) << 16) |
          ((padded[j + 2] as number) << 8) |
          (padded[j + 3] as number)) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] as number;
      const w2 = w[i - 2] as number;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ ((w15 >>> 3) & 0x1fffffff);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ ((w2 >>> 10) & 0x3fffff);
      w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 =
        (h + s1 + ch + (SHA256_K[i] as number) + (w[i] as number)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    for (const [i, value] of [a, b, c, d, e, f, g, h].entries()) {
      hash[i] = ((hash[i] as number) + value) >>> 0;
    }
  }
  return hash.flatMap((word) => [
    (word >>> 24) & 0xff,
    (word >>> 16) & 0xff,
    (word >>> 8) & 0xff,
    word & 0xff,
  ]);
}
function bytesToHex(bytes: readonly number[]): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}
function hmacSha256Bytes(
  key: readonly number[],
  message: readonly number[],
): number[] {
  assertByteArray(key, "key");
  assertByteArray(message, "message");
  const keyBlock =
    key.length > SHA256_BLOCK_BYTES ? sha256Bytes(key) : [...key];
  while (keyBlock.length < SHA256_BLOCK_BYTES) keyBlock.push(0);
  const inner = new Array<number>(SHA256_BLOCK_BYTES + message.length);
  const outer = new Array<number>(SHA256_BLOCK_BYTES);
  for (let i = 0; i < SHA256_BLOCK_BYTES; i++) {
    const k = keyBlock[i] as number;
    inner[i] = k ^ 0x36;
    outer[i] = k ^ 0x5c;
  }
  for (let i = 0; i < message.length; i++) {
    inner[SHA256_BLOCK_BYTES + i] = message[i] as number;
  }
  return sha256Bytes([...outer, ...sha256Bytes(inner)]);
}
export function sha256Hex(input: string): string {
  return sha256HexBytes(utf8Encode(input));
}
export function sha256HexBytes(bytes: readonly number[]): string {
  return bytesToHex(sha256Bytes(bytes));
}
export function hmacSha256Hex(secret: string, message: string): string {
  return hmacSha256HexBytes(utf8Encode(secret), utf8Encode(message));
}
export function hmacSha256HexBytes(
  key: readonly number[],
  message: readonly number[],
): string {
  return bytesToHex(hmacSha256Bytes(key, message));
}
/** Signs `"<timestamp>.<body>"` as `t=<timestamp>,v1=<hex hmac>`. */
export function signWebhookPayload(
  secret: string,
  timestamp: number,
  body: string,
): string {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("secret must be a non-empty string");
  }
  if (
    typeof timestamp !== "number" ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  ) {
    throw new Error("timestamp must be a non-negative safe integer");
  }
  if (typeof body !== "string") throw new Error("body must be a string");
  return `t=${timestamp},v1=${hmacSha256Hex(secret, `${timestamp}.${body}`)}`;
}
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function parseSignatureHeader(
  header: string,
): { timestamp: number; signature: string } | null {
  if (typeof header !== "string" || header.length === 0) return null;
  let timestampText: string | null = null;
  let signature: string | null = null;
  for (const rawPart of header.split(",")) {
    const part = rawPart.trim();
    const eq = part.indexOf("=");
    if (eq <= 0 || eq === part.length - 1) return null;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === "t") {
      if (timestampText !== null) return null;
      timestampText = value;
    } else if (key === "v1") {
      if (signature !== null) return null;
      signature = value;
    } else {
      return null;
    }
  }
  if (timestampText === null || signature === null) return null;
  if (!/^(0|[1-9]\d*)$/.test(timestampText)) return null;
  if (!/^[0-9a-f]{64}$/.test(signature)) return null;
  const timestamp = Number(timestampText);
  return Number.isSafeInteger(timestamp) ? { timestamp, signature } : null;
}
export type VerifyWebhookOptions = {
  nowSeconds: number;
  toleranceSeconds?: number;
};
/** Constant-time verification with caller-supplied clock and ±tolerance window. */
export function verifyWebhookSignature(
  secret: string,
  header: string,
  body: string,
  options: VerifyWebhookOptions,
): boolean {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("secret must be a non-empty string");
  }
  if (typeof header !== "string") throw new Error("header must be a string");
  if (typeof body !== "string") throw new Error("body must be a string");
  const rawOptions: unknown = options;
  if (rawOptions === null || typeof rawOptions !== "object") {
    throw new Error("nowSeconds is required");
  }
  if (
    typeof options.nowSeconds !== "number" ||
    !Number.isSafeInteger(options.nowSeconds) ||
    options.nowSeconds < 0
  ) {
    throw new Error("nowSeconds must be a non-negative safe integer");
  }
  const toleranceSeconds =
    options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (
    typeof toleranceSeconds !== "number" ||
    !Number.isSafeInteger(toleranceSeconds) ||
    toleranceSeconds < 0
  ) {
    throw new Error("toleranceSeconds must be a non-negative safe integer");
  }
  const parsed = parseSignatureHeader(header);
  if (
    !parsed ||
    Math.abs(options.nowSeconds - parsed.timestamp) > toleranceSeconds
  ) {
    return false;
  }
  const expected = hmacSha256Hex(secret, `${parsed.timestamp}.${body}`);
  return constantTimeEqual(parsed.signature, expected);
}
