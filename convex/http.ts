import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { authComponent, createAuth } from "./auth";
import { createResendClient } from "./notify/resend";

const MAX_RESEND_WEBHOOK_BYTES = 262_144;

const http = httpRouter();

authComponent.registerRoutes(http, createAuth);

// Resend delivery-event webhook. Verification and parsing happen inside the
// Resend component; return generic errors without leaking configuration or
// verification details. A fresh client is built per request so the current
// webhook secret is used (rotation does not require an isolate reload).
http.route({
  path: "/resend-webhook",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    if (!process.env.RESEND_WEBHOOK_SECRET) {
      return new Response("Not found", { status: 404 });
    }

    const contentLength = req.headers.get("content-length");
    if (contentLength !== null) {
      const parsedLength = Number(contentLength);
      if (
        Number.isFinite(parsedLength) &&
        parsedLength > MAX_RESEND_WEBHOOK_BYTES
      ) {
        return new Response("Payload too large", { status: 413 });
      }
    }

    try {
      const resend = createResendClient();
      return await resend.handleResendEventWebhook(ctx, req);
    } catch {
      return new Response("Invalid webhook request", { status: 400 });
    }
  }),
});

export default http;
