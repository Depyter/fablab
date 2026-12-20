import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import {
  FILE_CATEGORIES,
  FulfillmentMode,
  ProjectMaterial,
} from "@convex/constants";
import { usePostHog } from "@posthog/react";
import { useStore } from "@tanstack/react-form";
import {
  useLocation,
  useNavigate,
  useRouteContext,
} from "@tanstack/react-router";
import { useAction, useConvex, useMutation, useQuery } from "convex/react";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAppForm } from "@/lib/form-context";
import {
  getCurrentTimestamp,
  getLabDayStartTimestamp,
  getLabTimeBlock,
  getLabTimeRangeTimestamps,
} from "@/lib/lab-time";
import type { ServicePricing } from "@/lib/project-pricing";
import { getRateLimitErrorMessage } from "@/lib/rate-limit";
import { EstimateProjectDetails } from "./estimate-dialog";
import { Step1ServiceType } from "./step-1-service-type";
import type { BookingDetailsFormValues } from "./step-2-project-details";
import { Step2ProjectDetails } from "./step-2-project-details";
import type { WorkshopSchedule } from "./workshop-time-slot-picker";

type BookingServiceMaterial = {
  _id: string;
  name: string;
  pricePerUnit?: number;
  costPerUnit?: number;
  unit?: string;
};

type BookingPricingVariant = { name: string };

function isUnauthenticatedBookingError(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";

  return /unauthenticated|not\s+authenticated/i.test(message);
}

interface BookingDialog {
  serviceId: Id<"eventTypes">;
  serviceName: string;
  requirements: Array<string>;
  fileTypes?: Array<string>;
  availableDays?: Array<number>;
  serviceMaterials?: Array<BookingServiceMaterial>;
  hasUpPricing?: boolean;
  pricingVariants?: Array<BookingPricingVariant>;
  servicePricing?: ServicePricing;
  serviceCategory?: string;
  schedules?: Array<WorkshopSchedule>;
}

type Step = 1 | 2 | 3;

const EMPTY_FILE_TYPES: Array<string> = [];
const EMPTY_AVAILABLE_DAYS: Array<number> = [];
const EMPTY_SERVICE_MATERIALS: Array<BookingServiceMaterial> = [];
const EMPTY_PRICING_VARIANTS: Array<BookingPricingVariant> = [];

