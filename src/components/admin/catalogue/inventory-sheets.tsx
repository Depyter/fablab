import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil, Trash2 } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { parseSelectValue } from "@/components/admin/shared/select-utils";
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
import { Textarea } from "@/components/ui/textarea";
import {
  formatPeso,
  milliToUnits,
  parsePesosToCents,
  parsePositiveInt,
  parseUnitsToMilli,
} from "./format";
import {
  type MaterialRow,
  materialCostPerUnitCents,
  materialReorderThresholdMilli,
  materialStockMilli,
  RESOURCE_STATUS_LABELS,
  RESOURCE_STATUS_OPTIONS,
  type ResourceRow,
  type ResourceStatus,
} from "./inventory-types";

export function ResourceStatusBadge({ status }: { status: ResourceStatus }) {
  if (status === "available") return <Badge variant="outline">Available</Badge>;
  if (status === "maintenance") {
    return <Badge variant="outline">Maintenance</Badge>;
  }
  return <Badge variant="secondary">Unavailable</Badge>;
}

export function MaterialStatusBadge({
  status,
}: {
  status: MaterialRow["status"];
}) {
  if (status === "IN_STOCK") return <Badge variant="outline">In stock</Badge>;
  if (status === "LOW_STOCK") return <Badge variant="outline">Low stock</Badge>;
  return <Badge variant="destructive">Out of stock</Badge>;
}

type DeleteInventoryTarget =
  | { kind: "resource"; id: ResourceRow["_id"]; name: string }
  | { kind: "material"; id: MaterialRow["_id"]; name: string };

export function DeleteInventoryButton({
  target,
  onDeleted,
}: {
  target: DeleteInventoryTarget;
  onDeleted?: () => void;
}) {
  const queryClient = useQueryClient();
  const deleteResource = useConvexMutation(
    api.catalog.resources.deleteResource,
  );
  const deleteMaterial = useConvexMutation(
    api.catalog.materials.deleteMaterial,
  );
  const [pending, setPending] = useState(false);
  const label = target.kind === "resource" ? "resource" : "material";
  const labelTitle = target.kind === "resource" ? "Resource" : "Material";

  async function handleDelete() {
    setPending(true);
    try {
      if (target.kind === "resource") {
        await deleteResource({ resourceId: target.id });
      } else {
        await deleteMaterial({ materialId: target.id });
      }
      toast.success(`${labelTitle} deleted`, { description: target.name });
      void queryClient.invalidateQueries();
      onDeleted?.();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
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
          aria-label={`Delete ${target.name}`}
        >
          <Trash2 />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this {label}?</AlertDialogTitle>
          <AlertDialogDescription>
            {target.name} will be removed. {labelTitle}s referenced by services
            or bookings cannot be deleted — the server will explain why.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={() => {
              void handleDelete();
            }}
          >
            {pending ? "Deleting…" : `Delete ${label}`}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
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
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState(resource.name);
  const [category, setCategory] = useState(resource.category);
  const [type, setType] = useState(resource.type);
  const [description, setDescription] = useState(resource.description);
  const [quantityTotal, setQuantityTotal] = useState(
    String(resource.quantityTotal),
  );
  const [status, setStatus] = useState<ResourceStatus>(resource.status);

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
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
        resourceId: resource._id,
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
      toast.error(cleanErrorMessage(error));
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
                setStatus(
                  parseSelectValue(value, RESOURCE_STATUS_OPTIONS, "available"),
                )
              }
            >
              <SelectTrigger id="edit-resource-status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RESOURCE_STATUS_OPTIONS.map((option) => (
                  <SelectItem key={option} value={option}>
                    {RESOURCE_STATUS_LABELS[option]}
                  </SelectItem>
                ))}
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
  const reorderMilli = materialReorderThresholdMilli(material);
  const costPerUnit = materialCostPerUnitCents(material);
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState(material.name);
  const [category, setCategory] = useState(material.category);
  const [unit, setUnit] = useState(material.unit);
  const [reorderThreshold, setReorderThreshold] = useState(
    reorderMilli !== undefined ? milliToUnits(reorderMilli) : "",
  );
  const [unitPrice, setUnitPrice] = useState(
    material.unitPriceCents != null
      ? centsToPesosInput(material.unitPriceCents)
      : "",
  );
  const [cost, setCost] = useState(
    costPerUnit !== undefined ? centsToPesosInput(costPerUnit) : "",
  );

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !category.trim() || !unit.trim()) {
      toast.error("Name, category, and unit are required");
      return;
    }
    const parsedReorder =
      reorderThreshold.trim() === ""
        ? undefined
        : parseUnitsToMilli(reorderThreshold);
    if (
      reorderThreshold.trim() !== "" &&
      (parsedReorder === null ||
        parsedReorder === undefined ||
        parsedReorder < 0)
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
        materialId: material._id,
        name: name.trim(),
        category: category.trim(),
        unit: unit.trim(),
        reorderThresholdMilli: parsedReorder ?? undefined,
        unitPriceCents: unitPriceCents ?? undefined,
        costPerUnitCents: costPerUnitCents ?? undefined,
      });
      toast.success("Material updated", { description: name.trim() });
      void queryClient.invalidateQueries();
      onDone();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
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

