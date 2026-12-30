import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Megaphone } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { EnumSelect } from "@/components/admin/shared/form-controls";
import { formatShortDateTime, plural } from "@/components/admin/shared/format";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SettingsQueryCard } from "./settings-card";

const occurrencesApi = api.events.occurrences;
type UpcomingOccurrence = FunctionReturnType<
  typeof occurrencesApi.listUpcomingOccurrences
>[number];
export function AnnouncementsSection() {
  const query = useQuery(
    convexQuery(occurrencesApi.listUpcomingOccurrences, { limit: 50 }),
  );
  const organizationQuery = useQuery(
    convexQuery(api.identity.organizations.getOrganization, {}),
  );
  const sendAnnouncement = useMutation(
    api.notify.announcements.sendAnnouncement,
  );
  const [occurrenceId, setOccurrenceId] = useState("");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const timeZone = organizationQuery.data?.timeZone;
  const occurrences: Array<UpcomingOccurrence> = query.data ?? [];
  const selected = occurrences.find((o) => o._id === occurrenceId);
  const canSend =
    selected !== undefined && title.trim() !== "" && message.trim() !== "";
  return (
    <SettingsQueryCard
      title="Announcements"
      description="Message everyone registered for an upcoming occurrence (excluding members who opted out)."
      query={query}
      errorTitle="Couldn’t load upcoming occurrences"
      skeletonRows={3}
    >
      <FieldGroup>
        {occurrences.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No upcoming occurrences to announce to right now.
          </p>
        ) : (
          <>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="ann-occurrence">Occurrence</FieldLabel>
                <EnumSelect
                  id="ann-occurrence"
                  value={occurrenceId}
                  onValueChange={setOccurrenceId}
                  placeholder="Pick an upcoming occurrence"
                  options={occurrences.map((occurrence) => ({
                    value: occurrence._id,
                    label: (
                      <>
                        {occurrence.eventTypeName} ·{" "}
                        {formatShortDateTime(occurrence.startsAt, timeZone)} ·{" "}
                        {occurrence.registeredCount}/{occurrence.capacity}{" "}
                        registered
                      </>
                    ),
                  }))}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="ann-title">Title</FieldLabel>
                <Input
                  id="ann-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="e.g. Room change for Saturday's session"
                  maxLength={200}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="ann-message">Message</FieldLabel>
                <Textarea
                  id="ann-message"
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  placeholder="What should participants know?"
                  rows={4}
                  maxLength={4000}
                />
              </Field>
            </FieldGroup>
            <ConfirmActionDialog
              trigger={
                <Button disabled={!canSend}>
                  <Megaphone aria-hidden="true" /> Send announcement
                </Button>
              }
              title="Send this announcement?"
              description={
                selected
                  ? `“${title.trim()}” will be emailed to registered participants of ${selected.eventTypeName} on ${formatShortDateTime(selected.startsAt, timeZone)}, except anyone who opted out of announcements.`
                  : null
              }
              confirmLabel="Send announcement"
              pendingLabel="Sending…"
              variant="default"
              onConfirm={async () => {
                if (!selected) return;
                const result = await sendAnnouncement({
                  occurrenceId: selected._id,
                  title: title.trim(),
                  message: message.trim(),
                });
                toast.success(
                  `Announcement queued for ${plural(result.recipientCount, "recipient")}`,
                );
                setTitle("");
                setMessage("");
              }}
            />
          </>
        )}
      </FieldGroup>
    </SettingsQueryCard>
  );
}
