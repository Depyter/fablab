import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Pencil, Plus } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  EnumSelect,
  type EnumSelectOption,
  FormActions,
} from "@/components/admin/shared/form-controls";
import { ErrorState } from "@/components/admin/shared/states";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useCanManageSettings } from "./settings-card";

const templateQueries = api.notify.queries;
const templateMutations = api.notify.mutations;
type TemplateRow = FunctionReturnType<
  typeof templateQueries.listNotificationTemplates
>[number];
type TemplateChannel = TemplateRow["channel"];
type TemplateDialogProps = { editing: TemplateRow | null; onClose: () => void };
// Keys the backend accepts (mirrors the built-in defaults in
// convex/notify/templateData.ts) and the placeholders each key may use.
const TEMPLATE_KEYS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  [
    "booking.created",
    ["bookingTitle", "participantName", "totalCents", "kind"],
  ],
  ["booking.statusChanged", ["bookingTitle", "participantName", "from", "to"]],
  ["booking.cancelled", ["bookingTitle", "participantName"]],
  ["booking.rescheduled", ["title", "startsAt", "endsAt"]],
  ["occurrence.rescheduled", ["eventTypeName", "startsAt", "endsAt"]],
  ["occurrence.cancelled", ["eventTypeName", "startsAt"]],
  [
    "payment.recorded",
    ["bookingTitle", "participantName", "amountCents", "reference", "verified"],
  ],
  [
    "payment.submitted",
    ["bookingTitle", "participantName", "amountCents", "reference", "verified"],
  ],
  ["payment.refunded", ["bookingTitle", "participantName", "amountCents"]],
  ["reminder.upcoming", ["bookingTitle", "participantName", "startsAt"]],
  ["announcement.generic", ["title", "message"]],
];
const DEFAULT_TEMPLATE_KEY = TEMPLATE_KEYS[0]?.[0] ?? "booking.created";
const TEMPLATE_KEY_OPTIONS: ReadonlyArray<EnumSelectOption> = TEMPLATE_KEYS.map(
  ([key]) => ({
    value: key,
    label: <span className="font-mono text-xs">{key}</span>,
  }),
);
const TEMPLATE_CHANNEL_OPTIONS: ReadonlyArray<
  EnumSelectOption<TemplateChannel>
> = [
  { value: "email", label: "Email" },
  { value: "inApp", label: "In-app" },
];
function TemplateDialog({ editing, onClose }: TemplateDialogProps) {
  const upsertTemplate = useMutation(
    templateMutations.upsertNotificationTemplate,
  );
  const { pending, run } = useAdminAction();
  const [key, setKey] = useState(() => editing?.key ?? DEFAULT_TEMPLATE_KEY);
  const [channel, setChannel] = useState<TemplateChannel>(
    editing?.channel ?? "email",
  );
  const [subject, setSubject] = useState(editing?.subjectTemplate ?? "");
  const [body, setBody] = useState(editing?.bodyTemplate ?? "");
  const selectedVariables =
    TEMPLATE_KEYS.find(([templateKey]) => templateKey === key)?.[1] ?? [];
  const handleSave = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    await run(
      () =>
        upsertTemplate({
          key,
          channel,
          subjectTemplate: subject,
          bodyTemplate: body,
        }),
      {
        successMessage: editing ? "Template updated" : "Template saved",
        onSuccess: onClose,
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {editing ? "Edit template" : "New template"}
          </DialogTitle>
          <DialogDescription>
            Saving creates an override for this event key and channel in this
            organization.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            void handleSave(event);
          }}
          className="grid gap-4"
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="tpl-key">Event key</FieldLabel>
              <EnumSelect
                id="tpl-key"
                value={key}
                onValueChange={setKey}
                options={TEMPLATE_KEY_OPTIONS}
                fallback={DEFAULT_TEMPLATE_KEY}
                placeholder="Pick an event"
                disabled={editing !== null}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="tpl-channel">Channel</FieldLabel>
              <EnumSelect
                id="tpl-channel"
                value={channel}
                onValueChange={setChannel}
                options={TEMPLATE_CHANNEL_OPTIONS}
                placeholder="Pick a channel"
                disabled={editing !== null}
              />
            </Field>
          </FieldGroup>
          <Field>
            <FieldLabel htmlFor="tpl-subject">Subject</FieldLabel>
            <Input
              id="tpl-subject"
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
              placeholder="Booking received: {{bookingTitle}}"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="tpl-body">Body</FieldLabel>
            <Textarea
              id="tpl-body"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder="Hello {{participantName}}, …"
              rows={5}
            />
            <FieldDescription>
              {selectedVariables.length > 0
                ? `Placeholders for ${key}: ${selectedVariables.map((variable) => `{{${variable}}}`).join(", ")}`
                : "No placeholders are defined for this key."}
            </FieldDescription>
          </Field>
          <FormActions
            pending={pending}
            submitLabel="Save template"
            pendingLabel="Saving…"
            disabled={subject.trim() === "" || body.trim() === ""}
            onCancel={onClose}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}
