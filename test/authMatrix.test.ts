import { type Dirent, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { resolveTestSubject, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Auth-matrix fixtures create benign event/catalog/booking content; text
// moderation itself is exercised fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = {
  query: Ctx["t"]["query"];
  mutation: Ctx["t"]["mutation"];
  action: Ctx["t"]["action"];
};

type MatrixActors = {
  anon: Actor;
  member: Actor;
  owner: Actor;
  platformAdminMember: Actor;
  staff: Actor;
  suspendedProfile: Actor;
  expiredBan: Actor;
  nonMember: Actor;
  otherOrgMember: Actor;
};

type MatrixFixture = {
  ctx: Ctx;
  organizationId: Id<"organizations">;
  otherOrganizationId: Id<"organizations">;
  victimMembershipId: Id<"memberships">;
  occurrenceId: Id<"occurrences">;
  materialId: Id<"catalogMaterials">;
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
  uploadStorageId: Id<"_storage">;
  memberFileId: Id<"fileRecords">;
  nextUnique: (prefix: string) => string;
  actors: MatrixActors;
};

type EndpointAccess = "member" | "staffOnly" | "ownerOrAdmin" | "ownerOnly";

type EndpointCase = {
  ref: string;
  access: EndpointAccess;
  call: (actor: Actor, fx: MatrixFixture) => Promise<unknown>;
  assertAllowed?: (result: unknown, fx: MatrixFixture) => void;
  expiredBanAllowed?: boolean;
};

async function profileBySubject(
  ctx: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const profile = await ctx.run(async (c) =>
    c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx, subject)),
      )
      .first(),
  );
  if (!profile) throw new Error(`Missing profile ${subject}`);
  return profile._id;
}

