import { describe, expect, test } from "vitest";
import type { Doc } from "../convex/_generated/dataModel";
import { createAuthOptions } from "../convex/auth";
import type { ModerationTargetType as QueueModerationTargetType } from "../convex/content/moderationQueue";
import schema from "../convex/schema";

type ModerationTargetType = Doc<"moderationTasks">["targetType"];

const SUPPORTED_TARGET_TYPES = [
  "eventType",
  "catalogResource",
  "catalogMaterial",
  "booking",
  "commsMessage",
  "fileRecord",
] as const satisfies readonly ModerationTargetType[];

// Compile-time guards: all six unified targets are accepted by both the
// schema-derived document type and the moderation queue helper type.
const supportedCommsTarget: ModerationTargetType = "commsMessage";
const supportedFileTarget: ModerationTargetType = "fileRecord";
const supportedQueueCommsTarget: QueueModerationTargetType = "commsMessage";
const supportedQueueFileTarget: QueueModerationTargetType = "fileRecord";
void supportedCommsTarget;
void supportedFileTarget;
void supportedQueueCommsTarget;
void supportedQueueFileTarget;

type EnvKey =
  | "BETTER_AUTH_SECRET"
  | "CURRENT_SITE_URL"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
  | "VITE_ENV";

async function withEnvValues<T>(
  values: Partial<Record<EnvKey, string | undefined>>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const previous = new Map<EnvKey, string | undefined>();
  for (const [key, value] of Object.entries(values) as Array<
    [EnvKey, string | undefined]
  >) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("schema moderationTasks target union", () => {
  test("schema validator accepts all six supported target types", () => {
    const table = schema.tables.moderationTasks as unknown as {
      validator: {
        fields: {
          targetType: {
            kind?: string;
            members?: Array<{ kind?: string; value?: string }>;
          };
        };
      };
    };
    const targetTypeValidator = table.validator.fields.targetType;
    expect(targetTypeValidator.kind).toBe("union");
    expect(targetTypeValidator.members?.map((member) => member.value)).toEqual([
      ...SUPPORTED_TARGET_TYPES,
    ]);
  });

  test("moderationTasks schema drops the unused terminalAt field", () => {
    const table = schema.tables.moderationTasks as unknown as {
      validator: { fields: Record<string, unknown> };
    };
    expect(Object.keys(table.validator.fields)).not.toContain("terminalAt");
  });

  test("commsMessages and fileRecords schema include moderationTaskId", () => {
    const commsMessages = schema.tables.commsMessages as unknown as {
      validator: { fields: Record<string, unknown> };
    };
    const fileRecords = schema.tables.fileRecords as unknown as {
      validator: { fields: Record<string, unknown> };
    };
    expect(commsMessages.validator.fields.moderationTaskId).toMatchObject({
      kind: "id",
      isOptional: "optional",
      tableName: "moderationTasks",
    });
    expect(fileRecords.validator.fields.moderationTaskId).toMatchObject({
      kind: "id",
      isOptional: "optional",
      tableName: "moderationTasks",
    });
  });
});

describe("schema userProfile platformAdmin denormalization", () => {
  test("declares optional platformAdmin field and by_platformAdmin index additively", () => {
    const table = schema.tables.userProfile as unknown as {
      validator: {
        fields: Record<string, { kind?: string; isOptional?: string }>;
      };
      indexes: ReadonlyArray<{
        indexDescriptor: string;
        fields: ReadonlyArray<string>;
      }>;
    };
    expect(table.validator.fields.platformAdmin).toMatchObject({
      kind: "boolean",
      isOptional: "optional",
    });
    expect(table.validator.fields.privileges).toMatchObject({
      kind: "array",
      isOptional: "optional",
    });
    const byUser = table.indexes.find(
      (index) => index.indexDescriptor === "by_userId",
    );
    expect(byUser?.fields).toEqual(["userId"]);
    const byPlatformAdmin = table.indexes.find(
      (index) => index.indexDescriptor === "by_platformAdmin",
    );
    expect(byPlatformAdmin?.fields).toEqual(["platformAdmin"]);
  });
});

describe("createAuthOptions email verification delivery", () => {
  test("registers no emailVerification send callback (verified bootstrap cannot be reached via signup HTTP)", async () => {
    await withEnvValues(
      {
        BETTER_AUTH_SECRET: "test-secret-value-0123456789",
        CURRENT_SITE_URL: "https://auth-review.example.test",
        VITE_ENV: "preview",
      },
      () => {
        const options = createAuthOptions({} as never) as {
          emailVerification?: unknown;
          emailAndPassword?: { requireEmailVerification?: boolean };
        };
        // This is why test/identityEntrypointJourney.test.ts exercises the
        // verified branch through the onCreate trigger handler instead of a
        // pure HTTP verify-email journey: Better Auth only mints a
        // verification token inside a configured send callback.
        expect(options.emailVerification).toBeUndefined();
        expect(options.emailAndPassword?.requireEmailVerification).toBe(false);
      },
    );
  });
});

describe("createAuthOptions BETTER_AUTH_SECRET enforcement", () => {
  test("throws a clear error when BETTER_AUTH_SECRET is missing or empty and restores env", async () => {
    const before = process.env.BETTER_AUTH_SECRET;

    await withEnvValues({ BETTER_AUTH_SECRET: undefined }, () => {
      expect(() => createAuthOptions({} as never)).toThrow(
        /BETTER_AUTH_SECRET is not configured/,
      );
    });
    expect(process.env.BETTER_AUTH_SECRET).toBe(before);

    await withEnvValues({ BETTER_AUTH_SECRET: "" }, () => {
      expect(() => createAuthOptions({} as never)).toThrow(
        /BETTER_AUTH_SECRET is not configured/,
      );
    });
    expect(process.env.BETTER_AUTH_SECRET).toBe(before);

    await withEnvValues({ BETTER_AUTH_SECRET: "   " }, () => {
      expect(() => createAuthOptions({} as never)).toThrow(
        /BETTER_AUTH_SECRET is not configured/,
      );
    });
    expect(process.env.BETTER_AUTH_SECRET).toBe(before);
  });

  test("succeeds with a configured secret and restores env", async () => {
    const before = process.env.BETTER_AUTH_SECRET;

    await withEnvValues(
      {
        BETTER_AUTH_SECRET: "  test-secret-value-0123456789\n",
        CURRENT_SITE_URL: "  https://auth-review.example.test  ",
        VITE_ENV: "production",
        GOOGLE_CLIENT_ID: "google-id",
        GOOGLE_CLIENT_SECRET: "google-secret",
      },
      () => {
        const options = createAuthOptions({} as never) as {
          baseURL?: string;
          secret?: string;
        };
        expect(options.secret).toBe("test-secret-value-0123456789");
        expect(options.baseURL).toBe("https://auth-review.example.test");
      },
    );
    expect(process.env.BETTER_AUTH_SECRET).toBe(before);
  });
});
