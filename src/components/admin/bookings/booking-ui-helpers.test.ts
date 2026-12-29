import { describe, expect, it } from "vitest";
import {
  type BookingViewerProfile,
  canStaffAct,
  getOutboxDeliveryState,
  isOutboxDeadLettered,
  isPlatformAdmin,
  type OutboxEventLike,
  viewerIsOrgAdmin,
} from "./ui-helpers";

function event(overrides: Partial<OutboxEventLike>): OutboxEventLike {
  return {
    consumedAt: 0,
    attempts: 0,
    lastError: null,
    deadLetteredAt: null,
    ...overrides,
  };
}

function profile(
  overrides: Partial<BookingViewerProfile> = {},
): BookingViewerProfile {
  return {
    _id: "profile-viewer",
    orgRole: "staff",
    privileges: [],
    ...overrides,
  };
}

describe("outbox dead-letter predicate", () => {
  it("detects real dead-lettered rows (consumedAt > 0 with deadLetteredAt)", () => {
    const dead = event({
      consumedAt: 1_000,
      deadLetteredAt: 1_000,
      attempts: 5,
      lastError: "provider exploded",
    });
    expect(isOutboxDeadLettered(dead)).toBe(true);
    expect(getOutboxDeliveryState(dead)).toBe("dead_letter");
  });

  it("detects legacy exhausted rows even without deadLetteredAt", () => {
    expect(
      isOutboxDeadLettered(
        event({
          consumedAt: 500,
          deadLetteredAt: null,
          attempts: 5,
          lastError: "boom",
        }),
      ),
    ).toBe(true);
    expect(
      isOutboxDeadLettered(
        event({
          consumedAt: 500,
          deadLetteredAt: undefined,
          attempts: 6,
          lastError: "boom",
        }),
      ),
    ).toBe(true);
  });

  it("does not treat malformed marker-only pending rows as dead", () => {
    const markerOnly = event({
      consumedAt: 0,
      deadLetteredAt: 1_000,
      attempts: 5,
      lastError: "boom",
    });
    expect(isOutboxDeadLettered(markerOnly)).toBe(false);
    expect(getOutboxDeliveryState(markerOnly)).toBe("pending");
  });

  it("requires both exhausted attempts and a recorded error for legacy rows", () => {
    expect(
      isOutboxDeadLettered(
        event({ consumedAt: 500, attempts: 4, lastError: "boom" }),
      ),
    ).toBe(false);
    expect(
      isOutboxDeadLettered(
        event({ consumedAt: 500, attempts: 5, lastError: null }),
      ),
    ).toBe(false);
  });

  it("classifies pending vs processed rows", () => {
    expect(getOutboxDeliveryState(event({ consumedAt: 0 }))).toBe("pending");
    expect(
      getOutboxDeliveryState(event({ consumedAt: 123, attempts: 1 })),
    ).toBe("processed");
  });
});

describe("booking action privilege helpers", () => {
  it("allows staff-tier roles and platform admins with active membership to act on others' bookings", () => {
    expect(canStaffAct(profile({ orgRole: "owner" }), "participant")).toBe(
      true,
    );
    expect(canStaffAct(profile({ orgRole: "admin" }), "participant")).toBe(
      true,
    );
    expect(canStaffAct(profile({ orgRole: "staff" }), "participant")).toBe(
      true,
    );
    expect(
      canStaffAct(
        profile({ orgRole: "member", privileges: ["platform.admin"] }),
        "participant",
      ),
    ).toBe(true);
    expect(
      canStaffAct(
        profile({ orgRole: "member", platformAdmin: true, privileges: [] }),
        "participant",
      ),
    ).toBe(true);
  });

  it("denies platform admins without an active org membership (no cross-org bypass)", () => {
    expect(
      canStaffAct(
        profile({ orgRole: null, privileges: ["platform.admin"] }),
        "participant",
      ),
    ).toBe(false);
    expect(
      canStaffAct(
        profile({ orgRole: undefined, platformAdmin: true }),
        "participant",
      ),
    ).toBe(false);
    expect(
      viewerIsOrgAdmin(
        profile({ orgRole: null, privileges: ["platform.admin"] }),
      ),
    ).toBe(false);
    expect(
      viewerIsOrgAdmin(profile({ orgRole: undefined, platformAdmin: true })),
    ).toBe(false);
  });

  it("never lets participants, plain members, or missing profiles act", () => {
    expect(canStaffAct(profile({ orgRole: "owner" }), "profile-viewer")).toBe(
      false,
    );
    expect(
      canStaffAct(
        profile({ privileges: ["platform.admin"] }),
        "profile-viewer",
      ),
    ).toBe(false);
    expect(
      canStaffAct(
        profile({
          orgRole: "member",
          platformAdmin: false,
          privileges: ["platform.admin"],
        }),
        "participant",
      ),
    ).toBe(false);
    expect(canStaffAct(profile({ orgRole: "member" }), "participant")).toBe(
      false,
    );
    expect(canStaffAct(profile({ orgRole: null }), "participant")).toBe(false);
    expect(canStaffAct(null, "participant")).toBe(false);
    expect(canStaffAct(undefined, "participant")).toBe(false);
  });

  it("recognizes platform admins with active membership for org-admin decisions", () => {
    expect(
      viewerIsOrgAdmin(
        profile({ orgRole: "member", privileges: ["platform.admin"] }),
      ),
    ).toBe(true);
    expect(
      viewerIsOrgAdmin(
        profile({ orgRole: "member", platformAdmin: true, privileges: [] }),
      ),
    ).toBe(true);
    expect(
      viewerIsOrgAdmin(
        profile({
          orgRole: "member",
          platformAdmin: false,
          privileges: ["platform.admin"],
        }),
      ),
    ).toBe(false);
    expect(viewerIsOrgAdmin(profile({ orgRole: "owner" }))).toBe(true);
    expect(viewerIsOrgAdmin(profile({ orgRole: "admin" }))).toBe(true);
    expect(viewerIsOrgAdmin(profile({ orgRole: "staff" }))).toBe(false);
    expect(viewerIsOrgAdmin(profile({ orgRole: "member" }))).toBe(false);
    expect(viewerIsOrgAdmin(null)).toBe(false);
  });

  it("isPlatformAdmin mirrors backend resolveActorPlatformAdmin precedence", () => {
    expect(isPlatformAdmin({ platformAdmin: true, privileges: [] })).toBe(true);
    expect(
      isPlatformAdmin({
        platformAdmin: false,
        privileges: ["platform.admin"],
      }),
    ).toBe(false);
    expect(isPlatformAdmin({ privileges: ["platform.admin"] })).toBe(true);
    expect(isPlatformAdmin({ privileges: ["org.create"] })).toBe(false);
    expect(isPlatformAdmin({ privileges: [] })).toBe(false);
    expect(isPlatformAdmin(null)).toBe(false);
  });
});