async function setupMatrix(): Promise<MatrixFixture> {
  const ctx = await setupUsers();
  const { organizationId } = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "Auth Matrix Lab", slug: "auth-matrix-lab" },
  );

  const inviteAndAccept = async (
    accepter: Pick<Actor, "mutation">,
    email: string,
  ) => {
    const { invitationId } = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email, role: "member" },
    );
    await accepter.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });
  };
  await inviteAndAccept(ctx.tHarley, "delivered+harley@resend.dev");
  await inviteAndAccept(ctx.tAera, "delivered+aera@resend.dev");

  const seeded = await ctx.t.run(async (c) => {
    const makerId = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx.t, "3")),
      )
      .first()
      .then((p) => {
        if (!p) throw new Error("Missing maker profile");
        return p._id;
      });
    const staffId = await c.db.insert("userProfile", {
      userId: "ws-d-staff",
      name: "Matrix Staff",
      email: "matrix-staff@example.test",
      privileges: [],
      accountStatus: "active",
    });
    const suspendedId = await c.db.insert("userProfile", {
      userId: "ws-d-suspended",
      name: "Matrix Suspended",
      email: "matrix-suspended@example.test",
      privileges: [],
      accountStatus: "suspended",
    });
    const expiredId = await c.db.insert("userProfile", {
      userId: "ws-d-expired-ban",
      name: "Matrix Expired Ban",
      email: "matrix-expired@example.test",
      privileges: [],
      accountStatus: "suspended",
      banExpiresAt: Date.now() - 60_000,
    });
    await c.db.insert("userProfile", {
      userId: "ws-d-non-member",
      name: "Matrix Non Member",
      email: "matrix-nonmember@example.test",
      privileges: [],
      accountStatus: "active",
    });
    await c.db.insert("userProfile", {
      userId: "ws-d-other-org",
      name: "Matrix Other Org",
      email: "matrix-other@example.test",
      privileges: ["org.create"],
      accountStatus: "active",
    });
    const victimId = await c.db.insert("userProfile", {
      userId: "ws-d-victim",
      name: "Matrix Victim",
      email: "matrix-victim@example.test",
      privileges: [],
      accountStatus: "active",
    });
    for (const userProfileId of [staffId, suspendedId, expiredId, victimId]) {
      await c.db.insert("memberships", {
        organizationId,
        userProfileId,
        role: userProfileId === staffId ? "staff" : "member",
        status: "active",
      });
    }
    const victimMembership = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", organizationId).eq("userProfileId", victimId),
      )
      .first();
    if (!victimMembership) throw new Error("Missing victim membership");
    return {
      makerId,
      staffId,
      victimMembershipId: victimMembership._id,
    };
  });

  const harleyId = await profileBySubject(ctx.t, "1");
  const aeraId = await profileBySubject(ctx.t, "2");

  const tOther = ctx.t.withIdentity({
    subject: "ws-d-other-org",
    name: "Matrix Other Org",
  });
  const { organizationId: otherOrganizationId } = await tOther.mutation(
    api.identity.organizations.createOrganization,
    { name: "Auth Matrix Other Org", slug: "auth-matrix-other-org" },
  );

  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Auth Matrix Workshop",
      slug: "auth-matrix-workshop",
      description: "Auth matrix workshop",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 10,
    },
  );
  const startTime = Date.now() + 7 * 86_400_000;
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId,
      startsAt: startTime,
      endsAt: startTime + 3_600_000,
    },
  );
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name: "Auth Matrix PLA",
      category: "Filament",
      unit: "g",
      initialStockMilli: 1000,
    },
  );

  const chatAndFiles = await ctx.t.run(async (c) => {
    const conversationId = await c.db.insert("commsConversations", {
      organizationId,
      title: "Auth Matrix Chat",
      kind: "channel",
      visibility: "private",
      createdBy: seeded.makerId,
      archived: false,
    });
    const threadId = await c.db.insert("commsThreads", {
      organizationId,
      conversationId,
      title: "General",
      createdBy: seeded.makerId,
      archived: false,
      messageCount: 0,
    });
    for (const userProfileId of [
      seeded.makerId,
      harleyId,
      aeraId,
      seeded.staffId,
    ]) {
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId,
        userProfileId,
      });
    }
    const uploadStorageId = await c.storage.store(
      new Blob(["matrix upload"], { type: "image/png" }),
    );
    const memberStorageId = await c.storage.store(
      new Blob(["member clean"], { type: "image/png" }),
    );
    const memberFileId = await c.db.insert("fileRecords", {
      organizationId,
      storageId: memberStorageId,
      originalName: "member-clean.png",
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "clean",
      uploadedBy: harleyId,
    });
    return { conversationId, threadId, uploadStorageId, memberFileId };
  });

  let sequence = 0;
  const actors: MatrixActors = {
    anon: ctx.t,
    member: ctx.tHarley,
    owner: ctx.tMaker,
    platformAdminMember: ctx.tAera,
    staff: ctx.t.withIdentity({
      subject: "ws-d-staff",
      name: "Matrix Staff",
    }),
    suspendedProfile: ctx.t.withIdentity({
      subject: "ws-d-suspended",
      name: "Matrix Suspended",
    }),
    expiredBan: ctx.t.withIdentity({
      subject: "ws-d-expired-ban",
      name: "Matrix Expired Ban",
    }),
    nonMember: ctx.t.withIdentity({
      subject: "ws-d-non-member",
      name: "Matrix Non Member",
    }),
    otherOrgMember: tOther,
  };

  return {
    ctx,
    organizationId,
    otherOrganizationId,
    victimMembershipId: seeded.victimMembershipId,
    occurrenceId,
    materialId,
    conversationId: chatAndFiles.conversationId,
    threadId: chatAndFiles.threadId,
    uploadStorageId: chatAndFiles.uploadStorageId,
    memberFileId: chatAndFiles.memberFileId,
    nextUnique: (prefix) => `${prefix}-${++sequence}`,
    actors,
  };
}