export function TemplatesSection() {
  const templatesQuery = useQuery(
    convexQuery(templateQueries.listNotificationTemplates, {}),
  );
  const canManage = useCanManageSettings();
  const archiveTemplate = useMutation(
    templateMutations.archiveNotificationTemplate,
  );
  const [dialog, setDialog] = useState<{ editing: TemplateRow | null } | null>(
    null,
  );
  const [archiveTarget, setArchiveTarget] = useState<TemplateRow | null>(null);
  const templates: Array<TemplateRow> = templatesQuery.data ?? [];
  const description = `Custom overrides per event and channel. Templates you archive fall back to the built-in default.${canManage ? "" : " Only owners and admins can change templates."}`;
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1">
            <h2 className="text-lg font-semibold tracking-tight">
              Notification templates
            </h2>
            <CardDescription>{description}</CardDescription>
          </div>
          {canManage ? (
            <Button size="sm" onClick={() => setDialog({ editing: null })}>
              <Plus aria-hidden="true" /> New template
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        {templatesQuery.isPending ? (
          <div className="grid gap-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : templatesQuery.isError ? (
          <ErrorState
            title="Couldn’t load templates"
            message={cleanErrorMessage(templatesQuery.error)}
            onRetry={() => void templatesQuery.refetch()}
          />
        ) : templates.length === 0 ? (
          <p className="py-1 text-sm text-muted-foreground">
            No custom templates yet — built-in defaults are used for every
            notification until you save an override.
          </p>
        ) : (
          <div className="divide-y divide-border/60">
            {templates.map((template) => (
              <div
                key={template._id}
                className="flex flex-wrap items-center gap-x-3 gap-y-2.5 py-3.5"
              >
                <div className="grid min-w-0 flex-1 basis-56 gap-0.5">
                  {canManage ? (
                    <button
                      type="button"
                      onClick={() => setDialog({ editing: template })}
                      className="w-fit cursor-pointer text-left font-mono text-xs font-medium break-all hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:text-sm"
                    >
                      {template.key}
                    </button>
                  ) : (
                    <span className="font-mono text-xs font-medium break-all sm:text-sm">
                      {template.key}
                    </span>
                  )}
                  <span
                    className="truncate text-xs text-muted-foreground"
                    title={template.subjectTemplate}
                  >
                    {template.subjectTemplate}
                  </span>
                </div>
                <Badge variant="outline">{template.channel}</Badge>
                {template.status === "active" ? (
                  <Badge variant="outline">Active</Badge>
                ) : (
                  <Badge variant="secondary">Archived</Badge>
                )}
                {canManage ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setDialog({ editing: template })}
                    >
                      <Pencil aria-hidden="true" /> Edit
                    </Button>
                    {template.status === "active" ? (
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => setArchiveTarget(template)}
                      >
                        Archive
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </CardContent>
      {dialog ? (
        <TemplateDialog
          key={dialog.editing?._id ?? "new"}
          editing={dialog.editing}
          onClose={() => setDialog(null)}
        />
      ) : null}
      <ConfirmActionDialog
        open={archiveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
        title={
          archiveTarget
            ? `Archive template ${archiveTarget.key}?`
            : "Archive template?"
        }
        description="Notifications for this event will fall back to the built-in default template. You can save a new override any time."
        confirmLabel="Archive template"
        successMessage="Template archived — the built-in default applies again"
        onConfirm={async () => {
          if (!archiveTarget) return;
          await archiveTemplate({ templateId: archiveTarget._id });
        }}
      />
    </Card>
  );
}
