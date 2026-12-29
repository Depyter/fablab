import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery, useConvexMutation } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { cleanErrorMessage as errorMessage } from "@/components/admin/shared/errors";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  formatPeso,
  milliToUnits,
  parsePesosToCents,
  parsePositiveInt,
  parseUnitsToMilli,
} from "./format";
import {
  AdjustStockDialog,
  CreateMaterialDialog,
  CreateResourceDialog,
} from "./inventory-dialogs";
import { EmptyState, ErrorState } from "./shared";

type ResourceRow = {
  _id: string;
  name: string;
  category: string;
  type: string;
  description: string;
  status: "available" | "unavailable" | "maintenance";
  quantityTotal: number;
};

type MaterialRow = {
  _id: string;
  name: string;
  category: string;
  unit: string;
  status: string;
  unitPriceCents: number | null;
  currentStockMilli?: number;
  reorderThresholdMilli?: number | null;
  costPerUnitCents?: number | null;
};

function resourceStatusBadge(status: ResourceRow["status"]) {
  if (status === "available") return <Badge variant="outline">Available</Badge>;
  if (status === "maintenance")
    return <Badge variant="outline">Maintenance</Badge>;
  return <Badge variant="secondary">Unavailable</Badge>;
}

function materialStatusBadge(status: string) {
  if (status === "IN_STOCK") return <Badge variant="outline">In stock</Badge>;
  if (status === "LOW_STOCK") return <Badge variant="outline">Low stock</Badge>;
  return <Badge variant="destructive">Out of stock</Badge>;
}

