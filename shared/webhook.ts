// Pure webhook signing kernel: sync SHA-256 + HMAC-SHA256 over UTF-8 bytes,
// signature header formatting, and constant-time verification. No clocks:
// callers pass timestamps explicitly.

export const WEBHOOK_SIGNATURE_HEADER = "x-fablab-signature";
export const WEBHOOK_EVENT_HEADER = "x-fablab-event";
export const WEBHOOK_EVENT_ID_HEADER = "x-fablab-event-id";
export const WEBHOOK_DELIVERY_HEADER = "x-fablab-delivery";

export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

function parseIPv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isSafeInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isBlockedIPv4(octets: readonly number[]): boolean {
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 unspecified / "this" network
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192) {
    if (b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
    if (b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
    if (b === 31 && c === 196) return true; // 192.31.196.0/24 AS112-v4
    if (b === 52 && c === 193) return true; // 192.52.193.0/24 AMT
    if (b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay anycast
    if (b === 168) return true; // 192.168.0.0/16 private
    if (b === 175 && c === 48) return true; // 192.175.48.0/24 Direct Delegation AS112
  }
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  if (a === 255) return true; // 255.255.255.255 broadcast (covered above)
  return false;
}

function parseIPv6(hostRaw: string): number[] | null {
  let text = hostRaw.trim().toLowerCase();
  if (text.startsWith("[") && text.endsWith("]")) {
    text = text.slice(1, -1);
  }
  if (!text.includes(":") || text.includes("%")) return null;
  // Convert an embedded dotted IPv4 tail (e.g. ::ffff:127.0.0.1) to two
  // hex groups so the rest of the parser only sees 16-bit groups.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIPv4(tail);
    if (!octets) return null;
    const high = ((octets[0] as number) << 8) | (octets[1] as number);
    const low = ((octets[2] as number) << 8) | (octets[3] as number);
    text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const firstDouble = text.indexOf("::");
  if (firstDouble !== -1 && firstDouble !== text.lastIndexOf("::")) {
    return null;
  }
  const parseGroup = (part: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    return Number.parseInt(part, 16);
  };
  let groups: number[];
  if (firstDouble === -1) {
    const parts = text.split(":");
    if (parts.length !== 8) return null;
    const parsed: number[] = [];
    for (const part of parts) {
      const value = parseGroup(part);
      if (value === null) return null;
      parsed.push(value);
    }
    groups = parsed;
  } else {
    const leftText = text.slice(0, firstDouble);
    const rightText = text.slice(firstDouble + 2);
    const leftParts = leftText === "" ? [] : leftText.split(":");
    const rightParts = rightText === "" ? [] : rightText.split(":");
    if (leftParts.includes("") || rightParts.includes("")) return null;
    if (leftParts.length + rightParts.length >= 8) return null;
    const parsedLeft: number[] = [];
    for (const part of leftParts) {
      const value = parseGroup(part);
      if (value === null) return null;
      parsedLeft.push(value);
    }
    const parsedRight: number[] = [];
    for (const part of rightParts) {
      const value = parseGroup(part);
      if (value === null) return null;
      parsedRight.push(value);
    }
    const missing = 8 - parsedLeft.length - parsedRight.length;
    groups = [
      ...parsedLeft,
      ...new Array<number>(missing).fill(0),
      ...parsedRight,
    ];
  }
  return groups;
}

/**
 * True when a resolved DNS address is in a special-use/non-public IPv4 or
 * IPv6 range (same policy as validateWebhookUrl). Malformed/empty input is
 * treated as blocked (fail closed); all IPv4-mapped/translated/compatible
 * IPv6 forms are blocked because those transition prefixes are non-public.
 */
export function isBlockedResolvedIpAddress(address: string): boolean {
  if (typeof address !== "string") return true;
  const trimmed = address.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.includes(":")) {
    const groups = parseIPv6(trimmed);
    if (!groups) return true;
    return isBlockedIPv6(groups);
  }
  const octets = parseIPv4(trimmed);
  if (!octets) return true;
  return isBlockedIPv4(octets);
}

/**
 * Validate every resolved address for a hostname against the shared SSRF
 * policy. Throws on empty results, invalid entries, or any blocked address.
 * Returns trimmed, normalized addresses (callers should use the returned
 * values rather than the untrusted resolver output).
 */
export function validateResolvedAddresses(
  hostname: string,
  addresses: readonly string[],
): string[] {
  if (typeof hostname !== "string" || hostname.trim().length === 0) {
    throw new Error("hostname must be a non-empty string");
  }
  if (!Array.isArray(addresses)) {
    throw new Error("resolved addresses must be an array");
  }
  if (addresses.length === 0) {
    throw new Error(`DNS resolution for ${hostname} returned no addresses`);
  }
  const normalized: string[] = [];
  for (const address of addresses) {
    if (typeof address !== "string" || address.trim().length === 0) {
      throw new Error(
        `DNS resolution for ${hostname} returned an invalid address`,
      );
    }
    const trimmed = address.trim();
    if (isBlockedResolvedIpAddress(trimmed)) {
      throw new Error(
        `Resolved address ${trimmed} for ${hostname} is blocked (local, private, or special-use IP range)`,
      );
    }
    normalized.push(trimmed);
  }
  return normalized;
}

function isBlockedIPv6(groups: readonly number[]): boolean {
  if (groups.length !== 8) return true;
  const g = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const [g0, g1, g2, g3, g4, g5] = g;
  // Fail closed for everything outside global unicast 2000::/3 (RFC 4291
  // §2.5.1 / RFC 6890): reserved one-site-prefix-adjacent ranges (4000::/3),
  // unallocated future ranges (f000::/4-ish), ULA/link-local/site-local/
  // multicast, NAT64 (64:ff9b::/96), mapped/translated/compatible forms
  // (::ffff:…), and documentation/discards outside 2000::/3 are all blocked
  // before any special-range exception can accidentally allow them. The
  // special-range checks below only run inside 2000::/3.
  if ((g0 & 0xe000) !== 0x2000) return true;
  // ::/96 deprecated IPv4-compatible (includes ::/128 unspecified and
  // ::1/128 loopback): block the whole prefix.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return true;
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0) {
    // ::ffff:0:0/96 IPv4-mapped: block all mapped forms.
    if (g4 === 0 && g5 === 0xffff) return true;
    // ::ffff:0:0:0/96 IPv4-translated: block the whole prefix (including
    // ::ffff:0:127.0.0.1 loopback and public embedded IPv4 forms).
    if (g4 === 0xffff && g5 === 0) return true;
  }
  // 64:ff9b::/96 NAT64 and 64:ff9b:1::/48 local-use NAT64.
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 1) return true; // 64:ff9b:1::/48
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true; // /96
  }
  // 100::/64 discard-only prefix.
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  if (g0 === 0x2001) {
    // 2001::/23 IETF protocol assignments (Teredo, benchmarking, ORCHIDv2...).
    if ((g1 & 0xfe00) === 0) return true;
    if (g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  }
  if (g0 === 0x2002) return true; // 2002::/16 6to4
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return true; // 3fff::/20 documentation
  if (g0 === 0x5f00) return true; // 5f00::/16 SRv6 SIDs
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Validates and canonicalizes an outbound webhook URL (pure; no DNS).
 * Requires https, rejects credentials/control characters, local/private
 * hostname suffixes (single-label, localhost/.local/.internal/.home.arpa/
 * .lan/.corp/.intranet/.private/.home/.test/.invalid), and non-public
 * IPv4/IPv6 literals (RFC 6890 special-purpose ranges, IETF protocol
 * assignments 2001::/23, NAT64/Teredo/6to4/documentation 3fff::/20 and
 * 2001:db8::/32/benchmarking/ULA/link-local/site-local/multicast, SRv6 5f00::/16,
 * deprecated IPv4-compatible ::/96, IPv4-mapped ::ffff:0:0/96, and
 * IPv4-translated ::ffff:0:0:0/96). IPv6 literals outside global unicast
 * 2000::/3 are blocked fail-closed. Returns the canonical URL.
 *
 * Residual DNS-rebinding risk: this pure validator performs no DNS lookup.
 * Delivery resolves hostnames through node:dns or fetch-based DNS-over-HTTPS
 * and validates every resolved address (fail closed) before sending, but the
 * normal HTTP connection re-resolves unless pinned to the validated address.
 * Callers must not treat this function as a substitute for network-level
 * egress controls.
 */
export function validateWebhookUrl(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("url must be a string");
  }
  if (/[\p{Cc}]/u.test(raw)) {
    throw new Error("url must not contain control characters");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("url must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("url must be a valid https URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("url must use https");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("url must not contain credentials");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new Error("url must include a hostname");
  }
  if (hostname.startsWith("[") || hostname.includes(":")) {
    const groups = parseIPv6(hostname);
    if (!groups) {
      throw new Error("url host must be a valid IPv6 address");
    }
    if (isBlockedIPv6(groups)) {
      throw new Error("url host must not be a local or private address");
    }
    return parsed.toString();
  }
  // Strip ALL trailing dots for suffix checks: "printer.local.." must not
  // evade the suffix checks below by leaving a trailing dot after one slice.
  // IPv4 literals use the canonical single-dot form only, so "1.2.3.4.."
  // remains an invalid IPv4 literal rather than canonicalizing to 1.2.3.4.
  const unbracketed = hostname.replace(/\.+$/, "");
  const ipv4Host = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (/^[\d.]+$/.test(ipv4Host)) {
    const octets = parseIPv4(ipv4Host);
    if (!octets) {
      throw new Error("url host must be a valid IPv4 address");
    }
    if (isBlockedIPv4(octets)) {
      throw new Error("url host must not be a local or private address");
    }
    return parsed.toString();
  }
  const blockedHostnameSuffixes = [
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
  if (
    !unbracketed ||
    unbracketed === "localhost" ||
    !unbracketed.includes(".") ||
    blockedHostnameSuffixes.some((suffix) => unbracketed.endsWith(suffix))
  ) {
    throw new Error("url host must not be a local or private address");
  }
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
  if (!Array.isArray(bytes)) {
    throw new Error(`${field} must be an array of bytes`);
  }
  for (const byte of bytes) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new Error(`${field} must contain integers in [0, 255]`);
    }
  }
}

