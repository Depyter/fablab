// Service side page: full-height sheet for creating a service, viewing
// its details, and editing it in place (mirrors the booking peek on
// Today). Pricing is read-only here — price books are versioned and
// managed from the Price books tab; edits save via updateEventType.
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useConvexMutation } from "@convex-dev/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import {
  errorMessage,
  formatMinutes,
  formatPeso,
  parsePesosToCents,
  parsePositiveInt,
} from "./format";

export type PriceItemLike = {
  itemId: string;
  variantName?: string;
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
};

export type PriceBookLike = {
  _id: string;
  name: string;
  currency: string;
  status: string;
  items: PriceItemLike[];
};

export type EventTypeRow = {
  _id: Id<"eventTypes">;
  name: string;
  slug: string;
  description: string;
  durationMinutes: number;
  capacity: number;
  visibility: string;
  timeZone?: string;
  availability?: string;
  status: string;
  recurrenceFreq?: string;
  priceBookId?: Id<"priceBooks">;
};

type PriceKind = "flat" | "time";
type Visibility = "public" | "unlisted" | "private";
type TimeUnit = "minute" | "hour" | "day";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function priceSummary(book: PriceBookLike | undefined): string {
  if (!book) return "No price book";
  const base = book.items.find((item) => !item.variantName) ?? book.items[0];
  if (!base) return "No price items";
  if (base.kind === "flat") {
    return `${formatPeso(base.amountCents, book.currency)} flat`;
  }
  const unit = base.unitName ?? "hour";
  return `${formatPeso(base.setupFeeCents, book.currency)} + ${formatPeso(base.timeRateCents, book.currency)}/${unit}`;
}

