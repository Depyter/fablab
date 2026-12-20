import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { ServiceStatus } from "@convex/constants";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useAction, useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { useState } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import type { UploadedFile } from "@/components/file-upload/types";
import { ServiceForm } from "@/components/services/forms/service-form";
import { useProfile } from "@/components/sidebar/profile-context";
import type { AddServiceFormValues } from "@/types/add-service";

export const Route = createFileRoute(
  "/_private/dashboard/_data-view/_staff/workshops/$slug/edit",
)({
  component: RouteComponent,
  loader: async (opts) => {
    const slug = opts.params.slug;

    await opts.context.queryClient.fetchQuery(
      convexQuery(api.events.eventTypes.getEventTypeBySlug, {
        slug,
      }),
    );
  },
});

export function RouteComponent() {
  const { slug } = Route.useParams();
  const { data: service } = useQuery(
    convexQuery(api.events.eventTypes.getEventTypeBySlug, { slug }),
  );
  const navigate = useNavigate();
  const { profile } = useProfile();
  const updateEventType = useMutation(api.events.eventTypes.updateEventType);
  const archiveEventType = useMutation(api.events.eventTypes.archiveEventType);
  const createPriceBook = useMutation(api.catalog.priceBooks.createPriceBook);
  const addPriceItem = useMutation(api.catalog.priceBooks.addPriceItem);
  const updatePriceItem = useMutation(api.catalog.priceBooks.updatePriceItem);
  const deletePriceItem = useMutation(api.catalog.priceBooks.deletePriceItem);
  const setEventTypeResources = useMutation(
    api.events.eventTypes.setEventTypeResources,
  );
  const setEventTypeMaterials = useMutation(
    api.events.eventTypes.setEventTypeMaterials,
  );
  const validateTextContent = useAction(
    api.content.moderation.validateTextContent,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);

  if (service === undefined) {
    return (
      <>
        <div className="pointer-events-none absolute inset-0 z-0 bg-[linear-gradient(to_right,var(--border)_3px,transparent_3px),linear-gradient(to_bottom,var(--border)_3px,transparent_3px)] bg-size-[120px_120px] opacity-25" />
        <div className="relative z-10 mx-auto flex min-h-screen max-w-7xl items-center justify-center px-6 py-24">
          <p className="text-sm font-black uppercase tracking-[0.35em] text-foreground/50">
            Loading service...
          </p>
        </div>
      </>
    );
  }

  if (service === null) {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <p className="text-muted-foreground">This workshop no longer exists.</p>
      </div>
    );
  }

  const priceBook = service.priceBook;
  const priceBookItems = priceBook?.items ?? [];
  const baseItem =
    priceBookItems.find((item) => item.variantName === undefined) ??
    priceBookItems[0] ??
    null;
  const kind: "WORKSHOP" | "FABRICATION" =
    baseItem?.kind === "time" ? "FABRICATION" : "WORKSHOP";
  const baseItemId = baseItem?.itemId;

  const initialImages: UploadedFile[] = service.images.map((file, index) => ({
    fileId: file.fileId,
    storageId: file.storageId,
    fileName: file.originalName || `Thumbnail ${index + 1}`,
    fileType: file.mimeType || "image/jpeg",
    fileSize: 0,
    uploadedAt: new Date(),
    url: file.url,
  }));

  const initialSamples: UploadedFile[] = service.samples.map((file, index) => ({
    fileId: file.fileId,
    storageId: file.storageId,
    fileName: file.originalName || `Sample ${index + 1}`,
    fileType: file.mimeType || "image/jpeg",
    fileSize: 0,
    uploadedAt: new Date(),
    url: file.url,
  }));

  const variantItems = baseItemId
    ? priceBookItems.filter(
        (item) => item.itemId === baseItemId && item.variantName !== undefined,
      )
    : [];

  const pricing: AddServiceFormValues["pricing"] =
    kind === "FABRICATION"
      ? {
          type: "FABRICATION",
          setupFee: (baseItem?.setupFeeCents ?? 0) / 100,
          unitName:
            baseItem?.unitName === "minute" ||
            baseItem?.unitName === "hour" ||
            baseItem?.unitName === "day"
              ? baseItem.unitName
              : "hour",
          timeRate: (baseItem?.timeRateCents ?? 0) / 100,
          variants: variantItems.map((item) => ({
            name: item.variantName ?? "",
            setupFee: (item.setupFeeCents ?? 0) / 100,
            timeRate: (item.timeRateCents ?? 0) / 100,
          })),
        }
      : {
          type: "FIXED",
          amount: (baseItem?.amountCents ?? 0) / 100,
          variants: variantItems.map((item) => ({
            name: item.variantName ?? "",
            amount: (item.amountCents ?? 0) / 100,
          })),
        };

  const initialValues: AddServiceFormValues = {
    name: service.name,
    description: service.description,
    serviceCategory: kind,
    pricing,
    status:
      service.availability === "unavailable"
        ? ServiceStatus.UNAVAILABLE
        : ServiceStatus.AVAILABLE,
    images: service.images.map((file) => file.fileId),
    samples: service.samples.map((file) => file.fileId),
    requirements:
      service.requirements && service.requirements.length > 0
        ? service.requirements
        : [""],
    fileTypes: service.fileTypes ?? [],
    resources: service.resourceIds ?? [],
    materials: service.materialIds ?? [],
    availableDays: service.availableDays ?? [],
  };

  const handleDeleteService = async () => {
    if (!service) return;
    try {
      const deletePromise = archiveEventType({
        eventTypeId: service._id,
      });
      toast.promise(deletePromise, {
        loading: "Deleting workshop...",
        success: `Workshop "${service.name}" deleted successfully!`,
        error: "Failed to delete workshop.",
      });
      await deletePromise;
      navigate({ to: `/dashboard/workshops` });
    } catch {
      // handled by toast
    }
  };

  const handleSubmit = async (value: AddServiceFormValues) => {
    setSubmitError(null);
    try {
      // ── Pre-flight moderation check ──────────────────────────────────
      const moderation = await validateTextContent({
        texts: [
          value.name,
          value.description,
          ...value.requirements.filter((r) => r.trim() !== ""),
        ].filter((t) => t.trim().length > 0),
      });

      if (moderation.flagged) {
        const msg =
          "Unable to save. The name, description, or requirements may violate content policies.";
        setSubmitError(msg);
        toast.error(msg);
        return false;
      }

      const pricingValue = value.pricing;
      let priceBookId = priceBook?._id;
      if (!priceBookId) {
        const currency = (
          profile?.organization?.currency ?? "PHP"
        ).toUpperCase();
        const created = await createPriceBook({
          name: `${value.name.trim()} Price Book`,
          currency,
        });
        priceBookId = created.priceBookId;
      }

      for (const item of variantItems) {
        await deletePriceItem({ priceItemId: item._id });
      }

      const basePricing =
        pricingValue.type === "FIXED"
          ? {
              kind: "flat" as const,
              amountCents: Math.round(pricingValue.amount * 100),
            }
          : {
              kind: "time" as const,
              setupFeeCents: Math.round(pricingValue.setupFee * 100),
              timeRateCents: Math.round(pricingValue.timeRate * 100),
              unitName: pricingValue.unitName,
            };

      const itemId = baseItemId ?? "primary";
      if (baseItem) {
        await updatePriceItem({
          priceItemId: baseItem._id,
          ...basePricing,
        });
      } else {
        await addPriceItem({
          priceBookId,
          itemId,
          ...basePricing,
        });
      }

      for (const variant of pricingValue.variants) {
        const variantName = variant.name.trim();
        if (!variantName) {
          throw new Error("Pricing variant names must not be empty.");
        }
        if (pricingValue.type === "FIXED") {
          const amount = (variant as { amount: number }).amount;
          await addPriceItem({
            priceBookId,
            itemId,
            variantName,
            kind: "flat",
            amountCents: Math.round(amount * 100),
          });
        } else {
          const timeVariant = variant as {
            setupFee: number;
            timeRate: number;
          };
          await addPriceItem({
            priceBookId,
            itemId,
            variantName,
            kind: "time",
            setupFeeCents: Math.round(timeVariant.setupFee * 100),
            timeRateCents: Math.round(timeVariant.timeRate * 100),
            unitName: pricingValue.unitName,
          });
        }
      }

      const requirements = value.requirements.filter((r) => r.trim() !== "");
      const sameIdList = (left: Array<string>, right: Array<string>) => {
        if (left.length !== right.length) return false;
        const sortedLeft = [...left].sort();
        const sortedRight = [...right].sort();
        return sortedLeft.every((item, index) => item === sortedRight[index]);
      };
      const existingImageIds = service.images.map((file) => file.fileId);
      const existingSampleIds = service.samples.map((file) => file.fileId);
      const imagesChanged = !sameIdList(value.images, existingImageIds);
      const samplesChanged = !sameIdList(value.samples, existingSampleIds);
      await updateEventType({
        eventTypeId: service._id,
        name: value.name,
        description: value.description,
        availability:
          value.status === ServiceStatus.AVAILABLE
            ? "available"
            : "unavailable",
        requirements,
        fileTypes: value.fileTypes,
        availableDays: value.availableDays,
        ...(imagesChanged
          ? { imageFileIds: value.images as Array<Id<"fileRecords">> }
          : {}),
        ...(samplesChanged
          ? { sampleFileIds: value.samples as Array<Id<"fileRecords">> }
          : {}),
        priceBookId,
      });

      await setEventTypeResources({
        eventTypeId: service._id,
        resourceIds: value.resources as Array<Id<"catalogResources">>,
      });
      await setEventTypeMaterials({
        eventTypeId: service._id,
        materialIds: value.materials as Array<Id<"catalogMaterials">>,
      });

      toast.success("Workshop updated successfully!");
      navigate({ to: `/dashboard/workshops` });
      return true;
    } catch (error) {
      const message =
        error instanceof ConvexError
          ? String(error.data)
          : error instanceof Error
            ? error.message
            : "Failed to update workshop.";
      setSubmitError(message);
      toast.error(message);
      return false;
    }
  };

  return (
    <ServiceForm
      title={`Edit ${service.name}`}
      initialValues={initialValues}
      initialImages={initialImages}
      initialSamples={initialSamples}
      onSubmit={handleSubmit}
      onDiscard={() => navigate({ to: `/dashboard/workshops` })}
      submitError={submitError}
      mode={kind}
      backHref="/dashboard/workshops"
      footer={
        <div className="rounded-lg border border-destructive bg-destructive/5 p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h3 className="font-semibold text-destructive">Danger Zone</h3>
            <p className="text-sm text-muted-foreground">
              Once you delete a workshop, there is no going back. Please be
              certain.
            </p>
          </div>
          <ActionDialog
            onConfirm={handleDeleteService}
            title="Delete Workshop?"
            description="This action cannot be undone. This will permanently delete the workshop and all its assets."
            baseActionText="Delete Workshop"
            confirmButtonText="Delete"
            className="bg-destructive text-white hover:bg-destructive/90"
          />
        </div>
      }
    />
  );
}