/** Pure UTF-8 encoder (lone surrogates become U+FFFD). */
function utf8Encode(input: string): number[] {
  if (typeof input !== "string") {
    throw new Error("input must be a string");
  }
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
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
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

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function sha256Bytes(bytes: readonly number[]): number[] {
  assertByteArray(bytes, "bytes");
  const bitLength = bytes.length * 8;
  if (!Number.isSafeInteger(bitLength)) {
    throw new Error("input is too large to hash");
  }
  const padded = [...bytes];
  padded.push(0x80);
  while (padded.length % SHA256_BLOCK_BYTES !== 56) padded.push(0);
  const highBits = Math.floor(bitLength / 0x100000000) >>> 0;
  const lowBits = bitLength >>> 0;
  for (let shift = 24; shift >= 0; shift -= 8) {
    padded.push((highBits >>> shift) & 0xff);
  }
  for (let shift = 24; shift >= 0; shift -= 8) {
    padded.push((lowBits >>> shift) & 0xff);
  }

  const hash = [...SHA256_H0];
  const w = new Array<number>(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const base = offset + i * 4;
      w[i] =
        (((padded[base] as number) << 24) |
          ((padded[base + 1] as number) << 16) |
          ((padded[base + 2] as number) << 8) |
          (padded[base + 3] as number)) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] as number;
      const w2 = w[i - 2] as number;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ ((w15 >>> 3) & 0x1fffffff);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ ((w2 >>> 10) & 0x3fffff);
      w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) >>> 0;
    }
    let a = hash[0] as number;
    let b = hash[1] as number;
    let c = hash[2] as number;
    let d = hash[3] as number;
    let e = hash[4] as number;
    let f = hash[5] as number;
    let g = hash[6] as number;
    let h = hash[7] as number;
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
    hash[0] = ((hash[0] as number) + a) >>> 0;
    hash[1] = ((hash[1] as number) + b) >>> 0;
    hash[2] = ((hash[2] as number) + c) >>> 0;
    hash[3] = ((hash[3] as number) + d) >>> 0;
    hash[4] = ((hash[4] as number) + e) >>> 0;
    hash[5] = ((hash[5] as number) + f) >>> 0;
    hash[6] = ((hash[6] as number) + g) >>> 0;
    hash[7] = ((hash[7] as number) + h) >>> 0;
  }
  const out: number[] = [];
  for (const word of hash) {
    out.push(
      (word >>> 24) & 0xff,
      (word >>> 16) & 0xff,
      (word >>> 8) & 0xff,
      word & 0xff,
    );
  }
  return out;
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
  for (let i = 0; i < SHA256_BLOCK_BYTES; i++) {
    inner[i] = (keyBlock[i] as number) ^ 0x36;
  }
  for (let i = 0; i < message.length; i++) {
    inner[SHA256_BLOCK_BYTES + i] = message[i] as number;
  }
  const innerHash = sha256Bytes(inner);
  const outer = new Array<number>(SHA256_BLOCK_BYTES + innerHash.length);
  for (let i = 0; i < SHA256_BLOCK_BYTES; i++) {
    outer[i] = (keyBlock[i] as number) ^ 0x5c;
  }
  for (let i = 0; i < innerHash.length; i++) {
    outer[SHA256_BLOCK_BYTES + i] = innerHash[i] as number;
  }
  return sha256Bytes(outer);
}