function DetailItem({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className ?? "grid gap-0.5"}>
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

function ServiceDetails({
  service,
  book,
  onEdit,
}: {
  service: EventTypeRow;
  book: PriceBookLike | undefined;
  onEdit: () => void;
}) {
  return (
    <div className="grid gap-5">
      <div>
        <Button onClick={onEdit}>
          <Pencil aria-hidden="true" />
          Edit service
        </Button>
      </div>
      <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
        <DetailItem label="Slug">{service.slug}</DetailItem>
        <DetailItem label="Visibility">
          {service.visibility.charAt(0).toUpperCase() +
            service.visibility.slice(1)}
          {service.availability === "unavailable" ? " · Unavailable" : ""}
        </DetailItem>
        <DetailItem label="Capacity">{service.capacity}</DetailItem>
        <DetailItem label="Duration">
          {formatMinutes(service.durationMinutes)}
        </DetailItem>
        {service.recurrenceFreq ? (
          <DetailItem label="Recurrence">{service.recurrenceFreq}</DetailItem>
        ) : null}
        {service.timeZone ? (
          <DetailItem label="Time zone">{service.timeZone}</DetailItem>
        ) : null}
        <DetailItem label="Price book">
          {book ? `${book.name} (${book.status})` : "None linked"}
        </DetailItem>
        <DetailItem label="Pricing">{priceSummary(book)}</DetailItem>
        <DetailItem label="Description" className="grid gap-0.5 sm:col-span-2">
          <span className="font-normal text-muted-foreground">
            {service.description || "—"}
          </span>
        </DetailItem>
      </dl>
      {book && book.items.length > 0 ? (
        <div className="grid gap-2 border-t border-border pt-4">
          <h3 className="text-sm font-semibold">Price items</h3>
          <ul className="grid gap-1.5">
            {book.items.map((item) => (
              <li
                key={`${item.itemId}-${item.variantName ?? "base"}`}
                className="flex flex-wrap items-center gap-2 text-sm"
              >
                <span className="font-medium">{item.itemId}</span>
                {item.variantName ? (
                  <Badge variant="secondary">{item.variantName}</Badge>
                ) : null}
                <span className="text-muted-foreground">
                  {item.kind === "flat"
                    ? `${formatPeso(item.amountCents, book.currency)} flat`
                    : `${formatPeso(item.setupFeeCents, book.currency)} setup + ${formatPeso(item.timeRateCents, book.currency)}/${item.unitName ?? "hour"}`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Last-resort time zone for new/edited services. Preferences, in order:
 * the service's own zone, then the organization zone threaded in via
 * `orgTimeZone`. "Asia/Manila" is used only when neither is available
 * (a caller with no organization context) — it must not silently override
 * an organization's configured zone.
 */
const FALLBACK_SERVICE_TIME_ZONE = "Asia/Manila";

function ServiceForm({
  service,
  book,
  orgTimeZone,
  onDone,
  onCancel,
}: {
  service: EventTypeRow | null;
  book: PriceBookLike | undefined;
  /** Organization IANA zone from the caller, when available. */
  orgTimeZone?: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const defaultTimeZone = orgTimeZone?.trim()
    ? orgTimeZone.trim()
    : FALLBACK_SERVICE_TIME_ZONE;
  const queryClient = useQueryClient();
  const createPriceBookWithItem = useConvexMutation(
    api.catalog.priceBooks.createPriceBookWithItem,
  );
  const createEventType = useConvexMutation(
    api.events.eventTypes.createEventType,
  );
  const updateEventType = useConvexMutation(
    api.events.eventTypes.updateEventType,
  );
  const isEdit = service !== null;

  const [submitting, setSubmitting] = React.useState(false);
  const [name, setName] = React.useState(service?.name ?? "");
  const [slug, setSlug] = React.useState("");
  const [description, setDescription] = React.useState(
    service?.description ?? "",
  );
  const [timeZone, setTimeZone] = React.useState(
    service?.timeZone ?? defaultTimeZone,
  );
  const [durationMinutes, setDurationMinutes] = React.useState(
    service ? String(service.durationMinutes) : "60",
  );
  const [capacity, setCapacity] = React.useState(
    service ? String(service.capacity) : "12",
  );
  const [visibility, setVisibility] = React.useState<Visibility>(
    (service?.visibility as Visibility | undefined) ?? "public",
  );
  const [kind, setKind] = React.useState<PriceKind>("flat");
  const [amountPesos, setAmountPesos] = React.useState("");
  const [setupFeePesos, setSetupFeePesos] = React.useState("");
  const [timeRatePesos, setTimeRatePesos] = React.useState("");
  const [unitName, setUnitName] = React.useState<TimeUnit>("hour");

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.error("Name is required");
      return;
    }
    if (!description.trim()) {
      toast.error("Description is required");
      return;
    }
    const duration = parsePositiveInt(durationMinutes);
    if (duration === null) {
      toast.error("Duration must be a positive whole number of minutes");
      return;
    }
    const cap = parsePositiveInt(capacity);
    if (cap === null) {
      toast.error("Capacity must be a positive whole number");
      return;
    }

    setSubmitting(true);
    try {
      if (isEdit) {
        await updateEventType({
          eventTypeId: service._id,
          name: trimmedName,
          description: description.trim(),
          timeZone: timeZone.trim() || defaultTimeZone,
          durationMinutes: duration,
          capacity: cap,
          visibility,
        });
        toast.success("Service updated", { description: trimmedName });
        void queryClient.invalidateQueries();
        onDone();
        return;
      }

      const amountCents =
        kind === "flat" ? parsePesosToCents(amountPesos) : null;
      const setupFeeCents =
        kind === "time" ? parsePesosToCents(setupFeePesos) : null;
      const timeRateCents =
        kind === "time" ? parsePesosToCents(timeRatePesos) : null;
      if (kind === "flat" && amountCents === null) {
        toast.error("Enter a valid flat amount in pesos");
        return;
      }
      if (
        kind === "time" &&
        (setupFeeCents === null || timeRateCents === null)
      ) {
        toast.error("Enter valid setup fee and time rate in pesos");
        return;
      }

      const resolvedSlug = slug.trim() ? slugify(slug) : slugify(trimmedName);
      const itemId = resolvedSlug || `service-${Date.now().toString(36)}`;
      const { priceBookId } = await createPriceBookWithItem({
        name: `${trimmedName} price book`,
        currency: "PHP",
        items: [
          kind === "flat"
            ? {
                itemId,
                kind: "flat" as const,
                amountCents: amountCents ?? 0,
              }
            : {
                itemId,
                kind: "time" as const,
                setupFeeCents: setupFeeCents ?? 0,
                timeRateCents: timeRateCents ?? 0,
                unitName,
              },
        ],
      });
      await createEventType({
        name: trimmedName,
        slug: slug.trim() ? resolvedSlug : undefined,
        description: description.trim(),
        timeZone: timeZone.trim() || defaultTimeZone,
        durationMinutes: duration,
        capacity: cap,
        visibility,
        priceBookId,
      });
      toast.success("Service created", {
        description: trimmedName,
      });
      void queryClient.invalidateQueries();
      setName("");
      setSlug("");
      setDescription("");
      setAmountPesos("");
      setSetupFeePesos("");
      setTimeRatePesos("");
      onDone();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="grid gap-4">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="service-name">Name</FieldLabel>
          <Input
            id="service-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Intro to laser cutting"
          />
        </Field>
        {isEdit ? null : (
          <Field>
            <FieldLabel htmlFor="service-slug">Slug (optional)</FieldLabel>
            <Input
              id="service-slug"
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              placeholder="Auto-generated from name"
            />
          </Field>
        )}
        <Field>
          <FieldLabel htmlFor="service-description">Description</FieldLabel>
          <Textarea
            id="service-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="What participants get and make…"
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <FieldLabel htmlFor="service-duration">
              Duration (minutes)
            </FieldLabel>
            <Input
              id="service-duration"
              inputMode="numeric"
              value={durationMinutes}
              onChange={(event) => setDurationMinutes(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="service-capacity">Capacity</FieldLabel>
            <Input
              id="service-capacity"
              inputMode="numeric"
              value={capacity}
              onChange={(event) => setCapacity(event.target.value)}
            />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <FieldLabel htmlFor="service-timezone">Time zone</FieldLabel>
            <Input
              id="service-timezone"
              value={timeZone}
              onChange={(event) => setTimeZone(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="service-visibility">Visibility</FieldLabel>
            <Select
              value={visibility}
              onValueChange={(value) => setVisibility(value as Visibility)}
            >
              <SelectTrigger id="service-visibility">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="public">Public</SelectItem>
                <SelectItem value="unlisted">Unlisted</SelectItem>
                <SelectItem value="private">Private</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </div>
        {isEdit ? (
          <p className="text-sm text-muted-foreground">
            Pricing is read-only here ({priceSummary(book)}). Manage price books
            from the Price books tab.
          </p>
        ) : (
          <>
            <Field>
              <FieldLabel htmlFor="service-kind">Price kind</FieldLabel>
              <Select
                value={kind}
                onValueChange={(value) => setKind(value as PriceKind)}
              >
                <SelectTrigger id="service-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="flat">Flat (workshop)</SelectItem>
                  <SelectItem value="time">Time-based (fabrication)</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {kind === "flat" ? (
              <Field>
                <FieldLabel htmlFor="service-amount">Amount (₱)</FieldLabel>
                <Input
                  id="service-amount"
                  inputMode="decimal"
                  value={amountPesos}
                  onChange={(event) => setAmountPesos(event.target.value)}
                  placeholder="500.00"
                />
              </Field>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Field>
                    <FieldLabel htmlFor="service-setup">
                      Setup fee (₱)
                    </FieldLabel>
                    <Input
                      id="service-setup"
                      inputMode="decimal"
                      value={setupFeePesos}
                      onChange={(event) => setSetupFeePesos(event.target.value)}
                      placeholder="100.00"
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="service-rate">Rate (₱)</FieldLabel>
                    <Input
                      id="service-rate"
                      inputMode="decimal"
                      value={timeRatePesos}
                      onChange={(event) => setTimeRatePesos(event.target.value)}
                      placeholder="250.00"
                    />
                  </Field>
                </div>
                <Field>
                  <FieldLabel htmlFor="service-unit">Rate per</FieldLabel>
                  <Select
                    value={unitName}
                    onValueChange={(value) => setUnitName(value as TimeUnit)}
                  >
                    <SelectTrigger id="service-unit">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="minute">Minute</SelectItem>
                      <SelectItem value="hour">Hour</SelectItem>
                      <SelectItem value="day">Day</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              </>
            )}
          </>
        )}
      </FieldGroup>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={submitting}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={submitting}>
          {submitting
            ? isEdit
              ? "Saving…"
              : "Creating…"
            : isEdit
              ? "Save changes"
              : "Create service"}
        </Button>
      </div>
    </form>
  );
}

export function ServiceSidePage({
  open,
  onOpenChange,
  service,
  book,
  orgTimeZone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  service?: EventTypeRow | null;
  book?: PriceBookLike;
  /**
   * Organization IANA zone used as the default for a service without its
   * own zone. Optional: when unavailable the form keeps its documented
   * "Asia/Manila" last-resort fallback.
   */
  orgTimeZone?: string;
}) {
  const [editing, setEditing] = React.useState(false);
  const isCreate = !service;
  const isEditing = isCreate || editing;

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
    >
      <SheetContent side="right" wide className="flex flex-col">
        <SheetHeader>
          <SheetTitle>
            {isCreate
              ? "New service"
              : isEditing
                ? "Edit service"
                : service.name}
          </SheetTitle>
          <SheetDescription>
            {isCreate
              ? "Creates a price book with one price item, then the service linked to it. Images are not supported in this version yet."
              : isEditing
                ? "Update the service details. Pricing is managed from the Price books tab."
                : "Service details and pricing."}
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-4 sm:px-6 sm:pb-6">
            {isEditing ? (
              <ServiceForm
                service={service ?? null}
                book={book}
                orgTimeZone={orgTimeZone}
                onDone={() => {
                  if (isCreate) onOpenChange(false);
                  else setEditing(false);
                }}
                onCancel={() => {
                  if (isCreate) onOpenChange(false);
                  else setEditing(false);
                }}
              />
            ) : (
              <ServiceDetails
                service={service}
                book={book}
                onEdit={() => setEditing(true)}
              />
            )}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