function DeleteResourceButton({
  resource,
  onDeleted,
}: {
  resource: ResourceRow;
  onDeleted?: () => void;
}) {
  const queryClient = useQueryClient();
  const deleteResource = useConvexMutation(
    api.catalog.resources.deleteResource,
  );
  const [pending, setPending] = React.useState(false);

  async function handleDelete() {
    setPending(true);
    try {
      await deleteResource({
        resourceId: resource._id as Id<"catalogResources">,
      });
      toast.success("Resource deleted", { description: resource.name });
      void queryClient.invalidateQueries();
      onDeleted?.();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Delete ${resource.name}`}
        >
          <Trash2 />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this resource?</AlertDialogTitle>
          <AlertDialogDescription>
            {resource.name} will be removed. Resources referenced by services or
            bookings cannot be deleted — the server will explain why.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={() => void handleDelete()}
          >
            {pending ? "Deleting…" : "Delete resource"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function DeleteMaterialButton({
  material,
  onDeleted,
}: {
  material: MaterialRow;
  onDeleted?: () => void;
}) {
  const queryClient = useQueryClient();
  const deleteMaterial = useConvexMutation(
    api.catalog.materials.deleteMaterial,
  );
  const [pending, setPending] = React.useState(false);

  async function handleDelete() {
    setPending(true);
    try {
      await deleteMaterial({
        materialId: material._id as Id<"catalogMaterials">,
      });
      toast.success("Material deleted", { description: material.name });
      void queryClient.invalidateQueries();
      onDeleted?.();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Delete ${material.name}`}
        >
          <Trash2 />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this material?</AlertDialogTitle>
          <AlertDialogDescription>
            {material.name} will be removed. Materials referenced by services or
            bookings cannot be deleted — the server will explain why.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={() => void handleDelete()}
          >
            {pending ? "Deleting…" : "Delete material"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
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
      <dd className="text-sm font-medium wrap-break-word">{children}</dd>
    </div>
  );
}

function centsToPesosInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

function ResourceEditForm({
  resource,
  onDone,
  onCancel,
}: {
  resource: ResourceRow;
  onDone: () => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const updateResource = useConvexMutation(
    api.catalog.resources.updateResource,
  );
  const [submitting, setSubmitting] = React.useState(false);
  const [name, setName] = React.useState(resource.name);
  const [category, setCategory] = React.useState(resource.category);
  const [type, setType] = React.useState(resource.type);
  const [description, setDescription] = React.useState(resource.description);
  const [quantityTotal, setQuantityTotal] = React.useState(
    String(resource.quantityTotal),
  );
  const [status, setStatus] = React.useState<ResourceRow["status"]>(
    resource.status,
  );

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !category.trim() || !type.trim()) {
      toast.error("Name, category, and type are required");
      return;
    }
    const quantity = parsePositiveInt(quantityTotal);
    if (quantity === null) {
      toast.error("Quantity must be a positive whole number");
      return;
    }
    setSubmitting(true);
    try {
      await updateResource({
        resourceId: resource._id as Id<"catalogResources">,
        name: name.trim(),
        category: category.trim(),
        type: type.trim(),
        description: description.trim(),
        quantityTotal: quantity,
        status,
      });
      toast.success("Resource updated", { description: name.trim() });
      void queryClient.invalidateQueries();
      onDone();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
      className="grid gap-4"
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="edit-resource-name">Name</FieldLabel>
          <Input
            id="edit-resource-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <FieldLabel htmlFor="edit-resource-category">Category</FieldLabel>
            <Input
              id="edit-resource-category"
              value={category}
              onChange={(event) => setCategory(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="edit-resource-type">Type</FieldLabel>
            <Input
              id="edit-resource-type"
              value={type}
              onChange={(event) => setType(event.target.value)}
            />
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor="edit-resource-description">
            Description
          </FieldLabel>
          <Textarea
            id="edit-resource-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <FieldLabel htmlFor="edit-resource-quantity">Quantity</FieldLabel>
            <Input
              id="edit-resource-quantity"
              inputMode="numeric"
              value={quantityTotal}
              onChange={(event) => setQuantityTotal(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="edit-resource-status">Status</FieldLabel>
            <Select
              value={status}
              onValueChange={(value) =>
                setStatus(value as ResourceRow["status"])
              }
            >
              <SelectTrigger id="edit-resource-status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="available">Available</SelectItem>
                <SelectItem value="unavailable">Unavailable</SelectItem>
                <SelectItem value="maintenance">Maintenance</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        </div>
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
          {submitting ? "Saving…" : "Save changes"}
        </Button>
      </div>
    </form>
  );
}

function MaterialEditForm({
  material,
  onDone,
  onCancel,
}: {
  material: MaterialRow;
  onDone: () => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const updateMaterial = useConvexMutation(
    api.catalog.materials.updateMaterial,
  );
  const [submitting, setSubmitting] = React.useState(false);
  const [name, setName] = React.useState(material.name);
  const [category, setCategory] = React.useState(material.category);
  const [unit, setUnit] = React.useState(material.unit);
  const [reorderThreshold, setReorderThreshold] = React.useState(
    material.reorderThresholdMilli != null
      ? milliToUnits(material.reorderThresholdMilli)
      : "",
  );
  const [unitPrice, setUnitPrice] = React.useState(
    material.unitPriceCents != null
      ? centsToPesosInput(material.unitPriceCents)
      : "",
  );
  const [cost, setCost] = React.useState(
    material.costPerUnitCents != null
      ? centsToPesosInput(material.costPerUnitCents)
      : "",
  );

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !category.trim() || !unit.trim()) {
      toast.error("Name, category, and unit are required");
      return;
    }
    const reorderMilli =
      reorderThreshold.trim() === ""
        ? undefined
        : parseUnitsToMilli(reorderThreshold);
    if (
      reorderThreshold.trim() !== "" &&
      (reorderMilli === null || reorderMilli === undefined || reorderMilli < 0)
    ) {
      toast.error("Reorder threshold must be a non-negative amount");
      return;
    }
    const unitPriceCents =
      unitPrice.trim() === "" ? undefined : parsePesosToCents(unitPrice);
    if (unitPrice.trim() !== "" && unitPriceCents === null) {
      toast.error("Enter a valid unit price in pesos");
      return;
    }
    const costPerUnitCents =
      cost.trim() === "" ? undefined : parsePesosToCents(cost);
    if (cost.trim() !== "" && costPerUnitCents === null) {
      toast.error("Enter a valid cost in pesos");
      return;
    }

    setSubmitting(true);
    try {
      await updateMaterial({
        materialId: material._id as Id<"catalogMaterials">,
        name: name.trim(),
        category: category.trim(),
        unit: unit.trim(),
        reorderThresholdMilli: reorderMilli ?? undefined,
        unitPriceCents: unitPriceCents ?? undefined,
        costPerUnitCents: costPerUnitCents ?? undefined,
      });
      toast.success("Material updated", { description: name.trim() });
      void queryClient.invalidateQueries();
      onDone();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
      className="grid gap-4"
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="edit-material-name">Name</FieldLabel>
          <Input
            id="edit-material-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <FieldLabel htmlFor="edit-material-category">Category</FieldLabel>
            <Input
              id="edit-material-category"
              value={category}
              onChange={(event) => setCategory(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="edit-material-unit">Unit</FieldLabel>
            <Input
              id="edit-material-unit"
              value={unit}
              onChange={(event) => setUnit(event.target.value)}
            />
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor="edit-material-reorder">
            Reorder threshold
          </FieldLabel>
          <Input
            id="edit-material-reorder"
            inputMode="decimal"
            value={reorderThreshold}
            onChange={(event) => setReorderThreshold(event.target.value)}
            placeholder="Optional"
          />
          <FieldDescription>
            Leave blank to keep the current value. Stock itself is changed with
            Adjust stock.
          </FieldDescription>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <FieldLabel htmlFor="edit-material-price">
              Unit price (₱)
            </FieldLabel>
            <Input
              id="edit-material-price"
              inputMode="decimal"
              value={unitPrice}
              onChange={(event) => setUnitPrice(event.target.value)}
              placeholder="Optional"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="edit-material-cost">
              Cost per unit (₱)
            </FieldLabel>
            <Input
              id="edit-material-cost"
              inputMode="decimal"
              value={cost}
              onChange={(event) => setCost(event.target.value)}
              placeholder="Optional"
            />
          </Field>
        </div>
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
          {submitting ? "Saving…" : "Save changes"}
        </Button>
      </div>
    </form>
  );
}

function ResourceSheet({
  resource,
  onOpenChange,
  onDeleted,
}: {
  resource: ResourceRow | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  const [editing, setEditing] = React.useState(false);
  return (
    <Sheet
      open={resource !== null}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
    >
      <SheetContent side="right" wide className="flex flex-col">
        <SheetHeader>
          <SheetTitle>{resource?.name ?? "Resource"}</SheetTitle>
          <SheetDescription>
            {editing ? "Update the resource details." : "Resource details."}
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-4 sm:px-6 sm:pb-6">
            {resource ? (
              editing ? (
                <ResourceEditForm
                  resource={resource}
                  onDone={() => setEditing(false)}
                  onCancel={() => setEditing(false)}
                />
              ) : (
                <div className="grid gap-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button onClick={() => setEditing(true)}>
                      <Pencil aria-hidden="true" />
                      Edit resource
                    </Button>
                    <DeleteResourceButton
                      resource={resource}
                      onDeleted={onDeleted}
                    />
                  </div>
                  <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                    <DetailItem label="Category">
                      {resource.category}
                    </DetailItem>
                    <DetailItem label="Type">{resource.type}</DetailItem>
                    <DetailItem label="Status">
                      {resourceStatusBadge(resource.status)}
                    </DetailItem>
                    <DetailItem label="Quantity total">
                      {resource.quantityTotal}
                    </DetailItem>
                    <DetailItem
                      label="Description"
                      className="grid gap-0.5 sm:col-span-2"
                    >
                      <span className="font-normal text-muted-foreground">
                        {resource.description || "—"}
                      </span>
                    </DetailItem>
                  </dl>
                </div>
              )
            ) : null}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}

function MaterialSheet({
  material,
  onOpenChange,
  onDeleted,
  onAdjust,
}: {
  material: MaterialRow | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
  onAdjust: (material: MaterialRow) => void;
}) {
  const [editing, setEditing] = React.useState(false);
  return (
    <Sheet
      open={material !== null}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
    >
      <SheetContent side="right" wide className="flex flex-col">
        <SheetHeader>
          <SheetTitle>{material?.name ?? "Material"}</SheetTitle>
          <SheetDescription>
            {editing ? "Update the material details." : "Material details."}
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-4 sm:px-6 sm:pb-6">
            {material ? (
              editing ? (
                <MaterialEditForm
                  material={material}
                  onDone={() => setEditing(false)}
                  onCancel={() => setEditing(false)}
                />
              ) : (
                <div className="grid gap-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button onClick={() => setEditing(true)}>
                      <Pencil aria-hidden="true" />
                      Edit material
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={material.currentStockMilli === undefined}
                      onClick={() => onAdjust(material)}
                    >
                      Adjust stock
                    </Button>
                    <DeleteMaterialButton
                      material={material}
                      onDeleted={onDeleted}
                    />
                  </div>
                  <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                    <DetailItem label="Category">
                      {material.category}
                    </DetailItem>
                    <DetailItem label="Unit">{material.unit}</DetailItem>
                    <DetailItem label="Status">
                      {materialStatusBadge(material.status)}
                    </DetailItem>
                    <DetailItem label="Current stock">
                      {material.currentStockMilli !== undefined
                        ? `${milliToUnits(material.currentStockMilli)} ${material.unit}`
                        : "—"}
                    </DetailItem>
                    {material.reorderThresholdMilli != null ? (
                      <DetailItem label="Reorder threshold">
                        {`${milliToUnits(material.reorderThresholdMilli)} ${material.unit}`}
                      </DetailItem>
                    ) : null}
                    <DetailItem label="Unit price">
                      {`${formatPeso(material.unitPriceCents)}/${material.unit}`}
                    </DetailItem>
                    {material.costPerUnitCents != null ? (
                      <DetailItem label="Cost per unit">
                        {`${formatPeso(material.costPerUnitCents)}/${material.unit}`}
                      </DetailItem>
                    ) : null}
                  </dl>
                </div>
              )
            ) : null}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}

function ListSkeleton() {
  return (
    <div className="grid gap-2 px-4 py-3">
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="h-4 w-2/5" />
    </div>
  );
}

export function InventorySection() {
  const [resourceOpen, setResourceOpen] = React.useState(false);
  const [materialOpen, setMaterialOpen] = React.useState(false);
  const [selectedResourceId, setSelectedResourceId] = React.useState<
    string | null
  >(null);
  const [selectedMaterialId, setSelectedMaterialId] = React.useState<
    string | null
  >(null);
  const [adjusting, setAdjusting] = React.useState<{
    _id: string;
    name: string;
    unit: string;
    currentStockMilli: number;
  } | null>(null);

  const resourcesQuery = useQuery(
    convexQuery(api.catalog.resources.listResources, {}),
  );
  const materialsQuery = useQuery(
    convexQuery(api.catalog.materials.listMaterials, {}),
  );

  const selectedResource =
    (resourcesQuery.data ?? []).find((row) => row._id === selectedResourceId) ??
    null;
  const selectedMaterial =
    (materialsQuery.data ?? []).find((row) => row._id === selectedMaterialId) ??
    null;

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="grid content-start gap-4">
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-sm text-muted-foreground">
            {resourcesQuery.data
              ? `${resourcesQuery.data.length} resource${resourcesQuery.data.length === 1 ? "" : "s"}`
              : "Machines, rooms, and tools."}
          </p>
          <Button onClick={() => setResourceOpen(true)}>
            <Plus aria-hidden="true" /> New resource
          </Button>
        </div>
        {resourcesQuery.isPending ? (
          <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
            <ListSkeleton />
          </div>
        ) : resourcesQuery.error ? (
          <ErrorState
            message={errorMessage(resourcesQuery.error)}
            onRetry={() => void resourcesQuery.refetch()}
          />
        ) : resourcesQuery.data.length === 0 ? (
          <EmptyState
            title="No resources yet"
            description="Add a machine or room that members can book."
          />
        ) : (
          <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
            <div className="border-b border-border px-4 pt-4 pb-3.5 sm:px-5">
              <h2 className="text-base font-semibold tracking-tight">
                Resources
              </h2>
            </div>
            <ul className="divide-y divide-border">
              {resourcesQuery.data.map((resource) => {
                const row = resource as ResourceRow;
                return (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: Row click is a pointer enhancement; the name <button> below is the keyboard path.
                  <li
                    key={row._id}
                    onClick={() => setSelectedResourceId(row._id)}
                    className="flex cursor-pointer items-start gap-2 px-4 py-3 hover:bg-muted/50 sm:px-5"
                  >
                    <div className="grid min-w-0 flex-1 gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          onClick={() => setSelectedResourceId(row._id)}
                          className="cursor-pointer text-left font-medium hover:underline"
                        >
                          {row.name}
                        </button>
                        {resourceStatusBadge(row.status)}
                      </div>
                      <p className="text-xs wrap-break-word text-muted-foreground">
                        {row.category} · {row.type} · qty {row.quantityTotal}
                      </p>
                      <p className="line-clamp-1 text-sm text-muted-foreground">
                        {row.description}
                      </p>
                    </div>
                    {/* biome-ignore lint/a11y/noStaticElementInteractions: Click shield only; the delete button inside is the interactive element. */}
                    {/* biome-ignore lint/a11y/useKeyWithClickEvents: Click shield only; the delete button inside is the interactive element. */}
                    <span
                      onClick={(event) => event.stopPropagation()}
                      className="flex shrink-0"
                    >
                      <DeleteResourceButton resource={row} />
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      <div className="grid content-start gap-4">
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-sm text-muted-foreground">
            {materialsQuery.data
              ? `${materialsQuery.data.length} material${materialsQuery.data.length === 1 ? "" : "s"}`
              : "Consumables with stock levels."}
          </p>
          <Button onClick={() => setMaterialOpen(true)}>
            <Plus aria-hidden="true" /> New material
          </Button>
        </div>
        {materialsQuery.isPending ? (
          <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
            <ListSkeleton />
          </div>
        ) : materialsQuery.error ? (
          <ErrorState
            message={errorMessage(materialsQuery.error)}
            onRetry={() => void materialsQuery.refetch()}
          />
        ) : materialsQuery.data.length === 0 ? (
          <EmptyState
            title="No materials yet"
            description="Track sheet goods, filaments, and other consumables here."
          />
        ) : (
          <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
            <div className="border-b border-border px-4 pt-4 pb-3.5 sm:px-5">
              <h2 className="text-base font-semibold tracking-tight">
                Materials
              </h2>
            </div>
            <ul className="divide-y divide-border">
              {materialsQuery.data.map((material) => {
                const row = material as MaterialRow;
                return (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: Row click is a pointer enhancement; the name <button> below is the keyboard path.
                  <li
                    key={row._id}
                    onClick={() => setSelectedMaterialId(row._id)}
                    className="flex cursor-pointer items-start gap-2 px-4 py-3 hover:bg-muted/50 sm:px-5"
                  >
                    <div className="grid min-w-0 flex-1 gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          onClick={() => setSelectedMaterialId(row._id)}
                          className="cursor-pointer text-left font-medium hover:underline"
                        >
                          {row.name}
                        </button>
                        {materialStatusBadge(row.status)}
                      </div>
                      <p className="text-xs wrap-break-word text-muted-foreground">
                        {row.category} ·{" "}
                        {row.currentStockMilli !== undefined
                          ? `${milliToUnits(row.currentStockMilli)} ${row.unit}`
                          : `per ${row.unit}`}{" "}
                        · {formatPeso(row.unitPriceCents)}/{row.unit}
                        {row.costPerUnitCents != null
                          ? ` · cost ${formatPeso(row.costPerUnitCents)}`
                          : ""}
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={row.currentStockMilli === undefined}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (row.currentStockMilli !== undefined) {
                          setAdjusting({
                            _id: row._id,
                            name: row.name,
                            unit: row.unit,
                            currentStockMilli: row.currentStockMilli,
                          });
                        }
                      }}
                    >
                      Adjust stock
                    </Button>
                    {/* biome-ignore lint/a11y/noStaticElementInteractions: Click shield only; the delete button inside is the interactive element. */}
                    {/* biome-ignore lint/a11y/useKeyWithClickEvents: Click shield only; the delete button inside is the interactive element. */}
                    <span
                      onClick={(event) => event.stopPropagation()}
                      className="flex shrink-0"
                    >
                      <DeleteMaterialButton material={row} />
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      <CreateResourceDialog
        open={resourceOpen}
        onOpenChange={setResourceOpen}
      />
      <CreateMaterialDialog
        open={materialOpen}
        onOpenChange={setMaterialOpen}
      />
      <AdjustStockDialog
        material={adjusting}
        onOpenChange={(open) => {
          if (!open) setAdjusting(null);
        }}
      />
      <ResourceSheet
        key={selectedResource?._id ?? "resource-none"}
        resource={selectedResource}
        onOpenChange={(open) => {
          if (!open) setSelectedResourceId(null);
        }}
        onDeleted={() => setSelectedResourceId(null)}
      />
      <MaterialSheet
        key={selectedMaterial?._id ?? "material-none"}
        material={selectedMaterial}
        onOpenChange={(open) => {
          if (!open) setSelectedMaterialId(null);
        }}
        onDeleted={() => setSelectedMaterialId(null)}
        onAdjust={(material) => {
          if (material.currentStockMilli === undefined) return;
          setSelectedMaterialId(null);
          setAdjusting({
            _id: material._id,
            name: material.name,
            unit: material.unit,
            currentStockMilli: material.currentStockMilli,
          });
        }}
      />
    </div>
  );
}