const MATRIX_ENDPOINTS: ReadonlyArray<EndpointCase> = [
  {
    ref: "api.identity.organizations.updateOrganization",
    access: "ownerOrAdmin",
    call: (actor, fx) =>
      actor.mutation(api.identity.organizations.updateOrganization, {
        organizationId: fx.organizationId,
        description: "Auth matrix update",
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.identity.memberships.inviteMember",
    access: "ownerOrAdmin",
    call: (actor, fx) =>
      actor.mutation(api.identity.memberships.inviteMember, {
        organizationId: fx.organizationId,
        email: `${fx.nextUnique("invite")}@example.test`,
        role: "member",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ invitationId: expect.any(String) }),
  },
  {
    ref: "api.identity.memberships.suspendMember",
    access: "ownerOnly",
    call: (actor, fx) =>
      actor.mutation(api.identity.memberships.suspendMember, {
        organizationId: fx.organizationId,
        membershipId: fx.victimMembershipId,
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.bookings.bookings.createBooking",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.mutation(api.bookings.bookings.createBooking, {
        organizationId: fx.organizationId,
        kind: "resource_booking",
        title: "Auth matrix booking",
        description: "Matrix booking",
        lines: [],
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ bookingId: expect.any(String) }),
  },
  {
    ref: "api.events.registrations.registerForOccurrence",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.mutation(api.events.registrations.registerForOccurrence, {
        organizationId: fx.organizationId,
        occurrenceId: fx.occurrenceId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        registrationId: expect.any(String),
        status: "registered",
      }),
  },
  {
    ref: "api.catalog.resources.createResource",
    access: "staffOnly",
    call: (actor, fx) =>
      actor.mutation(api.catalog.resources.createResource, {
        organizationId: fx.organizationId,
        name: "Auth Matrix Resource",
        category: "machine",
        type: "laser",
        description: "Matrix resource",
        quantityTotal: 1,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ resourceId: expect.any(String) }),
  },
  {
    ref: "api.catalog.materials.adjustStock",
    access: "staffOnly",
    call: (actor, fx) =>
      actor.mutation(api.catalog.materials.adjustStock, {
        organizationId: fx.organizationId,
        materialId: fx.materialId,
        deltaMilli: 100,
        reason: "adjustment",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ currentStockMilli: expect.any(Number) }),
  },
  {
    ref: "api.comms.chat.createConversation",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.comms.chat.createConversation, {
        organizationId: fx.organizationId,
        title: "Auth Matrix Conversation",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ conversationId: expect.any(String) }),
  },
  {
    ref: "api.comms.chat.sendMessage",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.comms.chat.sendMessage, {
        organizationId: fx.organizationId,
        conversationId: fx.conversationId,
        threadId: fx.threadId,
        content: "Auth matrix message",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        messageId: expect.any(String),
        deduplicated: false,
      }),
  },
  {
    ref: "api.notify.preferences.setMyNotificationPreferences",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.mutation(api.notify.preferences.setMyNotificationPreferences, {
        organizationId: fx.organizationId,
        remindersOptOut: true,
        announcementsOptOut: false,
      }),
    assertAllowed: (result) =>
      expect(result).toEqual({
        remindersOptOut: true,
        announcementsOptOut: false,
      }),
  },
  {
    ref: "api.webhooks.endpoints.createWebhookEndpoint",
    access: "ownerOrAdmin",
    call: (actor, fx) =>
      actor.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
        organizationId: fx.organizationId,
        url: `https://example.org/auth-matrix-${fx.nextUnique("hook")}`,
        secret: "auth-matrix-secret-0123456789abcdefghijkl",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        endpointId: expect.any(String),
        secret: expect.any(String),
      }),
  },
  {
    ref: "api.filesGateway.files.generateUploadUrl",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.filesGateway.files.generateUploadUrl, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(typeof result).toBe("string"),
  },
  {
    ref: "api.filesGateway.files.trackUpload",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.filesGateway.files.trackUpload, {
        organizationId: fx.organizationId,
        originalName: "matrix.png",
        upload: fx.uploadStorageId,
        size: 13,
        type: "image/png",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ fileId: expect.any(String) }),
  },
  {
    ref: "api.filesGateway.files.getFileUrl",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.filesGateway.files.getFileUrl, {
        organizationId: fx.organizationId,
        fileId: fx.memberFileId,
      }),
    assertAllowed: (result) => expect(typeof result).toBe("string"),
  },
  {
    ref: "api.reporting.exports.exportBookingsCsv",
    access: "staffOnly",
    call: (actor, fx) =>
      actor.query(api.reporting.exports.exportBookingsCsv, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        filename: expect.any(String),
        csv: expect.any(String),
      }),
  },
  {
    ref: "api.calendar.booking.getCalendarFrame",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.query(api.calendar.booking.getCalendarFrame, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        role: "client",
        services: expect.any(Array),
      }),
  },
  {
    ref: "api.content.moderation.validateTextContent",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.action(api.content.moderation.validateTextContent, {
        organizationId: fx.organizationId,
        texts: ["auth matrix text"],
      }),
    assertAllowed: (result) =>
      expect(result).toEqual({ flagged: false, categories: "" }),
  },
];

