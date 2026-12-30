// Viewer-permission predicates mirroring backend Actor derivation: honor both
// the explicit `platformAdmin` flag and the `platform.admin` privilege.

interface ViewerAccessProfile {
  orgRole?: string | null;
  platformAdmin?: boolean;
  privileges?: ReadonlyArray<string> | null;
}

const STAFF_ROLES: ReadonlyArray<string> = ["owner", "admin", "staff"];

/** True when the viewer holds deployment-wide platform admin status. */
export function isViewerPlatformAdmin(
  profile:
    | Pick<ViewerAccessProfile, "platformAdmin" | "privileges">
    | null
    | undefined,
): boolean {
  return (
    profile?.platformAdmin === true ||
    profile?.privileges?.includes("platform.admin") === true
  );
}

/** True when the viewer is a platform admin or holds one of the allowed roles. */
export function viewerHasRole(
  profile:
    | Pick<ViewerAccessProfile, "orgRole" | "platformAdmin" | "privileges">
    | null
    | undefined,
  allowedRoles: ReadonlyArray<string>,
): boolean {
  if (!profile) return false;
  if (isViewerPlatformAdmin(profile)) return true;
  return (
    typeof profile.orgRole === "string" &&
    allowedRoles.includes(profile.orgRole)
  );
}

/** True when the viewer may access staff-tier admin surfaces. */
export function isViewerStaffTier(
  profile:
    | Pick<ViewerAccessProfile, "orgRole" | "platformAdmin" | "privileges">
    | null
    | undefined,
): boolean {
  return viewerHasRole(profile, STAFF_ROLES);
}