export function BookingDialog({
  serviceId,
  serviceName,
  requirements,
  fileTypes = EMPTY_FILE_TYPES,
  availableDays = EMPTY_AVAILABLE_DAYS,
  serviceMaterials = EMPTY_SERVICE_MATERIALS,
  hasUpPricing = false,
  pricingVariants = EMPTY_PRICING_VARIANTS,
  servicePricing,
  serviceCategory,
  schedules,
}: BookingDialog) {
  const posthog = usePostHog();
  const expandedFileTypes = fileTypes.flatMap(
    (cat) => FILE_CATEGORIES[cat] || [cat],
  );

  const navigate = useNavigate();
  const convex = useConvex();
  const rootContext = useRouteContext({ from: "__root__" });
  const [step, setStep] = useState<Step>(
    serviceCategory === "WORKSHOP" ? 2 : 1,
  );

  const trackStepViewed = (newStep: Step) => {
    posthog.capture("booking_step_viewed", {
      service_id: serviceId,
      service_name: serviceName,
      service_category: serviceCategory,
      step: newStep,
    });
  };

  const changeStep = (newStep: Step) => {
    setStep(newStep);
    trackStepViewed(newStep);
  };

  const [isOpen, setIsOpen] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [showConfirmClose, setShowConfirmClose] = useState(false);
  const createBookingFromService = useMutation(
    api.bookings.bookings.createBookingFromService,
  );
  const validateTextContent = useAction(
    api.content.moderation.validateTextContent,
  );
  const location = useLocation();
  const currentPath = location.href;
  const handleUploadingChange = useCallback((uploading: boolean) => {
    setIsUploading(uploading);
  }, []);

  const hasFormInputs = useCallback(
    (values: BookingDetailsFormValues): boolean => {
      return !!(
        values.name ||
        values.description ||
        values.notes ||
        values.dateTime?.date ||
        values.dateTime?.startTime ||
        values.dateTime?.endTime ||
        values.files.length > 0 ||
        (values.pricing && values.pricing !== "")
      );
    },
    [],
  );

  const handleFormSubmit = useCallback(
    async ({ value }: { value: BookingDetailsFormValues }) => {
      if (!value.dateTime.date) {
        toast.error("Please select a date.");
        return;
      }

      setIsSubmitting(true);
      try {
        const labRange = getLabTimeRangeTimestamps({
          date: value.dateTime.date,
          startTime: value.dateTime.startTime,
          endTime: value.dateTime.endTime,
        });
        const bookingDateTs = value.dateTime.originalDate ?? labRange.date;
        const startTimeTs =
          value.dateTime.originalStartTime ?? labRange.startTime;
        const endTimeTs = value.dateTime.originalEndTime ?? labRange.endTime;

        if (startTimeTs < getCurrentTimestamp()) {
          toast.error("Cannot book a date or time in the past.");
          setIsSubmitting(false);
          return;
        }

        if (endTimeTs <= startTimeTs) {
          toast.error("End time must be after start time.");
          setIsSubmitting(false);
          return;
        }

        // ── Pre-flight moderation check ──────────────────────────────────
        // Validate user-generated text BEFORE creating the project so we
        // never have to roll back side effects (thread, room, usage, slots).
        const name = value.name || `${serviceName} Booking`;
        const description = value.description || `Booking for ${serviceName}`;
        const notes = value.notes || "";

        const moderation = await validateTextContent({
          texts: [name, description, notes].filter((t) => t.trim().length > 0),
        });

        if (moderation.flagged) {
          toast.error(
            "Your booking couldn't be submitted. Please review your project name, description, and notes, then try again.",
          );
          setIsSubmitting(false);
          return;
        }

        // ── Wait for file moderation ───────────────────────────────────
        // Async moderation runs after upload — files may not be checked yet.
        // Block submission until all attached files are cleared.
        if (value.files.some((f) => f.moderationStatus == null)) {
          toast.error(
            "Your files are still being checked. Please wait a moment and try again.",
          );
          setIsSubmitting(false);
          return;
        }

        const fileIds = value.files.map((file) => {
          if (!file.fileId) {
            throw new Error(
              "A file upload has not finished tracking. Please re-upload and try again.",
            );
          }
          return file.fileId as Id<"fileRecords">;
        });

        const bookingResult = await createBookingFromService({
          eventTypeId: serviceId,
          name,
          description,
          notes,
          fulfillmentMode: value.serviceType,
          material: value.material,
          materialIds: value.requestedMaterialIds as Array<
            Id<"catalogMaterials">
          >,
          pricing: value.pricing?.trim() ? value.pricing : "Default",
          ...(fileIds.length > 0 ? { fileIds } : {}),
          booking: {
            date: bookingDateTs,
            startTime:
              serviceCategory === "WORKSHOP"
                ? (value.dateTime.originalStartTime ?? startTimeTs)
                : startTimeTs,
            endTime:
              serviceCategory === "WORKSHOP"
                ? (value.dateTime.originalEndTime ?? endTimeTs)
                : endTimeTs,
          },
        });

        posthog.capture("booking_submitted", {
          service_id: serviceId,
          service_name: serviceName,
          service_category: serviceCategory,
          file_count: value.files.length,
        });

        setIsSuccess(true);
        toast.success(
          `Booking request created successfully! Total: ₱${(bookingResult.totalCents / 100).toFixed(2)}`,
        );
        if (bookingResult.registrationStatus === "waitlisted") {
          toast.info("You are currently on the waitlist for this session.");
        }

        let conversation: {
          conversationId: Id<"commsConversations">;
          threadId: Id<"commsThreads"> | null;
        } | null = null;
        try {
          conversation = await convex.query(
            api.bookings.queries.getBookingConversation,
            { bookingId: bookingResult.bookingId },
          );
        } catch {
          conversation = null;
        }
        if (conversation?.conversationId && conversation.threadId) {
          navigate({
            to: `/dashboard/chat/${conversation.conversationId}/${conversation.threadId}`,
          });
        } else if (serviceCategory === "WORKSHOP") {
          navigate({ to: "/dashboard/workshops" });
        } else {
          navigate({ to: "/dashboard/projects" });
        }
      } catch (error) {
        setIsSubmitting(false);
        if (isUnauthenticatedBookingError(error)) {
          toast.error("You must be logged in to create a booking.");
          setIsOpen(false);
          navigate({ to: currentPath });
          return;
        }
        const rateLimitMsg = getRateLimitErrorMessage(error);
        if (rateLimitMsg) {
          toast.error(rateLimitMsg);
          return;
        }
        toast.error(
          error instanceof Error ? error.message : "Failed to create booking.",
        );
      }
    },
    [
      serviceCategory,
      serviceId,
      serviceName,
      createBookingFromService,
      convex,
      validateTextContent,
      currentPath,
      navigate,
      posthog,
    ],
  );

  const initialPricingDefault =
    pricingVariants.length > 0
      ? (pricingVariants.find((v) => !v.name.toUpperCase().includes("UP"))
          ?.name ?? pricingVariants[0].name)
      : "";

  const form = useAppForm({
    defaultValues: {
      serviceType:
        serviceCategory === "WORKSHOP"
          ? FulfillmentMode.FULL_SERVICE
          : FulfillmentMode.SELF_SERVICE,
      name: "",
      description: "",
      notes: "",
      material: ProjectMaterial.PROVIDE_OWN,
      pricing: initialPricingDefault,
      requestedMaterialIds: [],
      dateTime: {
        date: undefined,
        startTime: "",
        endTime: "",
        originalDate: undefined,
        originalStartTime: undefined,
        originalEndTime: undefined,
      },
      files: [],
    } as BookingDetailsFormValues,
    onSubmit: handleFormSubmit,
  });

  const selectedDateRaw = useStore(
    form.store,
    (state) => state.values.dateTime.date,
  );
  let queryDateTs: number | undefined;
  if (selectedDateRaw) {
    queryDateTs = getLabDayStartTimestamp(selectedDateRaw);
  }

  const bookedTimeSlotsRaw = useQuery(
    api.bookings.availability.getBookedTimeSlots,
    queryDateTs ? { eventTypeId: serviceId, date: queryDateTs } : "skip",
  );

  const bookedTimeBlocks = (bookedTimeSlotsRaw || []).map(
    (slot: { startTime: number; endTime: number }) => ({
      ...getLabTimeBlock(slot),
    }),
  );

  const is3DPrinting = serviceName.toLowerCase().includes("3d printing");

  const handleNextStep = (e?: React.FormEvent) => {
    e?.preventDefault();
    const nextStep = (step < 3 ? step + 1 : step) as Step;
    changeStep(nextStep);
  };

  const handlePrevStep = () => {
    const minStep = serviceCategory === "WORKSHOP" ? 2 : 1;
    if (step > minStep) {
      const prevStep = (step - 1) as Step;
      posthog.capture("booking_step_back_clicked", {
        service_id: serviceId,
        service_name: serviceName,
        service_category: serviceCategory,
        from_step: step,
        to_step: prevStep,
      });
      changeStep(prevStep);
    }
  };

  const handleOpenChange = (open: boolean) => {
    // Only allow closing through explicit close button, not backdrop
    if (open === false && isOpen === true) {
      // Backdrop click attempted - ignore it
      return;
    }
    setIsOpen(open);
    if (open) {
      // Reset form when opening
      form.reset();
      posthog.capture("booking_dialog_opened", {
        service_id: serviceId,
        service_name: serviceName,
        service_category: serviceCategory,
      });
      trackStepViewed(serviceCategory === "WORKSHOP" ? 2 : 1);
    } else {
      // Reset state on close
      form.reset();
      posthog.capture("booking_dialog_closed", {
        service_id: serviceId,
        service_name: serviceName,
        service_category: serviceCategory,
        last_step: step,
      });
      setTimeout(() => {
        setStep(serviceCategory === "WORKSHOP" ? 2 : 1);
        setIsSubmitting(false);
        setIsSuccess(false);
        setShowConfirmClose(false);
      }, 300);
    }
  };

  const handleManualClose = () => {
    // Check if form has any inputs
    if (hasFormInputs(form.state.values)) {
      posthog.capture("booking_dialog_discard_attempted", {
        service_id: serviceId,
        service_name: serviceName,
        service_category: serviceCategory,
        last_step: step,
      });
      setShowConfirmClose(true);
    } else {
      posthog.capture("booking_dialog_closed", {
        service_id: serviceId,
        service_name: serviceName,
        service_category: serviceCategory,
        last_step: step,
      });
      setIsOpen(false);
    }
  };

  const handleConfirmClose = () => {
    posthog.capture("booking_dialog_discard_confirmed", {
      service_id: serviceId,
      service_name: serviceName,
      service_category: serviceCategory,
      last_step: step,
    });
    form.reset();
    setShowConfirmClose(false);
    setIsOpen(false);
  };

  const handleCreateBookingClick = async () => {
    if (!rootContext.isAuthenticated) {
      toast.error("You must be logged in to create a booking.");
      navigate({ to: "/login", search: { redirect: currentPath } });
      return;
    }

    posthog.capture("booking_create_clicked", {
      service_id: serviceId,
      service_name: serviceName,
      service_category: serviceCategory,
    });
    handleOpenChange(true);
  };

  return (
    <>
      <Dialog open={isOpen} onOpenChange={handleOpenChange}>
        <Button
          type="button"
          variant="outline"
          onClick={handleCreateBookingClick}
          className="w-full rounded-none border-2 border-black bg-fab-magenta px-8 py-6 text-sm font-black uppercase tracking-[0.35em] text-white shadow-[3px_3px_0_0_#000] transition-all hover:translate-x-1.5 hover:translate-y-1.5 hover:shadow-none hover:bg-fab-amber hover:text-black sm:px-10"
        >
          Create Booking
        </Button>

        <DialogContent
          className="top-0 left-0 flex h-dvh max-h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col overflow-hidden rounded-none border-2 border-black bg-background p-4 shadow-[2px_2px_0_0_#000] sm:top-1/2 sm:left-1/2 sm:h-auto sm:max-h-[90vh] sm:w-full sm:min-w-[min(22rem,calc(100%-2rem))] sm:max-w-[min(80vw,80rem)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-none md:max-w-[80%] lg:max-w-[60vw]"
          onCloseButtonClick={handleManualClose}
        >
          {step === 1 && serviceCategory !== "WORKSHOP" && (
            <Step1ServiceType
              form={form}
              serviceName={serviceName}
              serviceCategory={serviceCategory}
              onNext={() => {
                if (
                  serviceCategory === "FABRICATION" &&
                  availableDays.length === 0
                ) {
                  toast.error(
                    "This service is currently unavailable for booking.",
                  );
                  return;
                }
                if (
                  serviceCategory === "WORKSHOP" &&
                  (!schedules || schedules.length === 0)
                ) {
                  toast.error("This workshop has no available schedules.");
                  return;
                }
                handleNextStep();
              }}
            />
          )}

          {step === 2 && (
            <Step2ProjectDetails
              form={form}
              serviceName={serviceName}
              expandedFileTypes={expandedFileTypes}
              is3DPrinting={is3DPrinting}
              isUploading={isUploading}
              onUploadingChange={handleUploadingChange}
              onPrev={handlePrevStep}
              onNext={handleNextStep}
              requirements={requirements}
              availableDays={availableDays}
              serviceMaterials={serviceMaterials}
              hasUpPricing={hasUpPricing}
              pricingVariants={pricingVariants}
              servicePricing={servicePricing}
              serviceCategory={serviceCategory}
              schedules={schedules}
              bookedTimeBlocks={bookedTimeBlocks}
            />
          )}

          {step === 3 && (
            <form
              className="w-full flex flex-col h-full max-h-full overflow-hidden"
              onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (isSubmitting || isSuccess) return;
                form.handleSubmit();
              }}
            >
              <form.Subscribe
                selector={(state) => [state.canSubmit, state.isSubmitting]}
                children={([canSubmit, formIsSubmitting]) => (
                  <EstimateProjectDetails
                    serviceName={serviceName}
                    serviceId={serviceId}
                    serviceCategory={serviceCategory}
                    data={{
                      ...form.state.values,
                      files: form.state.values.files,
                    }}
                    servicePricing={servicePricing}
                    serviceMaterials={serviceMaterials}
                    isSubmitting={isSubmitting || formIsSubmitting || isSuccess}
                    canSubmit={canSubmit && !isSuccess}
                    onBack={handlePrevStep}
                  />
                )}
              />
            </form>
          )}
        </DialogContent>
      </Dialog>

      <ActionDialog
        open={showConfirmClose}
        onOpenChange={setShowConfirmClose}
        title="Discard Changes?"
        description="Are you sure you want to close this booking form? All edits will be discarded and cannot be recovered."
        cancelButtonText="Keep Editing"
        confirmButtonText="Discard"
        onConfirm={handleConfirmClose}
      />
    </>
  );
}