export function ResourceSheet({
  resource,
  onOpenChange,
  onDeleted,
}: {
  resource: ResourceRow | null;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const finishEditing = () => setEditing(false);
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
                  onDone={finishEditing}
                  onCancel={finishEditing}
                />
              ) : (
                <div className="grid gap-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button onClick={() => setEditing(true)}>
                      <Pencil aria-hidden="true" />
                      Edit resource
                    </Button>
                    <DeleteInventoryButton
                      target={{
                        kind: "resource",
                        id: resource._id,
                        name: resource.name,
                      }}
                      onDeleted={onDeleted}
                    />
                  </div>
                  <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                    <DetailItem label="Category" value={resource.category} />
                    <DetailItem label="Type" value={resource.type} />
                    <DetailItem
                      label="Status"
                      value={<ResourceStatusBadge status={resource.status} />}
                    />
                    <DetailItem
                      label="Quantity total"
                      value={resource.quantityTotal}
                    />
                    <DetailItem
                      label="Description"
                      className="sm:col-span-2"
                      value={
                        <span className="font-normal text-muted-foreground">
                          {resource.description || "—"}
                        </span>
                      }
                    />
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

export function MaterialSheet({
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
  const [editing, setEditing] = useState(false);
  const finishEditing = () => setEditing(false);
  const currentStock = material ? materialStockMilli(material) : undefined;
  const reorderThreshold = material
    ? materialReorderThresholdMilli(material)
    : undefined;
  const costPerUnit = material ? materialCostPerUnitCents(material) : undefined;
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
                  onDone={finishEditing}
                  onCancel={finishEditing}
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
                      disabled={currentStock === undefined}
                      onClick={() => onAdjust(material)}
                    >
                      Adjust stock
                    </Button>
                    <DeleteInventoryButton
                      target={{
                        kind: "material",
                        id: material._id,
                        name: material.name,
                      }}
                      onDeleted={onDeleted}
                    />
                  </div>
                  <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                    <DetailItem label="Category" value={material.category} />
                    <DetailItem label="Unit" value={material.unit} />
                    <DetailItem
                      label="Status"
                      value={<MaterialStatusBadge status={material.status} />}
                    />
                    <DetailItem
                      label="Current stock"
                      value={
                        currentStock !== undefined
                          ? `${milliToUnits(currentStock)} ${material.unit}`
                          : "—"
                      }
                    />
                    {reorderThreshold !== undefined ? (
                      <DetailItem
                        label="Reorder threshold"
                        value={`${milliToUnits(reorderThreshold)} ${material.unit}`}
                      />
                    ) : null}
                    <DetailItem
                      label="Unit price"
                      value={`${formatPeso(material.unitPriceCents)}/${material.unit}`}
                    />
                    {costPerUnit !== undefined ? (
                      <DetailItem
                        label="Cost per unit"
                        value={`${formatPeso(costPerUnit)}/${material.unit}`}
                      />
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
