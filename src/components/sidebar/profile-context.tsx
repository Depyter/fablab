import type { Doc } from "@convex/_generated/dataModel";
import * as React from "react";

export type CurrentUserProfile = Omit<
  Doc<"userProfile">,
  "banReason" | "banExpiresAt"
> & {
  profilePicUrl?: string | null;
  /** Derived legacy tier returned by users.getUserProfile (not stored). */
  role: "admin" | "maker" | "client";
  banned?: boolean;
  banReason?: string | null;
  banExpiresAt?: number | null;
  banExpires?: number | null;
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