async function expectRejected(
  ref: string,
  promise: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `${ref} should reject`).toBeInstanceOf(Error);
  expect((caught as Error).message, ref).toMatch(pattern);
}

describe("runtime authz wrapper matrix", () => {
  test("unauthenticated, suspended profile, non-member, and other-org actors are rejected across domains", async () => {
    const fx = await setupMatrix();
    const states: Array<[string, Actor, RegExp]> = [
      ["anonymous", fx.actors.anon, /Unauthenticated call/],
      ["suspended profile", fx.actors.suspendedProfile, /Account suspended/],
      [
        "non-member explicit org",
        fx.actors.nonMember,
        /Not a member of this organization/,
      ],
      [
        "member of another org",
        fx.actors.otherOrgMember,
        /Not a member of this organization/,
      ],
    ];
    for (const [label, actor, pattern] of states) {
      for (const endpoint of MATRIX_ENDPOINTS) {
        await expectRejected(
          `${endpoint.ref} (${label})`,
          endpoint.call(actor, fx),
          pattern,
        );
      }
    }
  });

  test("role gate: member actions allow active members, privileged actions deny wrong roles, expired ban lifts", async () => {
    const fx = await setupMatrix();

    for (const endpoint of MATRIX_ENDPOINTS) {
      if (endpoint.access === "member") {
        const result = await endpoint.call(fx.actors.member, fx);
        endpoint.assertAllowed?.(result, fx);
      } else {
        await expectRejected(
          `${endpoint.ref} (member on ${endpoint.access})`,
          endpoint.call(fx.actors.member, fx),
          /Forbidden: insufficient-role/,
        );
      }
    }

    for (const endpoint of MATRIX_ENDPOINTS) {
      if (endpoint.access === "staffOnly") {
        const result = await endpoint.call(fx.actors.staff, fx);
        endpoint.assertAllowed?.(result, fx);
      } else if (endpoint.access !== "member") {
        await expectRejected(
          `${endpoint.ref} (staff on ${endpoint.access})`,
          endpoint.call(fx.actors.staff, fx),
          /Forbidden: insufficient-role/,
        );
      }
    }

    for (const endpoint of MATRIX_ENDPOINTS) {
      if (endpoint.access === "member") continue;
      const result = await endpoint.call(fx.actors.owner, fx);
      endpoint.assertAllowed?.(result, fx);
    }

    // Expired ban is logically lifted by isSuspendedProfile(now), so active
    // member actions succeed for the expired-ban actor.
    for (const endpoint of MATRIX_ENDPOINTS) {
      if (!endpoint.expiredBanAllowed) continue;
      const result = await endpoint.call(fx.actors.expiredBan, fx);
      endpoint.assertAllowed?.(result, fx);
    }
  });

  test("platform.admin org member is allowed on staff/owner actions but still requires membership", async () => {
    const fx = await setupMatrix();
    for (const endpoint of MATRIX_ENDPOINTS) {
      if (endpoint.access === "member") continue;
      const result = await endpoint.call(fx.actors.platformAdminMember, fx);
      endpoint.assertAllowed?.(result, fx);
    }
    await expectRejected(
      "platform.admin non-member explicit org",
      fx.actors.platformAdminMember.mutation(
        api.identity.organizations.updateOrganization,
        {
          organizationId: fx.otherOrganizationId,
          description: "platform admin cannot bypass org membership",
        },
      ),
      /Not a member of this organization/,
    );
  });
});