/** SHA-256 of the UTF-8 encoding of `input`, as lowercase hex. */
export function sha256Hex(input: string): string {
  return sha256HexBytes(utf8Encode(input));
}

/** SHA-256 of raw bytes (each integer in [0, 255]), as lowercase hex. */
export function sha256HexBytes(bytes: readonly number[]): string {
  return bytesToHex(sha256Bytes(bytes));
}

/** HMAC-SHA256 of the UTF-8 encodings of `secret` and `message`, lowercase hex. */
export function hmacSha256Hex(secret: string, message: string): string {
  return hmacSha256HexBytes(utf8Encode(secret), utf8Encode(message));
}

/** HMAC-SHA256 over raw byte arrays, as lowercase hex. */
export function hmacSha256HexBytes(
  key: readonly number[],
  message: readonly number[],
): string {
  return bytesToHex(hmacSha256Bytes(key, message));
}

/**
 * Signs `"<timestamp>.<body>"` and formats the standard webhook signature
 * header: `t=<timestamp>,v1=<hex hmac>`.
 */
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
  if (typeof body !== "string") {
    throw new Error("body must be a string");
  }
  const signature = hmacSha256Hex(secret, `${timestamp}.${body}`);
  return `t=${timestamp},v1=${signature}`;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

interface ParsedSignatureHeader {
  timestamp: number;
  signature: string;
}

