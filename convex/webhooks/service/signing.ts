// Web Crypto HMAC-SHA-256 webhook payload signing and verification.
import { DEFAULT_WEBHOOK_TOLERANCE_SECONDS } from "../../../shared/webhook";

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const subtle = crypto.subtle;
  const encoder = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await subtle.sign("HMAC", key, encoder.encode(message));
  return bytesToHex(new Uint8Array(signature));
}

/** Signs `"<timestamp>.<body>"` as `t=<timestamp>,v1=<hex hmac>`. */
export async function signWebhookPayload(
  secret: string,
  timestamp: number,
  body: string,
): Promise<string> {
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
  return `t=${timestamp},v1=${await hmacSha256Hex(secret, `${timestamp}.${body}`)}`;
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

/** Web Crypto HMAC verification with caller-supplied clock and ±tolerance. */
export async function verifyWebhookSignature(
  secret: string,
  header: string,
  body: string,
  options: VerifyWebhookOptions,
): Promise<boolean> {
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
  const expected = await hmacSha256Hex(secret, `${parsed.timestamp}.${body}`);
  return constantTimeEqual(parsed.signature, expected);
}
