// Stateful data migrations powered by @convex-dev/migrations.
import { Migrations } from "@convex-dev/migrations";
import { components } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import schema from "./schema";

export const migrations = new Migrations(components.migrations, {
  schema,
  internalMutation,
});

/** Heal legacy platformAdmin booleans from the source privileges array. */
export const backfillProfilePlatformAdminFlags = migrations.define({
  table: "userProfile",
  migrateOne: (_ctx, profile) => {
    const nextPlatformAdmin = (profile.privileges ?? []).includes(
      "platform.admin",
    );
    if (profile.platformAdmin === nextPlatformAdmin) return undefined;
    return { platformAdmin: nextPlatformAdmin };
  },
});

export const run = migrations.runner();
