import type { GenericCtx } from "@convex-dev/better-auth";
import { betterAuth } from "better-auth/minimal";
import type { DataModel } from "../_generated/dataModel";
import { createAuthSchemaOptions } from "../auth";

// Export a static, env-free instance strictly for Better Auth CLI schema
// generation inside the isolated `betterAuth` component. Runtime requests
// always use `createAuth` in `convex/auth.ts`, which enforces
// `BETTER_AUTH_SECRET` and origin validation. Passing a non-default
// placeholder secret prevents Better Auth's eager `validateSecret` check from
// firing an unhandled rejection if this module is imported with
// `NODE_ENV=production` inside the isolated component.
export const auth = betterAuth({
  ...createAuthSchemaOptions({} as GenericCtx<DataModel>),
  secret: "better-auth-schema-generation-placeholder-secret",
});
