import migrations from "@convex-dev/migrations/convex.config.js";
import presence from "@convex-dev/presence/convex.config.js";
import rateLimiter from "@convex-dev/rate-limiter/convex.config.js";
import resend from "@convex-dev/resend/convex.config.js";
import workpool from "@convex-dev/workpool/convex.config.js";
import { defineApp } from "convex/server";
import { v } from "convex/values";
import betterAuth from "./betterAuth/convex.config";

const app = defineApp({
  env: {
    CURRENT_SITE_URL: v.optional(v.string()),
    OAUTH_PROXY_PRODUCTION_URL: v.optional(v.string()),
    OAUTH_PROXY_SECRET: v.optional(v.string()),
    OAUTH_PROXY_ALLOWED_ORIGINS: v.optional(v.string()),
    VITE_ENV: v.optional(v.string()),
    BETTER_AUTH_SECRET: v.optional(v.string()),
    GOOGLE_CLIENT_ID: v.optional(v.string()),
    GOOGLE_CLIENT_SECRET: v.optional(v.string()),
    PLATFORM_ADMIN_EMAILS: v.optional(v.string()),
    OPENAI_API_KEY: v.optional(v.string()),
    RESEND_API_KEY: v.optional(v.string()),
    RESEND_WEBHOOK_SECRET: v.optional(v.string()),
    RESEND_TEST_MODE: v.optional(v.string()),
    ALLOW_UNMODERATED_TEXT: v.optional(v.string()),
    ALLOW_UNMODERATED_FILES: v.optional(v.string()),
    ENABLE_DUMMY_SEEDER: v.optional(v.string()),
    CONVEX_DEPLOYMENT: v.optional(v.string()),
  },
});
app.use(betterAuth);
app.use(presence);
app.use(rateLimiter);
app.use(migrations);
app.use(resend);
app.use(workpool, { name: "moderationWorkpool" });
app.use(workpool, { name: "webhookWorkpool" });

export default app;