// --- static endpoint coverage / raw wrapper inventory ----------------------

function walkFiles(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

const CLIENT_ENDPOINT_RE =
  /export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(authzQuery|authzMutation|authzAction|publicQuery)\s*\(/g;

function inventoryClientEndpoints(): Array<{ ref: string; kind: string }> {
  const convexDir = path.resolve("convex");
  const endpoints: Array<{ ref: string; kind: string }> = [];
  for (const file of walkFiles(convexDir)) {
    if (!file.endsWith(".ts")) continue;
    const rel = toPosix(path.relative(convexDir, file));
    if (
      rel.startsWith("_generated/") ||
      rel.startsWith("betterAuth/") ||
      rel.startsWith("lib/")
    ) {
      continue;
    }
    const source = readFileSync(file, "utf8");
    const re = new RegExp(CLIENT_ENDPOINT_RE.source, "g");
    for (const match of source.matchAll(re)) {
      const name = match[1];
      const kind = match[2];
      if (!name || !kind) continue;
      const modulePath = rel.replace(/\.ts$/, "").replaceAll("/", ".");
      endpoints.push({ ref: `api.${modulePath}.${name}`, kind });
    }
  }
  return endpoints.sort((a, b) => a.ref.localeCompare(b.ref));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectCorpus(): string {
  const files = [
    ...walkFiles(path.resolve("test")).filter((file) =>
      file.endsWith(".test.ts"),
    ),
    ...walkFiles(path.resolve("shared")).filter((file) =>
      file.endsWith(".test.ts"),
    ),
    ...walkFiles(path.resolve("src")).filter((file) =>
      /\.(ts|tsx)$/.test(file),
    ),
  ];
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}

describe("static endpoint coverage", () => {
  test("every client-callable endpoint is referenced in tests/src or allowlisted", () => {
    const endpoints = inventoryClientEndpoints();
    expect(endpoints.length).toBeGreaterThan(100);

    const corpus = collectCorpus();
    const allowlist = JSON.parse(
      readFileSync(path.resolve("tools/verify-allowlist.json"), "utf8"),
    ) as { endpoints?: Record<string, string> };
    const allowlisted = allowlist.endpoints ?? {};

    const missing = endpoints.filter((endpoint) => {
      const refRe = new RegExp(
        `(?<![\\w$])${escapeRegExp(endpoint.ref)}(?![\\w$])`,
      );
      return !refRe.test(corpus) && !Object.hasOwn(allowlisted, endpoint.ref);
    });

    expect(
      missing.map((endpoint) => `${endpoint.ref} (${endpoint.kind})`),
      // Fail loudly with the exact uncovered endpoints.
      "client-callable endpoints missing from test/shared/src references and allowlist",
    ).toEqual([]);
  });

  test("no raw query/mutation/action exports outside authz.ts/auth.ts and generated/vendor code", () => {
    const convexDir = path.resolve("convex");
    const rawWrapperRe =
      /export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(query|mutation|action)\s*\(/g;
    const violations: string[] = [];
    for (const file of walkFiles(convexDir)) {
      if (!file.endsWith(".ts")) continue;
      const rel = toPosix(path.relative(convexDir, file));
      if (
        rel.startsWith("_generated/") ||
        rel.startsWith("betterAuth/") ||
        rel === "lib/authz.ts" ||
        rel === "auth.ts"
      ) {
        continue;
      }
      const source = readFileSync(file, "utf8");
      const re = new RegExp(rawWrapperRe.source, "g");
      for (const match of source.matchAll(re)) {
        const name = match[1];
        const kind = match[2];
        if (name && kind) {
          violations.push(`${rel}: ${name} = ${kind}(`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
