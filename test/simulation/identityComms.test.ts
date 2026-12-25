// Invariants: ID-01 to ID-13 and CN-01 to CN-08 (docs/invariants.md Sections 1 and 7). Keep this comment and docs/invariants.md in sync with the assertions below.
// Deterministic seeded simulation over identity memberships and comms:
// two organizations, a pool of Better Auth users driven through
// invite/accept, conversation/message creation, membership
// suspend/unsuspend, timed platform bans with clock-driven expiry,
// member removal, pending-invite expiry, booking-linked system messages,
// and moderation flagging. After every operation the simulation probes
// the security invariants (tombstoned/suspended/banned actors rejected,
// removed members lose access, no cross-org leakage, non-clean message
// content hidden in DTOs) and records a semantic trace (op kind +
// outcome class + actor/org labels only, never raw ids) whose hash must
// reproduce exactly for a repeated seed and diverge for another seed.

import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import {
  ensureEntityConversation,
  postSystemMessage,
} from "../../convex/comms/chat";
import {
  createBetterAuthUser,
  flushScheduledFunctions,
  setupUsers,
} from "../helper";
import { enableUnmoderatedTextForTests } from "../testEnv";
import {
  chance,
  createSeededRng,
  pick,
  randInt,
  TraceRecorder,
  withFakeClock,
} from "./harness";

// Benign simulated content only; moderation behavior itself is exercised
// through the explicit applyMessageModeration flagging below.
enableUnmoderatedTextForTests();

const START_MS = Date.UTC(2026, 0, 5, 9, 0, 0);
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// Mirrors INVITE_TTL_MS in convex/identity/service/memberships.ts.
const INVITE_TTL_MS = 7 * DAY_MS;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type ActorT = ReturnType<Ctx["t"]["withIdentity"]>;
type MembershipStatus = "active" | "suspended" | "removed";
type OpKind =
  | "invite"
  | "accept"
  | "message"
  | "createConversation"
  | "suspend"
  | "unsuspend"
  | "timedBan"
  | "banExpiry"
  | "removeMember"
  | "expireInvite"
  | "systemMessage"
  | "flagMessage"
  | "advanceClock";

interface SimUser {
  idx: number;
  label: string;
  kind: "maker" | "aera" | "harley" | "pool";
  email: string;
  authId: string;
  profileId: Id<"userProfile">;
  t: ActorT;
  tombstoned: boolean;
  banned: boolean;
  banUntil: number | null;
}

interface MembershipRec {
  membershipId: Id<"memberships">;
  role: string;
  status: MembershipStatus;
}

interface OrgRec {
  index: number;
  id: Id<"organizations">;
  ownerIdx: number;
  memberships: Map<number, MembershipRec>;
}

interface PendingInvite {
  orgIdx: number;
  userIdx: number;
  invitationId: Id<"invitations">;
  expiresAt: number;
  lifer: boolean;
}

interface ConvRec {
  orgIdx: number;
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
  creatorIdx: number;
  memberIdxs: Set<number>;
  kind: "private" | "org" | "booking";
}

interface TrackedMessage {
  messageId: Id<"commsMessages">;
  orgIdx: number;
  threadId: Id<"commsThreads">;
  content: string;
  flagged: boolean;
}

interface OpOutcome {
  outcome: string;
  success: boolean;
  orgIdx: number | null;
  userIdx: number | null;
  detail?: Record<string, unknown>;
}

interface SimResult {
  seed: number;
  hash: string;
  trace: string;
  opsRun: number;
  successes: Record<string, number>;
  observed: Record<string, number>;
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`simulation fixture missing: ${label}`);
  }
  return value;
}

const OP_DECK: OpKind[] = [
  ...Array<OpKind>(7).fill("invite"),
  ...Array<OpKind>(7).fill("accept"),
  ...Array<OpKind>(10).fill("message"),
  ...Array<OpKind>(5).fill("createConversation"),
  ...Array<OpKind>(3).fill("suspend"),
  ...Array<OpKind>(3).fill("unsuspend"),
  ...Array<OpKind>(2).fill("timedBan"),
  ...Array<OpKind>(2).fill("banExpiry"),
  ...Array<OpKind>(3).fill("removeMember"),
  "expireInvite",
  ...Array<OpKind>(3).fill("systemMessage"),
  ...Array<OpKind>(2).fill("flagMessage"),
  ...Array<OpKind>(2).fill("advanceClock"),
];

const REQUIRED_KINDS: OpKind[] = [
  "invite",
  "accept",
  "createConversation",
  "message",
  "suspend",
  "unsuspend",
  "timedBan",
  "banExpiry",
  "removeMember",
  "expireInvite",
  "systemMessage",
  "flagMessage",
];

