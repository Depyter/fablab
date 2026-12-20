import type { Doc, Id } from "@convex/_generated/dataModel";
import * as React from "react";

export type CurrentUserProfile = Doc<"userProfile"> & {
  profilePicUrl: string | null;
  /** Derived legacy tier returned by identity.profiles.getMyProfile. */
  role: "admin" | "maker" | "client";
  orgRole: "owner" | "admin" | "staff" | "member" | null;
  organization: {
    _id: Id<"organizations">;
    name: string;
    slug: string;
    description: string | null;
    websiteUrl: string | null;
    timeZone: string;
    currency: string;
  } | null;
  memberships: Array<{
    organizationId: Id<"organizations">;
    organizationName: string;
    organizationSlug: string;
    role: "owner" | "admin" | "staff" | "member";
    status: "active" | "suspended";
  }>;
  defaultOrganizationId: Id<"organizations"> | null;
};

interface ProfileContextType {
  profile: CurrentUserProfile | null | undefined;
  isPending: boolean;
}

const ProfileContext = React.createContext<ProfileContextType | null>(null);

export function ProfileProvider({
  profile,
  isPending,
  children,
}: React.PropsWithChildren<{
  profile: CurrentUserProfile | undefined;
  isPending: boolean;
}>) {
  return (
    <ProfileContext.Provider value={{ profile, isPending }}>
      {children}
    </ProfileContext.Provider>
  );
}

export function useProfile() {
  const context = React.useContext(ProfileContext);

  if (!context) {
    throw new Error("useProfile must be used within a ProfileProvider.");
  }

  return context;
}
