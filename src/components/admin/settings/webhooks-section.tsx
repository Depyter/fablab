import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Check, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { FormActions } from "@/components/admin/shared/form-controls";
import { formatShortDateTime, plural } from "@/components/admin/shared/format";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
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
  DialogFooter,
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

const epQueries = api.webhooks.queries;
const epMutations = api.webhooks.mutations;
const NO_DELIVERIES = "No deliveries yet for this endpoint.";
const CREATE_DESC =
  "Deliveries are POSTed with a signature header. Use the shared secret to verify them.";
const EVENTS_DESC =
  "Comma-separated event types, or * for all events. Leave blank for all events.";
const SECRET_FIELD_DESC = "32–256 characters if you bring your own.";
const SECRET_DESC =
  "Copy this secret now and store it on your receiving service. It won't be shown again — rotating later is the only way to see a new one.";
const WEBHOOKS_DESC =
  "Signed event deliveries to external systems. Secrets are shown once — on creation and on rotation — and never again.";
const NO_ACCESS =
  "Only owners and admins can view or manage webhook endpoints.";
type Endpoint = FunctionReturnType<
  typeof epQueries.listWebhookEndpoints
>[number];
type Delivery = FunctionReturnType<
  typeof epQueries.listWebhookDeliveries
>[number];
type EndpointId = Endpoint["_id"];
type PillVariant = "outline" | "destructive" | "secondary";
type PillMeta = { label: string; variant: PillVariant };
const DELIVERY_STATUS: Record<string, PillMeta> = {
  delivered: { label: "Delivered", variant: "outline" },
  failed: { label: "Failed", variant: "outline" },
  deadLetter: { label: "Dead letter", variant: "destructive" },
  pending: { label: "Pending", variant: "outline" },
};
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
function DeliveryStatusPill({ status }: { status: string }) {
  const fallback: PillMeta = { label: status, variant: "secondary" };
  const meta =
    (Object.hasOwn(DELIVERY_STATUS, status)
      ? DELIVERY_STATUS[status]
      : undefined) ?? fallback;
  return <Badge variant={meta.variant}>{meta.label}</Badge>;
}
type DeliveriesListProps = { id: EndpointId; label: string };
function DeliveriesList({ id, label }: DeliveriesListProps) {
  const deliveriesQuery = useQuery(
    convexQuery(epQueries.listWebhookDeliveries, {
      endpointId: id,
      limit: 50,
    }),
  );
  const organizationQuery = useQuery(
    convexQuery(api.identity.queries.getOrganization, {}),
  );
  const timeZone = organizationQuery.data?.timeZone;
  const deliveries: Array<Delivery> = deliveriesQuery.data ?? [];
  return (
    <div id={`webhook-deliveries-${id}`} className="grid gap-3">
      <h3 className="text-base font-semibold tracking-tight">
        Recent deliveries{" "}
        <span className="text-sm font-normal text-muted-foreground">
          to {label}
        </span>
      </h3>
      <Card size="sm">
        <CardContent>
          {deliveriesQuery.isPending ? (
            <div className="grid gap-3 p-4">
              <Skeleton className="h-11 w-full" />
              <Skeleton className="h-11 w-full" />
            </div>
          ) : deliveriesQuery.isError ? (
            <ErrorState
              title="Couldn’t load deliveries"
              message={cleanErrorMessage(deliveriesQuery.error)}
              onRetry={() => void deliveriesQuery.refetch()}
              className="m-4"
            />
          ) : deliveries.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">{NO_DELIVERIES}</p>
          ) : (
            <div className="divide-y divide-border/60">
              {deliveries.map((delivery) => (
                <div
                  key={delivery._id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3.5 text-sm"
                >
                  <span className="min-w-0 flex-1 basis-48 truncate font-mono text-xs font-medium">
                    {delivery.eventType}
                  </span>
                  <DeliveryStatusPill status={delivery.status} />
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {plural(delivery.attempts, "attempt")}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {formatShortDateTime(delivery.createdAt, timeZone)}
                  </span>
                  {delivery.lastError ? (
                    <span className="w-full text-xs wrap-break-word text-destructive">
                      {delivery.lastError}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
type EndpointRowProps = {
  endpoint: Endpoint;
  selected: boolean;
  busy: boolean;
  onToggle: () => void;
  onToggleActive: () => void;
  onRotate: () => void;
  onDelete: () => void;
};
function EndpointRow({
  endpoint,
  selected,
  busy,
  onToggle,
  onToggleActive,
  onRotate,
  onDelete,
}: EndpointRowProps) {
  const deliveriesId = `webhook-deliveries-${endpoint._id}`;
  return (
    <div className="grid gap-3 py-4 transition-colors hover:bg-muted/50">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <button
          type="button"
          aria-expanded={selected}
          aria-controls={deliveriesId}
          onClick={onToggle}
          className="grid min-w-0 flex-1 basis-64 cursor-pointer gap-0.5 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <span className="font-medium break-all">{hostOf(endpoint.url)}</span>
          <span className="font-mono text-xs break-all text-muted-foreground">
            {endpoint.url}
          </span>
          {endpoint.description ? (
            <span className="text-sm wrap-break-word text-muted-foreground">
              {endpoint.description}
            </span>
          ) : null}
        </button>
        <div className="flex max-w-full flex-wrap items-center gap-1.5">
          {endpoint.events.map((event) => (
            <Badge key={event} variant="outline">
              {event}
            </Badge>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant={endpoint.active ? "secondary" : "outline"}
          aria-pressed={endpoint.active}
          disabled={busy}
          onClick={onToggleActive}
        >
          <span
            aria-hidden="true"
            className={
              endpoint.active
                ? "size-1.5 rounded-full bg-primary"
                : "size-1.5 rounded-full bg-muted-foreground/60"
            }
          />
          {endpoint.active ? "Active" : "Paused"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-expanded={selected}
          aria-controls={deliveriesId}
          onClick={onToggle}
        >
          Deliveries
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={onRotate}>
          <KeyRound aria-hidden="true" /> Rotate secret
        </Button>
        <Button
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={onDelete}
        >
          <Trash2 aria-hidden="true" /> Delete
        </Button>
      </div>
    </div>
  );
}
type CreateDialogProps = { close: () => void; created: (s: string) => void };
function CreateEndpointDialog({ close, created }: CreateDialogProps) {
  const createEndpoint = useMutation(epMutations.createWebhookEndpoint);
  const { pending, run } = useAdminAction();
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [eventsText, setEventsText] = useState("");
  const [secretInput, setSecretInput] = useState("");
  const handleCreate = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const events = eventsText
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    await run(
      () =>
        createEndpoint({
          url: url.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(events.length > 0 ? { events } : {}),
          ...(secretInput.trim() ? { secret: secretInput.trim() } : {}),
        }),
      {
        onSuccess: (result) => {
          close();
          created(result.secret);
        },
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New webhook endpoint</DialogTitle>
          <DialogDescription>{CREATE_DESC}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            void handleCreate(event);
          }}
          className="grid gap-4"
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="wh-url">URL</FieldLabel>
              <Input
                id="wh-url"
                type="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://example.org/webhooks/fablab"
              />
              <FieldDescription>Must be a public https URL.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="wh-desc">Description (optional)</FieldLabel>
              <Input
                id="wh-desc"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="e.g. Accounting sync"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="wh-events">Events</FieldLabel>
              <Input
                id="wh-events"
                value={eventsText}
                onChange={(event) => setEventsText(event.target.value)}
                placeholder="booking.created, payment.recorded"
              />
              <FieldDescription>{EVENTS_DESC}</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="wh-secret">
                Signing secret (optional)
              </FieldLabel>
              <Input
                id="wh-secret"
                type="password"
                autoComplete="new-password"
                value={secretInput}
                onChange={(event) => setSecretInput(event.target.value)}
                placeholder="Leave blank to generate one"
              />
              <FieldDescription>{SECRET_FIELD_DESC}</FieldDescription>
            </Field>
          </FieldGroup>
          <FormActions
            pending={pending}
            submitLabel="Create endpoint"
            pendingLabel="Creating…"
            disabled={url.trim() === ""}
            onCancel={close}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}
type SecretDialogProps = { secret: string; onClose: () => void };
function SecretDialog({ secret, onClose }: SecretDialogProps) {
  const handleCopySecret = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      toast.success("Secret copied");
    } catch {
      toast.error("Copy failed — select the secret and copy it manually");
    }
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
          <DialogTitle>Signing secret</DialogTitle>
          <DialogDescription>{SECRET_DESC}</DialogDescription>
        </DialogHeader>
        <Textarea
          readOnly
          value={secret}
          rows={3}
          aria-label="Webhook signing secret"
          onFocus={(event) => event.currentTarget.select()}
        />
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              void handleCopySecret();
            }}
          >
            <Copy /> Copy secret
          </Button>
          <Button onClick={onClose}>
            <Check /> Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
type ConfirmTarget = { kind: "rotate" | "delete"; endpoint: Endpoint };
export function WebhooksSection() {
  const profileQuery = useQuery(
    convexQuery(api.identity.queries.getMyProfile, {}),
  );
  const canManage = viewerHasRole(profileQuery.data, ["owner", "admin"]);
  const endpointsQuery = useQuery({
    ...convexQuery(epQueries.listWebhookEndpoints, {}),
    enabled: canManage,
  });
  const updateEndpoint = useMutation(epMutations.updateWebhookEndpoint);
  const rotateSecret = useMutation(epMutations.rotateWebhookSecret);
  const deleteEndpoint = useMutation(epMutations.deleteWebhookEndpoint);
  const { run } = useAdminAction();
  const [createOpen, setCreateOpen] = useState(false);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [secretState, setSecretState] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(
    null,
  );
  const [selectedEndpointId, setSelectedEndpointId] =
    useState<EndpointId | null>(null);
  const endpoints: Array<Endpoint> = endpointsQuery.data ?? [];
  const selectedEndpoint = endpoints.find((e) => e._id === selectedEndpointId);
  const confirmEndpoint = confirmTarget?.endpoint;
  const isDelete = confirmTarget?.kind === "delete";
  const confirmLabel = isDelete ? "Delete endpoint" : "Rotate secret";
  const confirmDescription = confirmEndpoint
    ? isDelete
      ? `${hostOf(confirmEndpoint.url)} will stop receiving events immediately, and its delivery history will be removed. This cannot be undone.`
      : `The current secret for ${hostOf(confirmEndpoint.url)} stops working immediately. Update your receiving service with the new secret right after rotating, or deliveries will fail signature checks.`
    : null;
  const markEndpointBusy = (endpointId: string, busy: boolean) => {
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(endpointId);
      else next.delete(endpointId);
      return next;
    });
  };
  const handleToggleActive = async (endpoint: Endpoint) => {
    const pending = run(
      () =>
        updateEndpoint({ endpointId: endpoint._id, active: !endpoint.active }),
      {
        actionKey: `toggleActive:${endpoint._id}`,
        successMessage: endpoint.active
          ? "Webhook endpoint paused"
          : "Webhook endpoint activated",
      },
    );
    if (!pending) return;
    markEndpointBusy(endpoint._id, true);
    try {
      await pending;
    } finally {
      markEndpointBusy(endpoint._id, false);
    }
  };
  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid gap-1">
              <h2 className="text-lg font-semibold tracking-tight">Webhooks</h2>
              <CardDescription>{WEBHOOKS_DESC}</CardDescription>
            </div>
            {canManage ? (
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                <Plus aria-hidden="true" /> New endpoint
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {profileQuery.isPending || (canManage && endpointsQuery.isPending) ? (
            <div className="grid gap-3">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : !canManage ? (
            <p className="text-sm text-muted-foreground">{NO_ACCESS}</p>
          ) : endpointsQuery.isError ? (
            <ErrorState
              title="Couldn’t load webhook endpoints"
              message={cleanErrorMessage(endpointsQuery.error)}
              onRetry={() => void endpointsQuery.refetch()}
            />
          ) : endpoints.length === 0 ? (
            <EmptyState
              titleAs="h3"
              title="No webhook endpoints yet"
              description="Create one to start receiving signed organization events."
              className="py-8"
            />
          ) : (
            <div className="divide-y divide-border/60">
              {endpoints.map((endpoint) => {
                const isSelected = selectedEndpointId === endpoint._id;
                return (
                  <EndpointRow
                    key={endpoint._id}
                    endpoint={endpoint}
                    selected={isSelected}
                    busy={busyIds.has(endpoint._id)}
                    onToggle={() =>
                      setSelectedEndpointId(isSelected ? null : endpoint._id)
                    }
                    onToggleActive={() => {
                      void handleToggleActive(endpoint);
                    }}
                    onRotate={() =>
                      setConfirmTarget({ kind: "rotate", endpoint })
                    }
                    onDelete={() =>
                      setConfirmTarget({ kind: "delete", endpoint })
                    }
                  />
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
      {selectedEndpoint ? (
        <DeliveriesList
          key={selectedEndpoint._id}
          id={selectedEndpoint._id}
          label={hostOf(selectedEndpoint.url)}
        />
      ) : null}
      {createOpen ? (
        <CreateEndpointDialog
          close={() => setCreateOpen(false)}
          created={setSecretState}
        />
      ) : null}
      {secretState !== null ? (
        <SecretDialog
          secret={secretState}
          onClose={() => setSecretState(null)}
        />
      ) : null}
      <ConfirmActionDialog
        open={confirmTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmTarget(null);
        }}
        title={isDelete ? "Delete webhook endpoint?" : "Rotate signing secret?"}
        description={confirmDescription}
        confirmLabel={confirmLabel}
        pendingLabel={confirmLabel}
        variant={isDelete ? "destructive" : "default"}
        successMessage={isDelete ? "Webhook endpoint deleted" : undefined}
        onConfirm={async () => {
          if (!confirmTarget) return;
          const { kind, endpoint } = confirmTarget;
          if (kind === "delete") {
            await deleteEndpoint({ endpointId: endpoint._id });
            if (selectedEndpointId === endpoint._id) {
              setSelectedEndpointId(null);
            }
          } else {
            const result = await rotateSecret({ endpointId: endpoint._id });
            setConfirmTarget(null);
            setSecretState(result.secret);
          }
        }}
      />
    </div>
  );
}
