import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { FormActions } from "@/components/admin/shared/form-controls";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SettingsQueryCard, useCanManageSettings } from "./settings-card";

const notifyQueries = api.notify.queries;
const notifyMutations = api.notify.mutations;
type NotificationSettingsData = FunctionReturnType<
  typeof notifyQueries.getNotificationSettings
>;
type NotificationPreferencesData = FunctionReturnType<
  typeof notifyQueries.getMyNotificationPreferences
>;
type CheckboxFieldProps = {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  title: string;
  description: string;
};
function minutesToTime(minutes: number): string {
  const safe = Math.min(Math.max(Math.trunc(minutes), 0), 1439);
  const hh = String(Math.floor(safe / 60)).padStart(2, "0");
  const mm = String(safe % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}
function timeToMinutes(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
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
function CheckboxField({
  id,
  checked,
  onChange,
  disabled = false,
  title,
  description,
}: CheckboxFieldProps) {
  return (
    <label
      htmlFor={id}
      className="flex min-h-11 cursor-pointer items-start gap-3"
    >
      <input
        id={id}
        type="checkbox"
        className="mt-0.5 size-5 shrink-0 accent-primary disabled:opacity-50"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="grid gap-0.5">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-sm text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}
function NotificationSettingsFields({
  settings,
  canManage,
}: {
  settings: NotificationSettingsData;
  canManage: boolean;
}) {
  const upsertSettings = useMutation(
    notifyMutations.upsertNotificationSettings,
  );
  const { pending, run } = useAdminAction();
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
    await run(
      () =>
        upsertSettings({
          quietHoursEnabled: enabled,
          quietHoursStartMinute: startMinute,
          quietHoursEndMinute: endMinute,
          reminderOffsetsMinutes: offsets,
        }),
      { successMessage: "Notification settings saved" },
    );
  };
  return (
    <form
      onSubmit={(event) => {
        void handleSave(event);
      }}
    >
      <FieldGroup>
        <CheckboxField
          id="quiet-enabled"
          checked={enabled}
          onChange={setEnabled}
          disabled={!canManage}
          title="Enable quiet hours"
          description="Notifications are held during quiet hours and delivered when they end."
        />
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
        <FormActions
          className="justify-start"
          pending={pending}
          submitLabel="Save notification settings"
          pendingLabel="Saving…"
          disabled={!canManage}
        />
      </FieldGroup>
    </form>
  );
}
export function NotificationSettingsForm() {
  const query = useQuery(
    convexQuery(notifyQueries.getNotificationSettings, {}),
  );
  const canManage = useCanManageSettings();
  return (
    <SettingsQueryCard
      title="Notification settings"
      description="Organization-wide quiet hours and reminder timing. Defaults apply until you save."
      query={query}
      errorTitle="Couldn’t load notification settings"
    >
      {query.data ? (
        <NotificationSettingsFields
          key="default"
          settings={query.data}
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
  const setPrefs = useMutation(notifyMutations.setMyNotificationPreferences);
  const { pending, run } = useAdminAction();
  const [remindersOptOut, setRemindersOptOut] = useState(
    preferences.remindersOptOut,
  );
  const [announcementsOptOut, setAnnouncementsOptOut] = useState(
    preferences.announcementsOptOut,
  );
  const handleSave = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    await run(() => setPrefs({ remindersOptOut, announcementsOptOut }), {
      successMessage: "Your notification preferences saved",
    });
  };
  return (
    <form
      onSubmit={(event) => {
        void handleSave(event);
      }}
    >
      <FieldGroup>
        <div className="grid gap-4">
          <CheckboxField
            id="pref-reminders"
            checked={remindersOptOut}
            onChange={setRemindersOptOut}
            title="Opt out of booking reminders"
            description="You won't receive upcoming-booking reminder notifications."
          />
          <CheckboxField
            id="pref-announcements"
            checked={announcementsOptOut}
            onChange={setAnnouncementsOptOut}
            title="Opt out of announcements"
            description="Organizers' announcements about occurrences you joined won't be sent to you."
          />
        </div>
        <div>
          <Button type="submit" variant="outline" disabled={pending}>
            {pending ? "Saving…" : "Save my preferences"}
          </Button>
        </div>
      </FieldGroup>
    </form>
  );
}
export function MyNotificationPreferences() {
  const query = useQuery(
    convexQuery(notifyQueries.getMyNotificationPreferences, {}),
  );
  return (
    <SettingsQueryCard
      title="My notification preferences"
      description="Only affects notifications sent to you, in this organization."
      query={query}
      errorTitle="Couldn’t load preferences"
    >
      {query.data ? (
        <MyNotificationPreferencesFields key="prefs" preferences={query.data} />
      ) : null}
    </SettingsQueryCard>
  );
}