async function runSimulation(seed: number): Promise<SimResult> {
  return await withFakeClock(START_MS, async () => {
    const rng = createSeededRng(seed);
    const trace = new TraceRecorder();
    const ctx: Ctx = await setupUsers();
    let now = START_MS;
    const advanceBy = (ms: number): void => {
      now += ms;
      vi.setSystemTime(now);
    };

    const successes: Record<string, number> = {};
    const observed: Record<string, number> = {};
    const bump = (bag: Record<string, number>, key: string): void => {
      bag[key] = (bag[key] ?? 0) + 1;
    };

    // ---- users ------------------------------------------------------
    const users: SimUser[] = [];
    const addUser = (user: SimUser): SimUser => {
      users.push(user);
      return user;
    };
    const maker = addUser({
      idx: 0,
      label: "maker",
      kind: "maker",
      email: "delivered+maker@resend.dev",
      authId: ctx.makerAuthId,
      profileId: ctx.makerId,
      t: ctx.tMaker,
      tombstoned: false,
      banned: false,
      banUntil: null,
    });
    const aera = addUser({
      idx: 1,
      label: "aera",
      kind: "aera",
      email: "delivered+aera@resend.dev",
      authId: ctx.aeraAuthId,
      profileId: ctx.aeraId,
      t: ctx.tAera,
      tombstoned: false,
      banned: false,
      banUntil: null,
    });
    addUser({
      idx: 2,
      label: "harley",
      kind: "harley",
      email: "delivered+harley@resend.dev",
      authId: ctx.harleyAuthId,
      profileId: ctx.harleyId,
      t: ctx.tHarley,
      tombstoned: false,
      banned: false,
      banUntil: null,
    });

    // Pool roles: u0 owns org B; u1..u3 start in org A; u4 starts in org
    // B; u5 is the permanent B-only cross-org sentinel; u6 receives the
    // setup "lifer" pending invite to org A; u7 is tombstoned at setup;
    // u8..u11 are spares for invitation churn.
    const poolCount = 12;
    for (let i = 0; i < poolCount; i++) {
      const label = `u${i}`;
      const email = `sim-${label}@example.test`;
      const authId = await createBetterAuthUser(ctx.t, {
        name: `Sim ${label}`,
        email,
      });
      const privileges: Array<"platform.admin" | "org.create"> =
        i === 0 ? ["org.create"] : [];
      const profileId: Id<"userProfile"> = await ctx.t.run((c) =>
        c.db.insert("userProfile", {
          userId: authId,
          name: `Sim ${label}`,
          email,
          privileges,
          platformAdmin: privileges.includes("platform.admin"),
          accountStatus: "active",
        }),
      );
      addUser({
        idx: users.length,
        label,
        kind: "pool",
        email,
        authId,
        profileId,
        t: ctx.t.withIdentity({ subject: authId, name: `Sim ${label}` }),
        tombstoned: false,
        banned: false,
        banUntil: null,
      });
    }
    const userByLabel = (label: string): SimUser =>
      must(
        users.find((u) => u.label === label),
        `user ${label}`,
      );
    const sentinel = userByLabel("u5");
    const tombstoneUser = userByLabel("u7");

    // ---- organizations ------------------------------------------------
    async function findMembershipId(
      organizationId: Id<"organizations">,
      userProfileId: Id<"userProfile">,
    ): Promise<Id<"memberships">> {
      const found = await ctx.t.run((c) =>
        c.db
          .query("memberships")
          .withIndex("by_org_user", (q) =>
            q
              .eq("organizationId", organizationId)
              .eq("userProfileId", userProfileId),
          )
          .first(),
      );
      return must(found, "seeded membership")._id;
    }

    const orgAId = (
      await maker.t.mutation(api.identity.organizations.createOrganization, {
        name: "Sim Org A",
      })
    ).organizationId as Id<"organizations">;
    const orgBId = (
      await userByLabel("u0").t.mutation(
        api.identity.organizations.createOrganization,
        { name: "Sim Org B" },
      )
    ).organizationId as Id<"organizations">;

    const orgs: OrgRec[] = [
      { index: 0, id: orgAId, ownerIdx: maker.idx, memberships: new Map() },
      {
        index: 1,
        id: orgBId,
        ownerIdx: userByLabel("u0").idx,
        memberships: new Map(),
      },
    ];
    for (const org of orgs) {
      const owner = users[org.ownerIdx] as SimUser;
      org.memberships.set(owner.idx, {
        membershipId: await findMembershipId(org.id, owner.profileId),
        role: "owner",
        status: "active",
      });
    }
    const orgLabel = (orgIdx: number): string => (orgIdx === 0 ? "A" : "B");

    // ---- simulation model helpers --------------------------------------
    const pendingInvites: PendingInvite[] = [];
    const conversations: ConvRec[] = [];
    const trackedMessages: TrackedMessage[] = [];
    let lastRemoved: { orgIdx: number; userIdx: number } | null = null;
    let convCounter = 0;
    let messageCounter = 0;
    let systemCounter = 0;

    const isBannedNow = (user: SimUser): boolean =>
      user.banned && (user.banUntil === null || now < user.banUntil);

    const refreshBans = (): void => {
      for (const user of users) {
        if (user.banned && user.banUntil !== null && now >= user.banUntil) {
          user.banned = false;
          user.banUntil = null;
          bump(observed, "banLifted");
          trace.record("ban:lifted", { user: user.label });
        }
      }
    };

    const membershipOf = (
      orgIdx: number,
      userIdx: number,
    ): MembershipRec | undefined =>
      (orgs[orgIdx] as OrgRec).memberships.get(userIdx);

    const isActiveMember = (orgIdx: number, userIdx: number): boolean =>
      membershipOf(orgIdx, userIdx)?.status === "active";

    const isInviteCandidateKind = (user: SimUser): boolean =>
      user.kind === "pool" || user.kind === "harley";

    function inviteCandidates(orgIdx: number): SimUser[] {
      refreshBans();
      return users.filter(
        (user) =>
          isInviteCandidateKind(user) &&
          !user.tombstoned &&
          !isBannedNow(user) &&
          // The sentinel must stay B-only for the cross-org invariant.
          !(orgIdx === 0 && user.label === "u5") &&
          (membershipOf(orgIdx, user.idx) === undefined ||
            membershipOf(orgIdx, user.idx)?.status === "removed") &&
          !pendingInvites.some(
            (p) => p.orgIdx === orgIdx && p.userIdx === user.idx,
          ),
      );
    }

    async function doInvite(
      orgIdx: number,
      userIdx: number,
      lifer = false,
    ): Promise<PendingInvite> {
      const org = orgs[orgIdx] as OrgRec;
      const owner = users[org.ownerIdx] as SimUser;
      const invitee = users[userIdx] as SimUser;
      const created = await owner.t.mutation(
        api.identity.memberships.inviteMember,
        { organizationId: org.id, email: invitee.email, role: "member" },
      );
      const invite: PendingInvite = {
        orgIdx,
        userIdx,
        invitationId: created.invitationId,
        expiresAt: now + INVITE_TTL_MS,
        lifer,
      };
      pendingInvites.push(invite);
      return invite;
    }

    async function doAccept(invite: PendingInvite): Promise<void> {
      const org = orgs[invite.orgIdx] as OrgRec;
      const invitee = users[invite.userIdx] as SimUser;
      const accepted = await invitee.t.mutation(
        api.identity.memberships.acceptInvitation,
        { invitationId: invite.invitationId },
      );
      org.memberships.set(invitee.idx, {
        membershipId: accepted.membershipId,
        role: "member",
        status: "active",
      });
      const at = pendingInvites.indexOf(invite);
      if (at >= 0) pendingInvites.splice(at, 1);
    }

    async function ensureActiveMember(
      preferredOrgIdx: number,
    ): Promise<{ orgIdx: number; user: SimUser } | null> {
      for (const orgIdx of [preferredOrgIdx, 1 - preferredOrgIdx]) {
        const candidates = inviteCandidates(orgIdx);
        if (candidates.length === 0) continue;
        const user = pick(rng, candidates);
        const invite = await doInvite(orgIdx, user.idx);
        await doAccept(invite);
        return { orgIdx, user };
      }
      return null;
    }

    async function createConversationRec(
      orgIdx: number,
      creatorIdx: number,
      memberIdxs: number[],
      visibility: "private" | "org",
    ): Promise<ConvRec> {
      const org = orgs[orgIdx] as OrgRec;
      const creator = users[creatorIdx] as SimUser;
      const created = await creator.t.mutation(
        api.comms.chat.createConversation,
        {
          organizationId: org.id,
          title: `Sim conv ${convCounter}`,
          visibility,
          memberProfileIds: memberIdxs.map(
            (idx) => (users[idx] as SimUser).profileId,
          ),
        },
      );
      convCounter += 1;
      const thread = await creator.t.mutation(api.comms.chat.createThread, {
        organizationId: org.id,
        conversationId: created.conversationId,
        title: "Main",
      });
      const rec: ConvRec = {
        orgIdx,
        conversationId: created.conversationId,
        threadId: thread.threadId,
        creatorIdx,
        memberIdxs: new Set([creatorIdx, ...memberIdxs]),
        kind: visibility === "org" ? "org" : "private",
      };
      conversations.push(rec);
      return rec;
    }

    async function sendToConversation(
      conv: ConvRec,
      senderIdx: number,
      content: string,
    ): Promise<TrackedMessage> {
      const org = orgs[conv.orgIdx] as OrgRec;
      const sender = users[senderIdx] as SimUser;
      const sent = await sender.t.mutation(api.comms.chat.sendMessage, {
        organizationId: org.id,
        conversationId: conv.conversationId,
        threadId: conv.threadId,
        content,
      });
      const tracked: TrackedMessage = {
        messageId: sent.messageId,
        orgIdx: conv.orgIdx,
        threadId: conv.threadId,
        content,
        flagged: false,
      };
      trackedMessages.push(tracked);
      return tracked;
    }

    // ---- setup: memberships, conversations, booking, tombstone ----------
    for (const label of ["u1", "u2", "u3"]) {
      const invite = await doInvite(0, userByLabel(label).idx);
      await doAccept(invite);
    }
    for (const label of ["u4", "u5"]) {
      const invite = await doInvite(1, userByLabel(label).idx);
      await doAccept(invite);
    }
    // Lifer pending invite: only the expireInvite op may consume it.
    await doInvite(0, userByLabel("u6").idx, true);

    const convA1 = await createConversationRec(
      0,
      maker.idx,
      [userByLabel("u1").idx, userByLabel("u2").idx],
      "private",
    );
    await createConversationRec(
      1,
      userByLabel("u0").idx,
      [userByLabel("u4").idx],
      "private",
    );

    // Booking-linked conversation via the same cross-domain helpers the
    // bookings outbox uses (ensureEntityConversation + postSystemMessage).
    const bookingId: Id<"bookings"> = await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: orgAId,
        kind: "service_job",
        participantProfileId: userByLabel("u1").profileId,
        title: "Sim booking",
        description: "",
        notes: "",
        status: "pending",
        totalCents: 1000,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "clean",
        createdAt: now,
      }),
    );
    const bookingLink = await ctx.t.run((c) =>
      ensureEntityConversation(c, {
        organizationId: orgAId,
        linkedType: "booking",
        linkedId: String(bookingId),
        title: "Sim booking updates",
        memberProfileIds: [userByLabel("u1").profileId, maker.profileId],
        createdBy: maker.profileId,
      }),
    );
    const bookingConv: ConvRec = {
      orgIdx: 0,
      conversationId: bookingLink.conversationId,
      threadId: bookingLink.threadId,
      creatorIdx: maker.idx,
      memberIdxs: new Set([maker.idx, userByLabel("u1").idx]),
      kind: "booking",
    };
    conversations.push(bookingConv);

    // Tombstone the dedicated user through the Better Auth delete trigger.
    await ctx.t.mutation(internal.auth.onDelete, {
      model: "user",
      doc: { _id: tombstoneUser.authId },
    });
    tombstoneUser.tombstoned = true;

    trace.record("setup", {
      orgs: 2,
      users: users.length,
      conversations: conversations.length,
    });

    // ---- operations -------------------------------------------------------
    const skipped = (
      outcome: string,
      orgIdx: number | null = null,
      userIdx: number | null = null,
    ): OpOutcome => ({ outcome, success: false, orgIdx, userIdx });

    const ok = (
      outcome: string,
      orgIdx: number | null,
      userIdx: number | null,
      detail?: Record<string, unknown>,
    ): OpOutcome => ({ outcome, success: true, orgIdx, userIdx, detail });

    async function opInvite(): Promise<OpOutcome> {
      let orgIdx = pick(rng, [0, 1]);
      if (inviteCandidates(orgIdx).length === 0) {
        orgIdx = 1 - orgIdx;
      }
      const candidates = inviteCandidates(orgIdx);
      if (candidates.length === 0) return skipped("skipped-no-candidate");
      const user = pick(rng, candidates);
      await doInvite(orgIdx, user.idx);
      return ok("ok", orgIdx, user.idx);
    }

    async function opAccept(): Promise<OpOutcome> {
      refreshBans();
      const pending = pendingInvites.filter(
        (p) =>
          !p.lifer &&
          p.expiresAt > now &&
          !isBannedNow(users[p.userIdx] as SimUser) &&
          !(users[p.userIdx] as SimUser).tombstoned,
      );
      if (pending.length > 0) {
        const invite = pick(rng, pending);
        await doAccept(invite);
        return ok("ok", invite.orgIdx, invite.userIdx);
      }
      const ensured = await ensureActiveMember(pick(rng, [0, 1]));
      if (ensured === null) return skipped("skipped-no-candidate");
      return ok("ok-prereq-created", ensured.orgIdx, ensured.user.idx);
    }

    async function opMessage(): Promise<OpOutcome> {
      refreshBans();
      const eligible = conversations.filter(
        (conv) =>
          conv.kind !== "booking" &&
          [...conv.memberIdxs].some(
            (idx) =>
              isActiveMember(conv.orgIdx, idx) &&
              !isBannedNow(users[idx] as SimUser) &&
              !(users[idx] as SimUser).tombstoned,
          ),
      );
      let conv: ConvRec;
      let prereq = false;
      if (eligible.length > 0) {
        conv = pick(rng, eligible);
      } else {
        const orgIdx = pick(rng, [0, 1]);
        const org = orgs[orgIdx] as OrgRec;
        conv = await createConversationRec(orgIdx, org.ownerIdx, [], "private");
        prereq = true;
      }
      const senders = [...conv.memberIdxs].filter(
        (idx) =>
          isActiveMember(conv.orgIdx, idx) &&
          !isBannedNow(users[idx] as SimUser) &&
          !(users[idx] as SimUser).tombstoned,
      );
      if (senders.length === 0)
        return skipped("skipped-no-sender", conv.orgIdx);
      const senderIdx = pick(rng, senders);
      const content = `sim message ${messageCounter}`;
      messageCounter += 1;
      await sendToConversation(conv, senderIdx, content);
      return ok(prereq ? "ok-prereq-created" : "ok", conv.orgIdx, senderIdx);
    }

    async function opCreateConversation(): Promise<OpOutcome> {
      refreshBans();
      const orgIdx = pick(rng, [0, 1]);
      const creators = users.filter(
        (u) =>
          isActiveMember(orgIdx, u.idx) && !isBannedNow(u) && !u.tombstoned,
      );
      if (creators.length === 0) return skipped("skipped-no-creator", orgIdx);
      const creator = pick(rng, creators);
      const others = creators.filter((u) => u.idx !== creator.idx);
      const extraCount = randInt(rng, 0, 2);
      const memberIdxs: number[] = [];
      const pool = [...others];
      for (let i = 0; i < extraCount && pool.length > 0; i++) {
        const chosen = pick(rng, pool);
        memberIdxs.push(chosen.idx);
        pool.splice(pool.indexOf(chosen), 1);
      }
      const visibility = chance(rng, 0.25) ? "org" : "private";
      await createConversationRec(orgIdx, creator.idx, memberIdxs, visibility);
      return ok("ok", orgIdx, creator.idx, { visibility });
    }

    function membershipTargets(
      statuses: MembershipStatus[],
    ): Array<{ orgIdx: number; user: SimUser; rec: MembershipRec }> {
      refreshBans();
      const targets: Array<{
        orgIdx: number;
        user: SimUser;
        rec: MembershipRec;
      }> = [];
      for (const org of orgs) {
        for (const [userIdx, rec] of org.memberships) {
          const user = users[userIdx] as SimUser;
          if (
            statuses.includes(rec.status) &&
            rec.role !== "owner" &&
            isInviteCandidateKind(user) &&
            !user.tombstoned &&
            !isBannedNow(user)
          ) {
            targets.push({ orgIdx: org.index, user, rec });
          }
        }
      }
      return targets;
    }

    async function suspendMembership(
      orgIdx: number,
      userIdx: number,
    ): Promise<void> {
      const org = orgs[orgIdx] as OrgRec;
      const rec = must(membershipOf(orgIdx, userIdx), "suspend target");
      const owner = users[org.ownerIdx] as SimUser;
      await owner.t.mutation(api.identity.memberships.suspendMember, {
        organizationId: org.id,
        membershipId: rec.membershipId,
      });
      rec.status = "suspended";
    }

    async function opSuspend(): Promise<OpOutcome> {
      const targets = membershipTargets(["active"]);
      if (targets.length === 0) {
        const ensured = await ensureActiveMember(0);
        if (ensured === null) return skipped("skipped-no-target");
        await suspendMembership(ensured.orgIdx, ensured.user.idx);
        return ok("ok-prereq-created", ensured.orgIdx, ensured.user.idx);
      }
      const target = pick(rng, targets);
      await suspendMembership(target.orgIdx, target.user.idx);
      return ok("ok", target.orgIdx, target.user.idx);
    }

    async function opUnsuspend(): Promise<OpOutcome> {
      let targets = membershipTargets(["suspended"]);
      let prereq = false;
      if (targets.length === 0) {
        const ensured = await ensureActiveMember(pick(rng, [0, 1]));
        if (ensured === null) return skipped("skipped-no-target");
        await suspendMembership(ensured.orgIdx, ensured.user.idx);
        targets = membershipTargets(["suspended"]);
        prereq = true;
      }
      const target = pick(rng, targets);
      const org = orgs[target.orgIdx] as OrgRec;
      const owner = users[org.ownerIdx] as SimUser;
      await owner.t.mutation(api.identity.memberships.unsuspendMember, {
        organizationId: org.id,
        membershipId: target.rec.membershipId,
      });
      target.rec.status = "active";
      return ok(
        prereq ? "ok-prereq-created" : "ok",
        target.orgIdx,
        target.user.idx,
      );
    }

    async function opTimedBan(): Promise<OpOutcome> {
      refreshBans();
      const ownerIdxs = new Set(orgs.map((o) => o.ownerIdx));
      let targets = users.filter(
        (u) =>
          isInviteCandidateKind(u) &&
          !u.tombstoned &&
          !isBannedNow(u) &&
          !ownerIdxs.has(u.idx) &&
          orgs.some((o) => isActiveMember(o.index, u.idx)),
      );
      let prereq = false;
      if (targets.length === 0) {
        const ensured = await ensureActiveMember(0);
        if (ensured === null) return skipped("skipped-no-target");
        targets = [ensured.user];
        prereq = true;
      }
      const user = pick(rng, targets);
      const seconds = pick(rng, [3600, 7200, 86400]);
      await aera.t.mutation(api.identity.profiles.requestBanUser, {
        profileId: user.profileId,
        reason: "sim timed ban",
        expiresInSeconds: seconds,
      });
      user.banned = true;
      user.banUntil = now + seconds * 1000;
      const orgIdx =
        orgs.find((o) => isActiveMember(o.index, user.idx))?.index ?? null;
      return ok(prereq ? "ok-prereq-created" : "ok", orgIdx, user.idx, {
        banSeconds: seconds,
      });
    }

    async function opBanExpiry(): Promise<OpOutcome> {
      refreshBans();
      const bannedUsers = users.filter((u) => isBannedNow(u));
      if (bannedUsers.length > 0) {
        const earliest = Math.min(
          ...bannedUsers.map((u) => u.banUntil as number),
        );
        advanceBy(earliest - now + 5 * MINUTE_MS);
        refreshBans();
        return ok("ok-expired", null, null);
      }
      const hours = randInt(rng, 1, 4);
      advanceBy(hours * HOUR_MS);
      refreshBans();
      return ok("ok-advance", null, null, { advanceHours: hours });
    }

    async function opRemoveMember(): Promise<OpOutcome> {
      let targets = membershipTargets(["active", "suspended"]);
      let prereq = false;
      if (targets.length === 0) {
        const ensured = await ensureActiveMember(0);
        if (ensured === null) return skipped("skipped-no-target");
        targets = membershipTargets(["active", "suspended"]);
        prereq = true;
      }
      const target = pick(rng, targets);
      const org = orgs[target.orgIdx] as OrgRec;
      const owner = users[org.ownerIdx] as SimUser;
      await owner.t.mutation(api.identity.memberships.removeMember, {
        organizationId: org.id,
        membershipId: target.rec.membershipId,
      });
      target.rec.status = "removed";
      for (const conv of conversations) {
        if (conv.orgIdx === target.orgIdx) {
          conv.memberIdxs.delete(target.user.idx);
        }
      }
      lastRemoved = { orgIdx: target.orgIdx, userIdx: target.user.idx };
      return ok(
        prereq ? "ok-prereq-created" : "ok",
        target.orgIdx,
        target.user.idx,
      );
    }

    async function opExpireInvite(): Promise<OpOutcome> {
      refreshBans();
      let invite =
        pendingInvites.find((p) => p.lifer) ??
        [...pendingInvites].sort((a, b) => a.expiresAt - b.expiresAt)[0];
      if (invite === undefined) {
        const ensuredOrg = pick(rng, [0, 1]);
        let created: PendingInvite | null = null;
        for (const orgIdx of [ensuredOrg, 1 - ensuredOrg]) {
          const candidates = inviteCandidates(orgIdx);
          if (candidates.length === 0) continue;
          const user = pick(rng, candidates);
          created = await doInvite(orgIdx, user.idx);
          break;
        }
        if (created === null) return skipped("skipped-no-candidate");
        invite = created;
      }
      const target = invite;
      const delta = target.expiresAt - now;
      advanceBy(delta > 0 ? delta + MINUTE_MS : MINUTE_MS);
      refreshBans();
      const invitee = users[target.userIdx] as SimUser;
      await expect(
        invitee.t.mutation(api.identity.memberships.acceptInvitation, {
          invitationId: target.invitationId,
        }),
      ).rejects.toThrow(/expired/);
      const at = pendingInvites.indexOf(target);
      if (at >= 0) pendingInvites.splice(at, 1);
      return ok("rejected-expired", target.orgIdx, target.userIdx);
    }

    async function opSystemMessage(): Promise<OpOutcome> {
      const key = `sim-system-${systemCounter}`;
      const content = `Booking update ${systemCounter}`;
      systemCounter += 1;
      const org = orgs[0] as OrgRec;
      const first = await ctx.t.run((c) =>
        postSystemMessage(c, {
          organizationId: org.id,
          conversationId: bookingConv.conversationId,
          threadId: bookingConv.threadId,
          content,
          idempotencyKey: key,
        }),
      );
      expect(first.deduplicated).toBe(false);
      const second = await ctx.t.run((c) =>
        postSystemMessage(c, {
          organizationId: org.id,
          conversationId: bookingConv.conversationId,
          threadId: bookingConv.threadId,
          content: "duplicate should dedup",
          idempotencyKey: key,
        }),
      );
      expect(second).toEqual({
        messageId: first.messageId,
        deduplicated: true,
      });
      const listed = await maker.t.query(api.comms.chat.listMessages, {
        organizationId: org.id,
        threadId: bookingConv.threadId,
      });
      expect(
        listed.some((m) => m._id === first.messageId && m.content === content),
      ).toBe(true);
      trackedMessages.push({
        messageId: first.messageId,
        orgIdx: 0,
        threadId: bookingConv.threadId,
        content,
        flagged: false,
      });
      return ok("ok", 0, maker.idx);
    }

    async function opFlagMessage(): Promise<OpOutcome> {
      let clean = trackedMessages.filter((m) => !m.flagged);
      let prereq = false;
      if (clean.length === 0) {
        const content = `sim message ${messageCounter}`;
        messageCounter += 1;
        await sendToConversation(convA1, maker.idx, content);
        clean = trackedMessages.filter((m) => !m.flagged);
        prereq = true;
      }
      const message = pick(rng, clean);
      await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
        messageId: message.messageId,
        status: "flagged",
        category: "sim-flag",
      });
      message.flagged = true;
      return ok(prereq ? "ok-prereq-created" : "ok", message.orgIdx, null, {
        threadOrg: orgLabel(message.orgIdx),
      });
    }

    async function opAdvanceClock(): Promise<OpOutcome> {
      const hours = randInt(rng, 1, 48);
      advanceBy(hours * HOUR_MS);
      refreshBans();
      return ok("ok", null, null, { advanceHours: hours });
    }

    async function executeOp(kind: OpKind): Promise<OpOutcome> {
      switch (kind) {
        case "invite":
          return await opInvite();
        case "accept":
          return await opAccept();
        case "message":
          return await opMessage();
        case "createConversation":
          return await opCreateConversation();
        case "suspend":
          return await opSuspend();
        case "unsuspend":
          return await opUnsuspend();
        case "timedBan":
          return await opTimedBan();
        case "banExpiry":
          return await opBanExpiry();
        case "removeMember":
          return await opRemoveMember();
        case "expireInvite":
          return await opExpireInvite();
        case "systemMessage":
          return await opSystemMessage();
        case "flagMessage":
          return await opFlagMessage();
        case "advanceClock":
          return await opAdvanceClock();
      }
    }

    // ---- invariants -----------------------------------------------------
    async function assertModerationHidden(
      threadOrgIdx: number,
      threadId: Id<"commsThreads">,
    ): Promise<void> {
      const org = orgs[threadOrgIdx] as OrgRec;
      const reader =
        threadOrgIdx === 0 ? maker : (users[org.ownerIdx] as SimUser);
      const listed = await reader.t.query(api.comms.chat.listMessages, {
        organizationId: org.id,
        threadId,
        limit: 100,
      });
      for (const dto of listed) {
        if (dto.moderationStatus !== "clean") {
          expect(dto.content).toBe("");
          expect(dto.files).toHaveLength(0);
          expect(dto.fileUrl).toBeNull();
        }
      }
      const contents = listed.map((m) => m.content);
      for (const tracked of trackedMessages) {
        if (tracked.flagged && tracked.threadId === threadId) {
          expect(contents).not.toContain(tracked.content);
          bump(observed, "flaggedHidden");
        }
      }
    }

    async function assertInvariants(): Promise<void> {
      refreshBans();
      // Tombstoned actor is rejected centrally by every authz endpoint.
      await expect(
        tombstoneUser.t.query(api.comms.chat.listConversations, {
          organizationId: orgAId,
        }),
      ).rejects.toThrow(/Account deleted/);
      bump(observed, "tombstoneRejected");

      // Suspended memberships and unexpired timed bans are rejected.
      for (const org of orgs) {
        for (const [userIdx, rec] of org.memberships) {
          const user = users[userIdx] as SimUser;
          if (rec.status === "suspended" && !isBannedNow(user)) {
            await expect(
              user.t.query(api.comms.chat.listConversations, {
                organizationId: org.id,
              }),
            ).rejects.toThrow(/Account suspended/);
            bump(observed, "suspendedRejected");
          }
        }
      }
      for (const user of users) {
        if (isBannedNow(user)) {
          const orgIdx =
            orgs.find((o) => isActiveMember(o.index, user.idx))?.index ?? 0;
          await expect(
            user.t.query(api.comms.chat.listConversations, {
              organizationId: (orgs[orgIdx] as OrgRec).id,
            }),
          ).rejects.toThrow(/Account suspended/);
          bump(observed, "bannedRejected");
        }
      }

      // The most recently removed member (while still removed) has lost
      // organization access entirely; the final sweep checks every pair.
      if (
        lastRemoved !== null &&
        membershipOf(lastRemoved.orgIdx, lastRemoved.userIdx)?.status ===
          "removed"
      ) {
        const removedUser = users[lastRemoved.userIdx] as SimUser;
        await expect(
          removedUser.t.query(api.comms.chat.listConversations, {
            organizationId: (orgs[lastRemoved.orgIdx] as OrgRec).id,
          }),
        ).rejects.toThrow(/Not a member of this organization/);
        bump(observed, "removedRejected");
      }

      // Cross-org leakage: the B-only sentinel can neither list org A
      // conversations nor read an org A thread through org B.
      await expect(
        sentinel.t.query(api.comms.chat.listConversations, {
          organizationId: orgAId,
        }),
      ).rejects.toThrow(/Not a member of this organization/);
      await expect(
        sentinel.t.query(api.comms.chat.listMessages, {
          organizationId: orgBId,
          threadId: convA1.threadId,
        }),
      ).rejects.toThrow(/not found|Not a member|not-a-room-member/);
      bump(observed, "crossOrgRejected");

      // Non-clean messages stay hidden in DTOs (org A main thread).
      await assertModerationHidden(0, convA1.threadId);
    }

    // ---- run loop ---------------------------------------------------------
    let opsRun = 0;
    async function runOp(kind: OpKind): Promise<void> {
      const advanceMin = randInt(rng, 5, 240);
      advanceBy(advanceMin * MINUTE_MS);
      refreshBans();
      const result = await executeOp(kind);
      await assertInvariants();
      if (result.success) bump(successes, kind);
      trace.record(`op:${kind}`, {
        advanceMin,
        outcome: result.outcome,
        org: result.orgIdx === null ? null : orgLabel(result.orgIdx),
        user:
          result.userIdx === null
            ? null
            : (users[result.userIdx] as SimUser).label,
        ...(result.detail ?? {}),
      });
      opsRun += 1;
    }

    const deck = [...OP_DECK];
    for (let i = deck.length - 1; i > 0; i--) {
      const j = randInt(rng, 0, i);
      const tmp = deck[i] as OpKind;
      deck[i] = deck[j] as OpKind;
      deck[j] = tmp;
    }
    for (const kind of deck) {
      await runOp(kind);
    }
    // Mop-up: guarantee every required op kind succeeded at least once
    // even when the shuffled deck's draws found no eligible target.
    for (const kind of REQUIRED_KINDS) {
      if ((successes[kind] ?? 0) === 0) {
        await runOp(kind);
      }
    }

    // Final sweep: every removed (org, user) pair, and DTO moderation
    // hiding on every conversation thread with an eligible reader.
    refreshBans();
    for (const org of orgs) {
      for (const [userIdx, rec] of org.memberships) {
        if (rec.status !== "removed") continue;
        const user = users[userIdx] as SimUser;
        if (isBannedNow(user)) continue;
        await expect(
          user.t.query(api.comms.chat.listConversations, {
            organizationId: org.id,
          }),
        ).rejects.toThrow(/Not a member of this organization/);
        bump(observed, "removedRejectedFinal");
      }
    }
    for (const conv of conversations) {
      const org = orgs[conv.orgIdx] as OrgRec;
      const owner = users[org.ownerIdx] as SimUser;
      const eligibleReader =
        [...conv.memberIdxs].find(
          (idx) =>
            isActiveMember(conv.orgIdx, idx) &&
            !isBannedNow(users[idx] as SimUser) &&
            !(users[idx] as SimUser).tombstoned,
        ) ?? owner.idx;
      const reader = users[eligibleReader] as SimUser;
      const listed = await reader.t.query(api.comms.chat.listMessages, {
        organizationId: org.id,
        threadId: conv.threadId,
        limit: 100,
      });
      for (const dto of listed) {
        if (dto.moderationStatus !== "clean") {
          expect(dto.content).toBe("");
          expect(dto.files).toHaveLength(0);
        }
      }
      bump(observed, "finalThreadSwept");
    }

    await flushScheduledFunctions(ctx.t);
    trace.record("final", {
      conversations: conversations.length,
      messages: trackedMessages.length,
      pendingInvites: pendingInvites.length,
    });

    return {
      seed,
      hash: trace.hash(),
      trace: trace.toString(),
      opsRun,
      successes,
      observed,
    };
  });
}

