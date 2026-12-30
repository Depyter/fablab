import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Check, Copy, KeyRound, Plus, Trash2 } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { formatShortDateTime, plural } from "@/components/admin/shared/format";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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

type WebhookEndpoint = FunctionReturnType<
  typeof api.webhooks.endpoints.listWebhookEndpoints
>[number];

type WebhookDelivery = FunctionReturnType<
  typeof api.webhooks.endpoints.listWebhookDeliveries
>[number];

type WebhookEndpointId = WebhookEndpoint["_id"];

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function DeliveryStatusPill({ status }: { status: string }) {
  if (status === "delivered") return <Badge variant="outline">Delivered</Badge>;
  if (status === "failed") return <Badge variant="outline">Failed</Badge>;
  if (status === "deadLetter") {
    return <Badge variant="destructive">Dead letter</Badge>;
  }
  if (status === "pending") return <Badge variant="outline">Pending</Badge>;
  return <Badge variant="secondary">{status}</Badge>;
}

function DeliveriesList({
  endpointId,
  endpointLabel,
}: {
  endpointId: WebhookEndpointId;
  endpointLabel: string;
}) {
  const deliveriesQuery = useQuery(
    convexQuery(api.webhooks.endpoints.listWebhookDeliveries, {
      endpointId,
      limit: 50,
    }),
  );
  const organizationQuery = useQuery(
    convexQuery(api.identity.organizations.getOrganization, {}),
  );
  const timeZone = organizationQuery.data?.timeZone;
  const deliveries: Array<WebhookDelivery> = deliveriesQuery.data ?? [];

  return (
    <div id={`webhook-deliveries-${endpointId}`} className="grid gap-3">
      <h3 className="text-base font-semibold tracking-tight">
        Recent deliveries{" "}
        <span className="text-sm font-normal text-muted-foreground">
          to {endpointLabel}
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
            <p className="p-4 text-sm text-muted-foreground">
              No deliveries yet for this endpoint.
            </p>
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

function EndpointRow({
  endpoint,
  selected,
  busy,
  onToggleDeliveries,
  onToggleActive,
  onRotate,
  onDelete,
}: {
  endpoint: WebhookEndpoint;
  selected: boolean;
  busy: boolean;
  onToggleDeliveries: () => void;
  onToggleActive: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="grid gap-3 py-4 transition-colors hover:bg-muted/50">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <button
          type="button"
          aria-expanded={selected}
          aria-controls={`webhook-deliveries-${endpoint._id}`}
          onClick={onToggleDeliveries}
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
          aria-controls={`webhook-deliveries-${endpoint._id}`}
          onClick={onToggleDeliveries}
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

function CreateEndpointDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (secret: string) => void;
}) {
  const createEndpoint = useMutation(
    api.webhooks.endpoints.createWebhookEndpoint,
  );
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [eventsText, setEventsText] = useState("");
  const [secretInput, setSecretInput] = useState("");
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setUrl("");
    setDescription("");
    setEventsText("");
    setSecretInput("");
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const handleCreate = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const events = eventsText
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    setBusy(true);
    try {
      const result = await createEndpoint({
        url: url.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(events.length > 0 ? { events } : {}),
        ...(secretInput.trim() ? { secret: secretInput.trim() } : {}),
      });
      reset();
      onOpenChange(false);
      onCreated(result.secret);
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New webhook endpoint</DialogTitle>
          <DialogDescription>
            Deliveries are POSTed with a signature header. Use the shared secret
            to verify them.
          </DialogDescription>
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
              <FieldDescription>
                Comma-separated event types, or * for all events. Leave blank
                for all events.
              </FieldDescription>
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
              <FieldDescription>
                32–256 characters if you bring your own.
              </FieldDescription>
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy || url.trim() === ""}>
              {busy ? "Creating…" : "Create endpoint"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SecretDialog({
  secret,
  onOpenChange,
}: {
  secret: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const handleCopySecret = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      toast.success("Secret copied");
    } catch {
      toast.error("Copy failed — select the secret and copy it manually");
    }
  };

  return (
    <Dialog open={secret !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Signing secret</DialogTitle>
          <DialogDescription>
            Copy this secret now and store it on your receiving service. It
            won&apos;t be shown again — rotating later is the only way to see a
            new one.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          readOnly
          value={secret ?? ""}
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
          <Button onClick={() => onOpenChange(false)}>
            <Check /> Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RotateEndpointDialog({
  endpoint,
  busy,
  onOpenChange,
  onConfirm,
}: {
  endpoint: WebhookEndpoint | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (endpoint: WebhookEndpoint) => void;
}) {
  return (
    <AlertDialog open={endpoint !== null} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Rotate signing secret?</AlertDialogTitle>
          <AlertDialogDescription>
            {endpoint
              ? `The current secret for ${hostOf(endpoint.url)} stops working immediately. Update your receiving service with the new secret right after rotating, or deliveries will fail signature checks.`
              : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy || endpoint === null}
            onClick={() => {
              if (endpoint) onConfirm(endpoint);
            }}
          >
            Rotate secret
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function DeleteEndpointDialog({
  endpoint,
  busy,
  onOpenChange,
  onConfirm,
}: {
  endpoint: WebhookEndpoint | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (endpoint: WebhookEndpoint) => void;
}) {
  return (
    <AlertDialog open={endpoint !== null} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete webhook endpoint?</AlertDialogTitle>
          <AlertDialogDescription>
            {endpoint
              ? `${hostOf(endpoint.url)} will stop receiving events immediately, and its delivery history will be removed. This cannot be undone.`
              : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy || endpoint === null}
            onClick={() => {
              if (endpoint) onConfirm(endpoint);
            }}
          >
            Delete endpoint
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function WebhooksSection() {
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const canManage = viewerHasRole(profileQuery.data, ["owner", "admin"]);
  const endpointsQuery = useQuery({
    ...convexQuery(api.webhooks.endpoints.listWebhookEndpoints, {}),
    enabled: canManage,
  });
  const updateEndpoint = useMutation(
    api.webhooks.endpoints.updateWebhookEndpoint,
  );
  const rotateSecret = useMutation(api.webhooks.endpoints.rotateWebhookSecret);
  const deleteEndpoint = useMutation(
    api.webhooks.endpoints.deleteWebhookEndpoint,
  );

  const [createOpen, setCreateOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [secretState, setSecretState] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WebhookEndpoint | null>(
    null,
  );
  const [rotateTarget, setRotateTarget] = useState<WebhookEndpoint | null>(
    null,
  );
  const [selectedEndpointId, setSelectedEndpointId] =
    useState<WebhookEndpointId | null>(null);

  const endpoints: Array<WebhookEndpoint> = endpointsQuery.data ?? [];
  const selectedEndpoint = endpoints.find((e) => e._id === selectedEndpointId);

  const handleToggleActive = async (endpoint: WebhookEndpoint) => {
    setBusyId(endpoint._id);
    try {
      await updateEndpoint({
        endpointId: endpoint._id,
        active: !endpoint.active,
      });
      toast.success(
        endpoint.active
          ? "Webhook endpoint paused"
          : "Webhook endpoint activated",
      );
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRotate = async (endpoint: WebhookEndpoint) => {
    setBusyId(endpoint._id);
    try {
      const result = await rotateSecret({ endpointId: endpoint._id });
      setSecretState(result.secret);
      setRotateTarget(null);
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (endpoint: WebhookEndpoint) => {
    setBusyId(endpoint._id);
    try {
      await deleteEndpoint({ endpointId: endpoint._id });
      toast.success("Webhook endpoint deleted");
      if (selectedEndpointId === endpoint._id) {
        setSelectedEndpointId(null);
      }
      setDeleteTarget(null);
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid gap-1">
              <h2 className="text-lg font-semibold tracking-tight">Webhooks</h2>
              <CardDescription>
                Signed event deliveries to external systems. Secrets are shown
                once — on creation and on rotation — and never again.
              </CardDescription>
            </div>
            {canManage ? (
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                <Plus aria-hidden="true" /> New endpoint
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {profileQuery.isPending ? (
            <div className="grid gap-3">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : !canManage ? (
            <p className="text-sm text-muted-foreground">
              Only owners and admins can view or manage webhook endpoints.
            </p>
          ) : endpointsQuery.isPending ? (
            <div className="grid gap-3">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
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
                    busy={busyId === endpoint._id}
                    onToggleDeliveries={() =>
                      setSelectedEndpointId(isSelected ? null : endpoint._id)
                    }
                    onToggleActive={() => {
                      void handleToggleActive(endpoint);
                    }}
                    onRotate={() => setRotateTarget(endpoint)}
                    onDelete={() => setDeleteTarget(endpoint)}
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
          endpointId={selectedEndpoint._id}
          endpointLabel={hostOf(selectedEndpoint.url)}
        />
      ) : null}

      <CreateEndpointDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(secret) => setSecretState(secret)}
      />

      <SecretDialog
        secret={secretState}
        onOpenChange={(open) => {
          if (!open) setSecretState(null);
        }}
      />

      <RotateEndpointDialog
        endpoint={rotateTarget}
        busy={busyId !== null}
        onOpenChange={(open) => {
          if (!open) setRotateTarget(null);
        }}
        onConfirm={(endpoint) => {
          void handleRotate(endpoint);
        }}
      />

      <DeleteEndpointDialog
        endpoint={deleteTarget}
        busy={busyId !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onConfirm={(endpoint) => {
          void handleDelete(endpoint);
        }}
      />
    </div>
  );
}
