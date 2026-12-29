import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { authComponent, createAuth } from "./auth";
import { getResendConfig } from "./lib/config";
import { createResendClient } from "./notify/resend";

const MAX_RESEND_WEBHOOK_BYTES = 262_144;

const http = httpRouter();

// Register auth routes lazily so Convex module analysis does not require
// runtime secrets (`BETTER_AUTH_SECRET`, `CURRENT_SITE_URL`) during deploy.
authComponent.registerRoutesLazy(http, createAuth);

async function readBodyWithinLimit(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; raw: string } | { ok: false }> {
  if (req.body === null) {
    return { ok: true, raw: "" };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors on an oversized request body.
        }
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, raw: new TextDecoder().decode(combined) };
}

/**
 * The Resend component verifies Svix signatures through `standardwebhooks`
 * and then runs its mutation callback. Signature/header/timestamp failures and
 * malformed JSON bodies are verification errors (400); failures after a valid
 * verified payload (e.g. the component mutation or callback failing) are
 * internal errors (500).
 */
function isWebhookVerificationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error.name === "WebhookVerificationError" ||
    error.name === "ExtendableError" ||
    error instanceof SyntaxError
  ) {
    return true;
  }
  return (
    error.message === "Missing required headers" ||
    error.message === "No matching signature found" ||
    error.message === "Invalid Signature Headers" ||
    error.message.startsWith("Message timestamp too") ||
    error.message === "Secret can't be empty."
  );
}

// Resend delivery-event webhook. Verification and parsing happen inside the
// Resend component; return generic errors without leaking configuration or
// verification details. A fresh client is built per request so the current
// webhook secret is used (rotation does not require an isolate reload).
http.route({
  path: "/resend-webhook",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    if (!getResendConfig().webhookSecret) {
      return new Response("Not found", { status: 404 });
    }

    // Fast path for a valid content-length; malformed/negative/missing headers
    // are ignored and the actual streamed body is still enforced below.
    const contentLength = req.headers.get("content-length");
    if (contentLength !== null) {
      const trimmedLength = contentLength.trim();
      if (/^\d+$/.test(trimmedLength)) {
        const parsedLength = Number(trimmedLength);
        if (
          Number.isFinite(parsedLength) &&
          parsedLength > MAX_RESEND_WEBHOOK_BYTES
        ) {
          return new Response("Payload too large", { status: 413 });
        }
      }
    }

    const body = await readBodyWithinLimit(req, MAX_RESEND_WEBHOOK_BYTES);
    if (!body.ok) {
      return new Response("Payload too large", { status: 413 });
    }
    const boundedRequest = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: body.raw,
    });

    try {
      const resend = createResendClient();
      return await resend.handleResendEventWebhook(ctx, boundedRequest);
    } catch (error) {
      if (isWebhookVerificationError(error)) {
        return new Response("Invalid webhook request", { status: 400 });
      }
      return new Response("Webhook processing failed", { status: 500 });
    }
  }),
});

export default http;
