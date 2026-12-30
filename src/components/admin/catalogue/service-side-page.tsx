import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import type { FunctionReturnType } from "convex/server";
import { Pencil } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { FormActions } from "@/components/admin/shared/form-controls";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldGroup } from "@/components/ui/field";
import {
  basePriceItem,
  formatMinutes,
  itemPriceLabel,
  parsePesosToCents,
  parsePositiveInt,
} from "./format";
import { DetailSheet, SelectField, TextAreaField, TextField } from "./shared";

export type PriceBookRow = FunctionReturnType<
  typeof api.catalog.priceBooks.listPriceBooks
>[number];

export type PriceItemRow = PriceBookRow["items"][number];

export type EventTypeRow = FunctionReturnType<
  typeof api.events.eventTypes.listEventTypes
>[number];

const VISIBILITY_CHOICES = [
  { value: "public", label: "Public" },
  { value: "unlisted", label: "Unlisted" },
  { value: "private", label: "Private" },
] as const;
type Visibility = (typeof VISIBILITY_CHOICES)[number]["value"];

const PRICE_KIND_CHOICES = [
  { value: "flat", label: "Flat (workshop)" },
  { value: "time", label: "Time-based (fabrication)" },
] as const;
type PriceKind = (typeof PRICE_KIND_CHOICES)[number]["value"];

const TIME_UNIT_CHOICES = [
  { value: "minute", label: "Minute" },
  { value: "hour", label: "Hour" },
  { value: "day", label: "Day" },
] as const;
type TimeUnit = (typeof TIME_UNIT_CHOICES)[number]["value"];

type NewPriceItem =
  | { itemId: string; kind: "flat"; amountCents: number }
  | {
      itemId: string;
      kind: "time";
      setupFeeCents: number;
      timeRateCents: number;
      unitName: TimeUnit;
    };

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function priceSummary(book: PriceBookRow | undefined): string {
  if (!book) return "No price book";
  const base = basePriceItem(book);
  if (!base) return "No price items";
  const label = itemPriceLabel(base, book.currency);
  return base.kind === "flat" ? `${label} flat` : label;
}

function visibilityLabel(service: EventTypeRow): string {
  const base =
    service.visibility.charAt(0).toUpperCase() + service.visibility.slice(1);
  return service.availability === "unavailable"
    ? `${base} · Unavailable`
    : base;
}

