// Pure UI/domain helpers for the admin booking detail/actions UI.
import { isViewerPlatformAdmin } from "@/components/admin/shared/permissions";

export interface BookingViewerProfile {
  _id: string;
  orgRole?: string | null;
  platformAdmin?: boolean;
  privileges?: ReadonlyArray<string> | null;
}
const STAFF_ROLES = new Set(["owner", "admin", "staff"]);
const ORG_ROLES = new Set(["owner", "admin", "staff", "member"]);
function hasActiveOrgRole(role: string | null | undefined): boolean {
  return typeof role === "string" && ORG_ROLES.has(role);
}
/** Mirrors backend `resolveActorPlatformAdmin`: boolean wins over privileges. */
export function isPlatformAdmin(
  profile:
    | Pick<BookingViewerProfile, "platformAdmin" | "privileges">
    | null
    | undefined,
): boolean {
  return isViewerPlatformAdmin(profile);
}
/** Mirrors backend `actorIsStaffTier`: non-participant staff or platform admin with org membership. */
export function canStaffAct(
  profile: BookingViewerProfile | null | undefined,
  participantProfileId: string,
): boolean {
  if (!profile) return false;
  if (profile._id === participantProfileId) return false;
  if (!hasActiveOrgRole(profile.orgRole)) return false;
  return isPlatformAdmin(profile) || STAFF_ROLES.has(profile.orgRole ?? "");
}
/** Mirrors backend `actorIsOrgAdmin`: owner/admin or platform admin with org membership. */
export function viewerIsOrgAdmin(
  profile:
    | Pick<BookingViewerProfile, "orgRole" | "platformAdmin" | "privileges">
    | null
    | undefined,
): boolean {
  if (!profile) return false;
  if (!hasActiveOrgRole(profile.orgRole)) return false;
  return (
    isPlatformAdmin(profile) ||
    profile.orgRole === "owner" ||
    profile.orgRole === "admin"
  );
}
