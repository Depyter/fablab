import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SettingsQueryCard } from "./settings-card";

type NotificationSettingsData = FunctionReturnType<
  typeof api.notify.settings.getNotificationSettings
>;

type NotificationPreferencesData = FunctionReturnType<
  typeof api.notify.preferences.getMyNotificationPreferences
>;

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
  const tokens = text.split(/[,\s]+/).filter((part) => part.length > 0);
  const offsets: Array<number> = [];
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return null;
    const value = Number(token);
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    offsets.push(value);
  }
  return offsets;
}

function NotificationSettingsFields({
  settings,
  canManage,
}: {
  settings: NotificationSettingsData;
  canManage: boolean;
}) {
  const upsertSettings = useMutation(
    api.notify.settings.upsertNotificationSettings,
  );
  const [enabled, setEnabled] = useState(settings.quietHoursEnabled);
  const [startTime, setStartTime] = useState(
    minutesToTime(settings.quietHoursStartMinute),
  );
  const [endTime, setEndTime] = useState(
    minutesToTime(settings.quietHoursEndMinute),
  );
  const [offsetsText, setOffsetsText] = useState(
    settings.reminderOffsetsMinutes.join(", "),
  );
  const [busy, setBusy] = useState(false);

  const handleSave = async (event: SubmitEvent<HTMLFormElement>) => {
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
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => {
        void handleSave(event);
      }}
    >
      <FieldGroup>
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
              Notifications are held during quiet hours and delivered when they
              end.
            </span>
          </span>
        </label>
        <FieldGroup>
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
      </FieldGroup>
    </form>
  );
}

export function NotificationSettingsForm() {
  const settingsQuery = useQuery(
    convexQuery(api.notify.settings.getNotificationSettings, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const canManage = viewerHasRole(profileQuery.data, ["owner", "admin"]);
  const settings = settingsQuery.data;

  return (
    <SettingsQueryCard
      title="Notification settings"
      description="Organization-wide quiet hours and reminder timing. Defaults apply until you save."
      isPending={settingsQuery.isPending}
      isError={settingsQuery.isError}
      error={settingsQuery.error}
      errorTitle="Couldn’t load notification settings"
      onRetry={() => void settingsQuery.refetch()}
    >
      {settings ? (
        <NotificationSettingsFields
          key="default"
          settings={settings}
          canManage={canManage}
        />
      ) : null}
    </SettingsQueryCard>
  );
}

function MyNotificationPreferencesFields({
  preferences,
}: {
  preferences: NotificationPreferencesData;
}) {
  const setPrefs = useMutation(
    api.notify.preferences.setMyNotificationPreferences,
  );
  const [remindersOptOut, setRemindersOptOut] = useState(
    preferences.remindersOptOut,
  );
  const [announcementsOptOut, setAnnouncementsOptOut] = useState(
    preferences.announcementsOptOut,
  );
  const [busy, setBusy] = useState(false);

  const handleSave = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    try {
      await setPrefs({ remindersOptOut, announcementsOptOut });
      toast.success("Your notification preferences saved");
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => {
        void handleSave(event);
      }}
    >
      <FieldGroup>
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
                You won&apos;t receive upcoming-booking reminder notifications.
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
              onChange={(event) => setAnnouncementsOptOut(event.target.checked)}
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
          <Button type="submit" variant="outline" disabled={busy}>
            {busy ? "Saving…" : "Save my preferences"}
          </Button>
        </div>
      </FieldGroup>
    </form>
  );
}

export function MyNotificationPreferences() {
  const prefsQuery = useQuery(
    convexQuery(api.notify.preferences.getMyNotificationPreferences, {}),
  );
  const preferences = prefsQuery.data;

  return (
    <SettingsQueryCard
      title="My notification preferences"
      description="Only affects notifications sent to you, in this organization."
      isPending={prefsQuery.isPending}
      isError={prefsQuery.isError}
      error={prefsQuery.error}
      errorTitle="Couldn’t load preferences"
      onRetry={() => void prefsQuery.refetch()}
    >
      {preferences ? (
        <MyNotificationPreferencesFields
          key="prefs"
          preferences={preferences}
        />
      ) : null}
    </SettingsQueryCard>
  );
}