function ServiceDetails({
  service,
  book,
  onEdit,
}: {
  service: EventTypeRow;
  book: PriceBookRow | undefined;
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
        <DetailItem label="Slug" value={service.slug} />
        <DetailItem label="Visibility" value={visibilityLabel(service)} />
        <DetailItem label="Capacity" value={service.capacity} />
        <DetailItem
          label="Duration"
          value={formatMinutes(service.durationMinutes)}
        />
        {service.recurrenceFreq ? (
          <DetailItem label="Recurrence" value={service.recurrenceFreq} />
        ) : null}
        {service.timeZone ? (
          <DetailItem label="Time zone" value={service.timeZone} />
        ) : null}
        <DetailItem
          label="Price book"
          value={book ? `${book.name} (${book.status})` : "None linked"}
        />
        <DetailItem label="Pricing" value={priceSummary(book)} />
        <DetailItem
          label="Description"
          className="sm:col-span-2"
          value={
            <span className="font-normal text-muted-foreground">
              {service.description || "—"}
            </span>
          }
        />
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
                  {itemPriceLabel(item, book.currency)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

const FALLBACK_SERVICE_TIME_ZONE = "Asia/Manila";

function ServiceForm({
  service,
  book,
  orgTimeZone,
  onDone,
  onCancel,
}: {
  service: EventTypeRow | null;
  book: PriceBookRow | undefined;
  orgTimeZone?: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const defaultTimeZone = orgTimeZone?.trim()
    ? orgTimeZone.trim()
    : FALLBACK_SERVICE_TIME_ZONE;
  const createPriceBookWithItem = useConvexMutation(
    api.catalog.priceBooks.createPriceBookWithItem,
  );
  const createEventType = useConvexMutation(
    api.events.eventTypes.createEventType,
  );
  const updateEventType = useConvexMutation(
    api.events.eventTypes.updateEventType,
  );
  const { pending, run } = useAdminAction();
  const isEdit = service !== null;

  const [name, setName] = useState(service?.name ?? "");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState(service?.description ?? "");
  const [timeZoneOverride, setTimeZoneOverride] = useState<string | null>(
    service?.timeZone ?? null,
  );
  const timeZone = timeZoneOverride ?? defaultTimeZone;
  const [durationMinutes, setDurationMinutes] = useState(
    service ? String(service.durationMinutes) : "60",
  );
  const [capacity, setCapacity] = useState(
    service ? String(service.capacity) : "12",
  );
  const [visibility, setVisibility] = useState<Visibility>(
    service?.visibility ?? "public",
  );
  const [kind, setKind] = useState<PriceKind>("flat");
  const [amountPesos, setAmountPesos] = useState("");
  const [setupFeePesos, setSetupFeePesos] = useState("");
  const [timeRatePesos, setTimeRatePesos] = useState("");
  const [unitName, setUnitName] = useState<TimeUnit>("hour");

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.error("Name is required");
      return;
    }
    const descriptionText = description.trim();
    if (!descriptionText) {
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
    if (service) {
      void run(
        () =>
          updateEventType({
            eventTypeId: service._id,
            name: trimmedName,
            description: descriptionText,
            timeZone: timeZone.trim() || defaultTimeZone,
            durationMinutes: duration,
            capacity: cap,
            visibility,
          }),
        {
          successMessage: "Service updated",
          successDescription: trimmedName,
          invalidate: true,
          onSuccess: onDone,
        },
      );
      return;
    }

    const resolvedSlug = slug.trim() ? slugify(slug) : slugify(trimmedName);
    const itemId = resolvedSlug || `service-${Date.now().toString(36)}`;
    let priceItem: NewPriceItem;
    if (kind === "flat") {
      const amountCents = parsePesosToCents(amountPesos);
      if (amountCents === null) {
        toast.error("Enter a valid flat amount in pesos");
        return;
      }
      priceItem = { itemId, kind: "flat", amountCents };
    } else {
      const setupFeeCents = parsePesosToCents(setupFeePesos);
      const timeRateCents = parsePesosToCents(timeRatePesos);
      if (setupFeeCents === null || timeRateCents === null) {
        toast.error("Enter valid setup fee and time rate in pesos");
        return;
      }
      priceItem = {
        itemId,
        kind: "time",
        setupFeeCents,
        timeRateCents,
        unitName,
      };
    }

    void run(
      async () => {
        const { priceBookId } = await createPriceBookWithItem({
          name: `${trimmedName} price book`,
          currency: "PHP",
          items: [priceItem],
        });
        await createEventType({
          name: trimmedName,
          slug: slug.trim() ? resolvedSlug : undefined,
          description: descriptionText,
          timeZone: timeZone.trim() || defaultTimeZone,
          durationMinutes: duration,
          capacity: cap,
          visibility,
          priceBookId,
        });
      },
      {
        successMessage: "Service created",
        successDescription: trimmedName,
        invalidate: true,
        onSuccess: () => {
          setName("");
          setSlug("");
          setDescription("");
          setAmountPesos("");
          setSetupFeePesos("");
          setTimeRatePesos("");
          onDone();
        },
      },
    );
  }

  return (
    <form onSubmit={handleSubmit} className="grid gap-4">
      <FieldGroup>
        <TextField
          id="service-name"
          label="Name"
          value={name}
          onChange={setName}
          placeholder="Intro to laser cutting"
        />
        {isEdit ? null : (
          <TextField
            id="service-slug"
            label="Slug (optional)"
            value={slug}
            onChange={setSlug}
            placeholder="Auto-generated from name"
          />
        )}
        <TextAreaField
          id="service-description"
          label="Description"
          value={description}
          onChange={setDescription}
          placeholder="What participants get and make…"
        />
        <div className="grid grid-cols-2 gap-3">
          <TextField
            id="service-duration"
            label="Duration (minutes)"
            inputMode="numeric"
            value={durationMinutes}
            onChange={setDurationMinutes}
          />
          <TextField
            id="service-capacity"
            label="Capacity"
            inputMode="numeric"
            value={capacity}
            onChange={setCapacity}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <TextField
            id="service-timezone"
            label="Time zone"
            value={timeZone}
            onChange={setTimeZoneOverride}
          />
          <SelectField
            id="service-visibility"
            label="Visibility"
            value={visibility}
            onValueChange={setVisibility}
            options={VISIBILITY_CHOICES}
            fallback="public"
          />
        </div>
        {isEdit ? (
          <p className="text-sm text-muted-foreground">
            Pricing is read-only here ({priceSummary(book)}). Manage price books
            from the Price books tab.
          </p>
        ) : (
          <>
            <SelectField
              id="service-kind"
              label="Price kind"
              value={kind}
              onValueChange={setKind}
              options={PRICE_KIND_CHOICES}
              fallback="flat"
            />
            {kind === "flat" ? (
              <TextField
                id="service-amount"
                label="Amount (₱)"
                inputMode="decimal"
                value={amountPesos}
                onChange={setAmountPesos}
                placeholder="500.00"
              />
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <TextField
                    id="service-setup"
                    label="Setup fee (₱)"
                    inputMode="decimal"
                    value={setupFeePesos}
                    onChange={setSetupFeePesos}
                    placeholder="100.00"
                  />
                  <TextField
                    id="service-rate"
                    label="Rate (₱)"
                    inputMode="decimal"
                    value={timeRatePesos}
                    onChange={setTimeRatePesos}
                    placeholder="250.00"
                  />
                </div>
                <SelectField
                  id="service-unit"
                  label="Rate per"
                  value={unitName}
                  onValueChange={setUnitName}
                  options={TIME_UNIT_CHOICES}
                  fallback="hour"
                />
              </>
            )}
          </>
        )}
      </FieldGroup>
      <FormActions
        pending={pending}
        submitLabel={isEdit ? "Save changes" : "Create service"}
        pendingLabel={isEdit ? "Saving…" : "Creating…"}
        onCancel={onCancel}
      />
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
  book?: PriceBookRow;
  orgTimeZone?: string;
}) {
  const [editing, setEditing] = useState(false);
  const isCreate = !service;
  const isEditing = isCreate || editing;

  function closeForm() {
    if (isCreate) onOpenChange(false);
    else setEditing(false);
  }

  const title = !service
    ? "New service"
    : isEditing
      ? "Edit service"
      : service.name;
  const description = !service
    ? "Creates a price book with one price item, then the service linked to it. Images are not supported in this version yet."
    : isEditing
      ? "Update the service details. Pricing is managed from the Price books tab."
      : "Service details and pricing.";

  return (
    <DetailSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
      title={title}
      description={description}
    >
      {service && !isEditing ? (
        <ServiceDetails
          service={service}
          book={book}
          onEdit={() => setEditing(true)}
        />
      ) : (
        <ServiceForm
          service={service ?? null}
          book={book}
          orgTimeZone={orgTimeZone}
          onDone={closeForm}
          onCancel={closeForm}
        />
      )}
    </DetailSheet>
  );
}
