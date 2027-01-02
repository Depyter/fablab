import { describe, expect, it } from "vitest";
import {
  isViewerPlatformAdmin,
  isViewerStaffTier,
  viewerHasRole,
} from "./permissions";

describe("viewer platform admin precedence", () => {
  it("lets an explicit false platformAdmin override a stale privilege", () => {
    const profile = {
      orgRole: "member",
      platformAdmin: false,
      privileges: ["platform.admin"],
    };
    expect(isViewerPlatformAdmin(profile)).toBe(false);
    expect(viewerHasRole(profile, ["owner", "admin"])).toBe(false);
    expect(isViewerStaffTier(profile)).toBe(false);
  });

  it("accepts an explicit true platformAdmin even without privileges", () => {
    const profile = {
      orgRole: "member",
      platformAdmin: true,
      privileges: [],
    };
    expect(isViewerPlatformAdmin(profile)).toBe(true);
    expect(viewerHasRole(profile, ["owner", "admin"])).toBe(true);
    expect(isViewerStaffTier(profile)).toBe(true);
  });

  it("falls back to the platform.admin privilege when the boolean is absent", () => {
    const profile = { orgRole: "member", privileges: ["platform.admin"] };
    expect(isViewerPlatformAdmin(profile)).toBe(true);
    expect(viewerHasRole(profile, ["owner", "admin"])).toBe(true);
    expect(isViewerStaffTier(profile)).toBe(true);
  });

  it("falls back to org roles when not a platform admin", () => {
    expect(
      viewerHasRole(
        { orgRole: "admin", platformAdmin: false, privileges: [] },
        ["owner", "admin"],
      ),
    ).toBe(true);
    expect(
      isViewerStaffTier({
        orgRole: "member",
        platformAdmin: false,
        privileges: [],
      }),
    ).toBe(false);
    expect(viewerHasRole(null, ["owner", "admin"])).toBe(false);
  });
});
