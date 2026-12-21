import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/admin/shared/states";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "./errors";

function minutesToTime(minutes: number): string {
  const safe = Math.min(Math.max(Math.trunc(minutes), 0), 1439);
  const hh = String(Math.floor(safe / 60)).padStart(2, "0");
  const mm = String(safe % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function timeToMinutes(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function parseOffsets(text: string): Array<number> | null {
  const parts = text
    .split(/[,\s]+/)
    .filter((part) => part.length > 0)
    .map(Number);
  if (parts.some((n) => !Number.isSafeInteger(n) || n <= 0)) return null;
  return parts;
}

export function NotificationSettingsForm() {
  const settingsQuery = useQuery(
    convexQuery(api.notify.settings.getNotificationSettings, {}),
  );
  const upsertSettings = useMutation(
    api.notify.settings.upsertNotificationSettings,
  );

  const [enabled, setEnabled] = useState(false);
  const [startTime, setStartTime] = useState("22:00");
  const [endTime, setEndTime] = useState("07:00");
  const [offsetsText, setOffsetsText] = useState("60");
  const [busy, setBusy] = useState(false);

  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const viewerOrgRole = profileQuery.data?.orgRole ?? null;
  const canView = (roles: Array<string>): boolean =>
    (profileQuery.data?.privileges ?? []).includes("platform.admin") ||
    roles.includes(viewerOrgRole ?? "");
  const canManage = canView(["owner", "admin"]);

  const settings = settingsQuery.data;
  // Initialize fields from the query ONCE so refetches cannot clobber edits.
  const initializedRef = useRef(false);
  useEffect(() => {
    if (!settings || initializedRef.current) return;
    initializedRef.current = true;
    setEnabled(settings.quietHoursEnabled);
    setStartTime(minutesToTime(settings.quietHoursStartMinute));
    setEndTime(minutesToTime(settings.quietHoursEndMinute));
    setOffsetsText(settings.reminderOffsetsMinutes.join(", "));
  }, [settings]);

  if (settingsQuery.isPending) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              Notification settings
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

  if (settingsQuery.isError || !settings) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              Notification settings
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <ErrorState
              title="Couldn’t load notification settings"
              message={
                settingsQuery.isError
                  ? errorMessage(settingsQuery.error)
                  : "Notification settings unavailable."
              }
              onRetry={() => void settingsQuery.refetch()}
            />
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    const startMinute = timeToMinutes(startTime);
    const endMinute = timeToMinutes(endTime);
    if (startMinute === null || endMinute === null) {
      toast.error("Enter quiet hours as HH:MM times");
      return;
    }
    const offsets = parseOffsets(offsetsText);
    if (offsets === null) {
      toast.error("Reminder offsets must be positive whole minutes");
      return;
    }
    setBusy(true);
    try {
      await upsertSettings({
        quietHoursEnabled: enabled,
        quietHoursStartMinute: startMinute,
        quietHoursEndMinute: endMinute,
        reminderOffsetsMinutes: offsets,
      });
      toast.success("Notification settings saved");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={handleSave}>
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              Notification settings
            </h2>
          </CardTitle>
          <CardDescription>
            Organization-wide quiet hours and reminder timing. Defaults apply
            until you save.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <label
              htmlFor="quiet-enabled"
              className="flex min-h-11 cursor-pointer items-start gap-3"
            >
              <input
                id="quiet-enabled"
                type="checkbox"
                className="mt-0.5 size-5 shrink-0 accent-primary disabled:opacity-50"
                checked={enabled}
                disabled={!canManage}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              <span className="grid gap-0.5">
                <span className="text-sm font-medium">Enable quiet hours</span>
                <span className="text-sm text-muted-foreground">
                  Notifications are held during quiet hours and delivered when
                  they end.
                </span>
              </span>
            </label>
            <FieldGroup className="gap-4 sm:grid sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="quiet-start">Quiet hours start</FieldLabel>
                <Input
                  id="quiet-start"
                  type="time"
                  value={startTime}
                  disabled={!enabled || !canManage}
                  onChange={(event) => setStartTime(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="quiet-end">Quiet hours end</FieldLabel>
                <Input
                  id="quiet-end"
                  type="time"
                  value={endTime}
                  disabled={!enabled || !canManage}
                  onChange={(event) => setEndTime(event.target.value)}
                />
              </Field>
            </FieldGroup>
            <Field>
              <FieldLabel htmlFor="reminder-offsets">
                Reminder offsets (minutes before)
              </FieldLabel>
              <Input
                id="reminder-offsets"
                value={offsetsText}
                disabled={!canManage}
                onChange={(event) => setOffsetsText(event.target.value)}
                placeholder="60, 1440"
              />
              <FieldDescription>
                Comma-separated minutes before a booking or occurrence, e.g. 60
                (1 hour) and 1440 (1 day). Up to 10 values.
              </FieldDescription>
            </Field>
            {!canManage ? (
              <p className="text-sm text-muted-foreground">
                Only owners and admins can change notification settings.
              </p>
            ) : null}
            <div>
              <Button
                type="submit"
                className="w-full sm:w-auto"
                disabled={busy || !canManage}
              >
                {busy ? "Saving…" : "Save notification settings"}
              </Button>
            </div>
          </FieldGroup>
        </CardContent>
      </Card>
    </form>
  );
}

export function MyNotificationPreferences() {
  const prefsQuery = useQuery(
    convexQuery(api.notify.preferences.getMyNotificationPreferences, {}),
  );
  const setPrefs = useMutation(
    api.notify.preferences.setMyNotificationPreferences,
  );

  const [remindersOptOut, setRemindersOptOut] = useState(false);
  const [announcementsOptOut, setAnnouncementsOptOut] = useState(false);
  const [busy, setBusy] = useState(false);

  const prefs = prefsQuery.data;
  // Initialize fields from the query ONCE so refetches cannot clobber edits.
  const initializedRef = useRef(false);
  useEffect(() => {
    if (!prefs || initializedRef.current) return;
    initializedRef.current = true;
    setRemindersOptOut(prefs.remindersOptOut);
    setAnnouncementsOptOut(prefs.announcementsOptOut);
  }, [prefs]);

  if (prefsQuery.isPending) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              My notification preferences
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

  if (prefsQuery.isError || !prefs) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              My notification preferences
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <ErrorState
              title="Couldn’t load preferences"
              message={
                prefsQuery.isError
                  ? errorMessage(prefsQuery.error)
                  : "Preferences unavailable."
              }
              onRetry={() => void prefsQuery.refetch()}
            />
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await setPrefs({ remindersOptOut, announcementsOptOut });
      toast.success("Your notification preferences saved");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={handleSave}>
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              My notification preferences
            </h2>
          </CardTitle>
          <CardDescription>
            Only affects notifications sent to you, in this organization.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <div className="grid gap-4">
              <label
                htmlFor="pref-reminders"
                className="flex min-h-11 cursor-pointer items-start gap-3"
              >
                <input
                  id="pref-reminders"
                  type="checkbox"
                  className="mt-0.5 size-5 shrink-0 accent-primary"
                  checked={remindersOptOut}
                  onChange={(event) => setRemindersOptOut(event.target.checked)}
                />
                <span className="grid gap-0.5">
                  <span className="text-sm font-medium">
                    Opt out of booking reminders
                  </span>
                  <span className="text-sm text-muted-foreground">
                    You won&apos;t receive upcoming-booking reminder
                    notifications.
                  </span>
                </span>
              </label>
              <label
                htmlFor="pref-announcements"
                className="flex min-h-11 cursor-pointer items-start gap-3"
              >
                <input
                  id="pref-announcements"
                  type="checkbox"
                  className="mt-0.5 size-5 shrink-0 accent-primary"
                  checked={announcementsOptOut}
                  onChange={(event) =>
                    setAnnouncementsOptOut(event.target.checked)
                  }
                />
                <span className="grid gap-0.5">
                  <span className="text-sm font-medium">
                    Opt out of announcements
                  </span>
                  <span className="text-sm text-muted-foreground">
                    Organizers&apos; announcements about occurrences you joined
                    won&apos;t be sent to you.
                  </span>
                </span>
              </label>
            </div>
            <div>
              <Button
                type="submit"
                variant="outline"
                className="w-full sm:w-auto"
                disabled={busy}
              >
                {busy ? "Saving…" : "Save my preferences"}
              </Button>
            </div>
          </FieldGroup>
        </CardContent>
      </Card>
    </form>
  );
}