function parseSignatureHeader(header: string): ParsedSignatureHeader | null {
  if (typeof header !== "string" || header.length === 0) return null;
  const parts = header.split(",");
  let timestampText: string | null = null;
  let signature: string | null = null;
  for (const rawPart of parts) {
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
  if (!Number.isSafeInteger(timestamp)) return null;
  return { timestamp, signature };
}

export interface VerifyWebhookOptions {
  /** Current time in seconds (required; the kernel never reads clocks). */
  nowSeconds: number;
  /** Maximum allowed absolute clock skew in seconds (default 300). */
  toleranceSeconds?: number;
}

/**
 * Verifies a signature header produced by `signWebhookPayload` using
 * constant-time digest comparison and enforcing timestamp freshness against
 * the caller-supplied clock (default ±300s tolerance, covering future skew).
 * Malformed headers return false; invalid argument types or options throw.
 */
export function verifyWebhookSignature(
  secret: string,
  header: string,
  body: string,
  options: VerifyWebhookOptions,
): boolean {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("secret must be a non-empty string");
  }
  if (typeof header !== "string") {
    throw new Error("header must be a string");
  }
  if (typeof body !== "string") {
    throw new Error("body must be a string");
  }
  if (options === null || typeof options !== "object") {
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
    options.toleranceSeconds === undefined
      ? DEFAULT_WEBHOOK_TOLERANCE_SECONDS
      : options.toleranceSeconds;
  if (
    typeof toleranceSeconds !== "number" ||
    !Number.isSafeInteger(toleranceSeconds) ||
    toleranceSeconds < 0
  ) {
    throw new Error("toleranceSeconds must be a non-negative safe integer");
  }
  const parsed = parseSignatureHeader(header);
  if (!parsed) return false;
  if (Math.abs(options.nowSeconds - parsed.timestamp) > toleranceSeconds) {
    return false;
  }
  const expected = hmacSha256Hex(secret, `${parsed.timestamp}.${body}`);
  return constantTimeEqual(parsed.signature, expected);
}
