import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import type {
  ResourceCategoryType,
  ResourceStatusType,
} from "@convex/constants";
import { ResourceStatus } from "@convex/constants";
import { useAction, useMutation } from "convex/react";
import { useState } from "react";
import { toast } from "sonner";
import { ActionDialog } from "@/components/action-dialog";
import { FileUpload } from "@/components/file-upload/file-upload";
import type { UploadedFile } from "@/components/file-upload/types";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { FieldSet } from "@/components/ui/field";
import { FormSection } from "@/components/ui/form-section";
import { useAppForm } from "@/lib/form-context";

export type InventoryItemType = ResourceCategoryType;

export type InventoryItemFormValues = {
  name: string;
  description: string;
  type: string;
  status: ResourceStatusType;
  thumbnail: Array<string>; // storage IDs
};

const ITEM_CONFIG: Record<
  InventoryItemType,
  {
    title: string;
    typeLabel: string;
  }
> = {
  machine: {
    title: "Machine",
    typeLabel: "Machine Type",
  },
  tool: {
    title: "Tool",
    typeLabel: "Tool Category",
  },
  room: {
    title: "Room",
    typeLabel: "Room Type",
  },
  misc: {
    title: "Item",
    typeLabel: "Category",
  },
};

interface InventoryItemFormProps {
  itemType: InventoryItemType;
  mode?: "add" | "edit";
  initialValues?: Partial<InventoryItemFormValues> & { _id?: string };
  initialImages?: Array<UploadedFile>;
  onSuccess?: () => void;
}

const EMPTY_UPLOADED_FILES: Array<UploadedFile> = [];

type BackendResourceStatus = "available" | "unavailable" | "maintenance";

function toBackendResourceStatus(
  status: ResourceStatusType,
): BackendResourceStatus {
  if (status === ResourceStatus.UNAVAILABLE) return "unavailable";
  if (status === ResourceStatus.UNDER_MAINTENANCE) return "maintenance";
  return "available";
}

function toFormResourceStatus(status: string | undefined): ResourceStatusType {
  if (status === "unavailable" || status === ResourceStatus.UNAVAILABLE) {
    return ResourceStatus.UNAVAILABLE;
  }
  if (status === "maintenance" || status === ResourceStatus.UNDER_MAINTENANCE) {
    return ResourceStatus.UNDER_MAINTENANCE;
  }
  return ResourceStatus.AVAILABLE;
}

