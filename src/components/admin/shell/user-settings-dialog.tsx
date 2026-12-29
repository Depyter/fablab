import type { api } from "@convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { LogOut, Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { initialsOf } from "@/components/admin/shared/format";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { authClient } from "@/lib/auth-client";

export type UserSettingsProfile = FunctionReturnType<
  typeof api.identity.profiles.getMyProfile
>;

/** Sign out of Better Auth and reload so the signed-out gate renders. */
export async function signOutAndReload(): Promise<void> {
  try {
    const result = await authClient.signOut();
    if (result.error) {
      toast.error("Couldn't sign out. Please try again.");
      return;
    }
    window.location.reload();
  } catch {
    toast.error("Couldn't sign out. Please try again.");
  }
}

const THEME_OPTIONS = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
] as const;

const emptySubscribe = () => () => {};

/**
 * General user settings: account summary, theme preference (Light / Dark /
 * System via next-themes), and sign out. Opened from the sidebar user tile or
 * the mobile header avatar.
 */
export function UserSettingsDialog({
  open,
  onOpenChange,
  profile,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile?: UserSettingsProfile | null;
}) {
  const { theme, setTheme } = useTheme();
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
  const [signingOut, setSigningOut] = useState(false);

  const activeTheme = mounted ? (theme ?? "system") : "system";
  const roleCaption = profile
    ? (profile.orgRole ?? profile.role).toUpperCase()
    : null;

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await signOutAndReload();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>User settings</DialogTitle>
          <DialogDescription>
            Manage your account, appearance, and session.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-5">
          {profile ? (
            <div className="flex items-center gap-3 rounded-2xl border border-border bg-muted/30 p-3">
              <Avatar size="sm">
                {profile.profilePicUrl ? (
                  <AvatarImage src={profile.profilePicUrl} alt={profile.name} />
                ) : null}
                <AvatarFallback className="bg-primary text-xs font-semibold text-primary-foreground">
                  {initialsOf(profile.name)}
                </AvatarFallback>
              </Avatar>
              <div className="grid min-w-0 flex-1 leading-tight">
                <span className="truncate text-sm font-medium">
                  {profile.name}
                </span>
                {profile.email ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {profile.email}
                  </span>
                ) : null}
              </div>
              {roleCaption ? (
                <span className="shrink-0 text-xs font-medium tracking-wide text-muted-foreground">
                  {roleCaption}
                </span>
              ) : null}
            </div>
          ) : null}

          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium">Appearance</legend>
            <p className="text-xs text-muted-foreground">
              Choose how the admin dashboard looks on this device.
            </p>
            <RadioGroup
              value={activeTheme}
              onValueChange={(value) => setTheme(value)}
              className="mt-1 gap-2"
              aria-label="Theme"
            >
              {THEME_OPTIONS.map((option) => {
                const Icon = option.icon;
                const id = `user-theme-${option.value}`;
                return (
                  <Label
                    key={option.value}
                    htmlFor={id}
                    className="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl border border-border px-3 py-2 font-normal transition-colors hover:bg-muted/50"
                  >
                    <RadioGroupItem value={option.value} id={id} />
                    <Icon
                      aria-hidden="true"
                      className="size-4 text-muted-foreground"
                    />
                    <span className="text-sm font-medium">{option.label}</span>
                  </Label>
                );
              })}
            </RadioGroup>
          </fieldset>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 sm:min-h-9"
            disabled={signingOut}
            onClick={() => {
              void handleSignOut();
            }}
          >
            <LogOut aria-hidden="true" />
            {signingOut ? "Signing out…" : "Sign out"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