describe("identity/comms seeded simulation", () => {
  test("seeded op loop is deterministic per seed and diverges across seeds", {
    timeout: 180_000,
  }, async () => {
    const first = await runSimulation(1234);
    const repeated = await runSimulation(1234);
    const other = await runSimulation(9876);

    // Determinism: identical seed reproduces the identical trace.
    expect(repeated.hash).toBe(first.hash);
    expect(repeated.trace).toBe(first.trace);
    // Sanity: a different seed exercises a different op sequence.
    expect(other.hash).not.toBe(first.hash);

    for (const result of [first, other]) {
      expect(result.opsRun).toBeGreaterThanOrEqual(50);
      for (const kind of REQUIRED_KINDS) {
        expect(
          result.successes[kind] ?? 0,
          `seed ${result.seed} op ${kind}`,
        ).toBeGreaterThanOrEqual(1);
      }
      // Invariant probes actually fired during the run.
      expect(result.observed.tombstoneRejected).toBeGreaterThan(0);
      expect(result.observed.crossOrgRejected).toBeGreaterThan(0);
      expect(result.observed.flaggedHidden).toBeGreaterThan(0);
      expect(result.observed.banLifted).toBeGreaterThan(0);
    }
    // Semantic trace only: op kinds, outcome classes, and actor/org
    // labels — never raw emails or ids.
    expect(first.trace).not.toContain("@example.test");
  });
});
