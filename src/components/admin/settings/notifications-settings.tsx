import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { FormSection } from "@/components/ui/form-section";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
      <FormSection title="Notification settings">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </FormSection>
    );
  }

  if (settingsQuery.isError || !settings) {
    return (
      <FormSection title="Notification settings">
        <p className="text-sm text-destructive">
          {settingsQuery.isError
            ? errorMessage(settingsQuery.error)
            : "Notification settings unavailable."}
        </p>
      </FormSection>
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
      <FormSection
        title="Notification settings"
        description="Organization-wide quiet hours and reminder timing. Defaults apply until you save."
      >
        <div className="flex items-start gap-3">
          <input
            id="quiet-enabled"
            type="checkbox"
            className="mt-1 size-4 accent-primary"
            checked={enabled}
            disabled={!canManage}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <div className="grid gap-0.5">
            <Label htmlFor="quiet-enabled">Enable quiet hours</Label>
            <p className="text-sm text-muted-foreground">
              Notifications are held during quiet hours and delivered when they
              end.
            </p>
          </div>
        </div>
        <FieldGroup className="gap-4 sm:grid-cols-2">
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
            Comma-separated minutes before a booking or occurrence, e.g. 60 (1
            hour) and 1440 (1 day). Up to 10 values.
          </FieldDescription>
        </Field>
        {!canManage ? (
          <p className="text-sm text-muted-foreground">
            Only owners and admins can change notification settings.
          </p>
        ) : null}
        <div>
          <Button type="submit" disabled={busy || !canManage}>
            {busy ? "Saving…" : "Save notification settings"}
          </Button>
        </div>
      </FormSection>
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
      <FormSection title="My notification preferences">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </FormSection>
    );
  }

  if (prefsQuery.isError || !prefs) {
    return (
      <FormSection title="My notification preferences">
        <p className="text-sm text-destructive">
          {prefsQuery.isError
            ? errorMessage(prefsQuery.error)
            : "Preferences unavailable."}
        </p>
      </FormSection>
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
      <FormSection
        title="My notification preferences"
        description="Only affects notifications sent to you, in this organization."
      >
        <div className="grid gap-4">
          <div className="flex items-start gap-3">
            <input
              id="pref-reminders"
              type="checkbox"
              className="mt-1 size-4 accent-primary"
              checked={remindersOptOut}
              onChange={(event) => setRemindersOptOut(event.target.checked)}
            />
            <div className="grid gap-0.5">
              <Label htmlFor="pref-reminders">
                Opt out of booking reminders
              </Label>
              <p className="text-sm text-muted-foreground">
                You won&apos;t receive upcoming-booking reminder notifications.
              </p>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <input
              id="pref-announcements"
              type="checkbox"
              className="mt-1 size-4 accent-primary"
              checked={announcementsOptOut}
              onChange={(event) => setAnnouncementsOptOut(event.target.checked)}
            />
            <div className="grid gap-0.5">
              <Label htmlFor="pref-announcements">
                Opt out of announcements
              </Label>
              <p className="text-sm text-muted-foreground">
                Organizers&apos; announcements about occurrences you joined
                won&apos;t be sent to you.
              </p>
            </div>
          </div>
        </div>
        <div>
          <Button type="submit" variant="outline" disabled={busy}>
            {busy ? "Saving…" : "Save my preferences"}
          </Button>
        </div>
      </FormSection>
    </form>
  );
}
