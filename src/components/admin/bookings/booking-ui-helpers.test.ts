import { describe, expect, it } from "vitest";
import {
  type BookingViewerProfile,
  canStaffAct,
  isPlatformAdmin,
  viewerIsOrgAdmin,
} from "./ui-helpers";

const profile = (
  overrides: Partial<BookingViewerProfile> = {},
): BookingViewerProfile => ({
  _id: "profile-viewer",
  orgRole: "staff",
  privileges: [],
  ...overrides,
});

describe("booking action privilege helpers", () => {
  it("allows staff-tier roles and platform admins with active membership to act on others' bookings", () => {
    for (const overrides of [
      { orgRole: "owner" },
      { orgRole: "admin" },
      { orgRole: "staff" },
      { orgRole: "member", privileges: ["platform.admin"] },
      { orgRole: "member", platformAdmin: true, privileges: [] },
    ] satisfies Array<Partial<BookingViewerProfile>>) {
      expect(canStaffAct(profile(overrides), "participant")).toBe(true);
    }
  });

  it("denies platform admins without an active org membership (no cross-org bypass)", () => {
    for (const overrides of [
      { orgRole: null, privileges: ["platform.admin"] },
      { orgRole: undefined, platformAdmin: true },
    ] satisfies Array<Partial<BookingViewerProfile>>) {
      expect(canStaffAct(profile(overrides), "participant")).toBe(false);
      expect(viewerIsOrgAdmin(profile(overrides))).toBe(false);
    }
  });

  it("never lets participants, plain members, or missing profiles act", () => {
    for (const [viewer, participantId] of [
      [profile({ orgRole: "owner" }), "profile-viewer"],
      [profile({ privileges: ["platform.admin"] }), "profile-viewer"],
      [
        profile({
          orgRole: "member",
          platformAdmin: false,
          privileges: ["platform.admin"],
        }),
        "participant",
      ],
      [profile({ orgRole: "member" }), "participant"],
      [profile({ orgRole: null }), "participant"],
      [null, "participant"],
      [undefined, "participant"],
    ] as const) {
      expect(canStaffAct(viewer, participantId)).toBe(false);
    }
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
      isPlatformAdmin({ platformAdmin: false, privileges: ["platform.admin"] }),
    ).toBe(false);
    expect(isPlatformAdmin({ privileges: ["platform.admin"] })).toBe(true);
    expect(isPlatformAdmin({ privileges: ["org.create"] })).toBe(false);
    expect(isPlatformAdmin({ privileges: [] })).toBe(false);
    expect(isPlatformAdmin(null)).toBe(false);
  });
});