export function InventoryItemForm({
  itemType,
  mode = "add",
  initialValues,
  initialImages = EMPTY_UPLOADED_FILES,
  onSuccess,
}: InventoryItemFormProps) {
  const [thumbnailUploading, setThumbnailUploading] = useState(false);
  const config = ITEM_CONFIG[itemType];
  const isEdit = mode === "edit";

  const addResource = useMutation(api.catalog.resources.createResource);
  const updateResource = useMutation(api.catalog.resources.updateResource);
  const deleteResource = useMutation(api.catalog.resources.deleteResource);
  const setResourceImages = useMutation(
    api.catalog.resources.setResourceImages,
  );
  const validateTextContent = useAction(
    api.content.moderation.validateTextContent,
  );

  const handleThumbnailUploading = (isUploading: boolean) =>
    setThumbnailUploading(isUploading);

  const defaultValues: InventoryItemFormValues = {
    name: initialValues?.name ?? "",
    description: initialValues?.description ?? "",
    type: initialValues?.type ?? "",
    status: toFormResourceStatus(initialValues?.status),
    thumbnail: initialValues?.thumbnail ?? [],
  };

  const form = useAppForm({
    defaultValues,
    onSubmit: async ({ value }) => {
      // ── Pre-flight moderation check ──────────────────────────────────
      const moderation = await validateTextContent({
        texts: [value.name, value.description, value.type].filter(
          (t) => t.trim().length > 0,
        ),
      });

      if (moderation.flagged) {
        toast.error(
          "Unable to save. The name, description, or type may violate content policies.",
          { position: "top-center" },
        );
        return;
      }

      const actionPromise = isEdit
        ? updateResource({
            resourceId: initialValues?._id as Id<"catalogResources">,
            name: value.name,
            description: value.description,
            type: value.type,
            status: toBackendResourceStatus(value.status),
          })
        : addResource({
            name: value.name,
            description: value.description,
            category: itemType,
            type: value.type,
            quantityTotal: 1,
            imageFileIds: value.thumbnail as Array<Id<"fileRecords">>,
            status: toBackendResourceStatus(value.status),
          });

      toast.promise(actionPromise, {
        loading: `${isEdit ? "Updating" : "Adding"} ${config.title.toLowerCase()}...`,
        success: () => {
          onSuccess?.();
          return `${config.title} ${isEdit ? "updated" : "added"} successfully!`;
        },
        error: (err) =>
          `Failed to ${isEdit ? "update" : "add"} ${config.title.toLowerCase()}: ${err instanceof Error ? err.message : "Please try again."}`,
        position: "top-center",
      });
    },
  });

  const handleDelete = async () => {
    if (!initialValues?._id) return;

    toast.promise(
      deleteResource({
        resourceId: initialValues._id as Id<"catalogResources">,
      }),
      {
        loading: `Deleting ${config.title.toLowerCase()}...`,
        success: () => {
          onSuccess?.();
          return `${config.title} deleted successfully!`;
        },
        error: "Failed to delete item. Please try again.",
        position: "top-center",
      },
    );
  };

  return (
    <div className="flex flex-col h-full max-h-[80vh] bg-background">
      {/* Accessibility primitives for DialogContent requirements */}
      <DialogTitle className="sr-only">
        {isEdit ? "Edit" : "Add New"} {config.title}
      </DialogTitle>
      <DialogDescription className="sr-only">
        {isEdit ? "Edit details for" : "Create a new entry for"} a{" "}
        {config.title.toLowerCase()} in the inventory.
      </DialogDescription>

      <header className="sticky top-0 bg-white z-50 p-4 border-b">
        <h2 className="text-2xl font-bold text-gray-900">
          {isEdit ? "Edit" : "Add New"} {config.title}
        </h2>
      </header>

      <form
        id="inventory-item-form"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          form.handleSubmit();
        }}
        className="grow no-scrollbar overflow-y-auto p-6 space-y-6"
      >
        <div className="grid grid-cols-1 gap-6">
          <div className="space-y-4">
            <FieldSet>
              <FormSection
                title="General Information"
                description={`Provide details about your ${config.title.toLowerCase()}.`}
                className="mt-4 space-y-4"
              >
                <form.AppField
                  name="name"
                  children={(field) => (
                    <field.TextInput
                      label="Name"
                      placeholder={`e.g. ${config.title} Name`}
                      required
                    />
                  )}
                />

                <form.AppField
                  name="description"
                  children={(field) => (
                    <field.TextareaInput
                      label="Description"
                      placeholder={`Describe the ${config.title.toLowerCase()}...`}
                      className="resize-height w-full"
                      rows={4}
                      required
                    />
                  )}
                />
              </FormSection>
            </FieldSet>
          </div>

          <div>
            <form.Field
              name="thumbnail"
              children={(field) => (
                <FileUpload
                  title="Images"
                  accept="*/*"
                  multiple={true}
                  value={initialImages}
                  onFilesChange={(files) => {
                    const fileIds = files.map((f) => f.fileId ?? f.storageId);
                    field.handleChange(fileIds);
                    if (isEdit && initialValues?._id) {
                      void setResourceImages({
                        resourceId: initialValues._id as Id<"catalogResources">,
                        imageFileIds: fileIds as Array<Id<"fileRecords">>,
                      }).catch((error) => {
                        toast.error(
                          error instanceof Error
                            ? error.message
                            : "Failed to update images",
                        );
                      });
                    }
                  }}
                  onUploadingChange={handleThumbnailUploading}
                  onUploadError={(error) => {
                    toast.error(error.message || "Failed to upload file");
                  }}
                />
              )}
            />
          </div>

          <div className="space-y-4">
            <FormSection
              title="Details"
              className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4"
            >
              <form.AppField
                name="type"
                children={(field) => (
                  <field.TextInput
                    label={config.typeLabel}
                    placeholder={`Enter ${config.typeLabel.toLowerCase()}`}
                  />
                )}
              />
              <form.AppField
                name="status"
                children={(field) => (
                  <field.SelectInput
                    label="Status"
                    placeholder="Select status"
                    options={[
                      {
                        label: ResourceStatus.AVAILABLE,
                        value: ResourceStatus.AVAILABLE,
                      },
                      {
                        label: ResourceStatus.UNAVAILABLE,
                        value: ResourceStatus.UNAVAILABLE,
                      },
                      {
                        label: ResourceStatus.UNDER_MAINTENANCE,
                        value: ResourceStatus.UNDER_MAINTENANCE,
                      },
                    ]}
                  />
                )}
              />
            </FormSection>
          </div>
        </div>
      </form>
      <footer className="sticky bottom-0 bg-white z-10 p-4 border-t">
        <div className="flex justify-between items-center gap-3">
          {isEdit ? (
            <ActionDialog
              onConfirm={handleDelete}
              title={`Delete ${config.title}?`}
              description={`Are you sure you want to delete this ${config.title.toLowerCase()}? This action cannot be undone.`}
              baseActionText="Delete"
              confirmButtonText="Confirm Delete"
              className="bg-red-500 text-white hover:bg-red-600 hover:text-white px-10 font-medium rounded-lg"
            />
          ) : (
            <div />
          )}

          <div className="flex gap-3">
            <ActionDialog
              onConfirm={() => {
                form.reset();
                onSuccess?.(); // Close dialog on discard
              }}
              title={`Discard ${isEdit ? "Edit" : "Addition"}?`}
              description={`Are you sure you want to discard your changes?`}
              baseActionText="Cancel"
              confirmButtonText="Confirm"
            />

            <form.Subscribe
              selector={(state) => [state.canSubmit, state.isSubmitting]}
              children={([canSubmit, isSubmitting]) => (
                <Button
                  type="submit"
                  form="inventory-item-form"
                  disabled={!canSubmit || isSubmitting || thumbnailUploading}
                  className="bg-[#1A8A7E] hover:bg-[#156E65] px-10 font-medium rounded-lg"
                >
                  {isSubmitting
                    ? isEdit
                      ? "Saving..."
                      : "Adding..."
                    : thumbnailUploading
                      ? "Uploading..."
                      : isEdit
                        ? "Update"
                        : `Add ${config.title}`}
                </Button>
              )}
            />
          </div>
        </div>
      </footer>
    </div>
  );
}
