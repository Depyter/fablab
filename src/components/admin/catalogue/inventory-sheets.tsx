import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatPeso, milliToUnits } from "./format";
import { MaterialForm, ResourceForm } from "./inventory-forms";
import {
  type MaterialRow,
  materialCostPerUnitCents,
  materialReorderThresholdMilli,
  materialStockMilli,
  type ResourceRow,
  type ResourceStatus,
} from "./inventory-types";
import { DetailSheet } from "./shared";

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
  const deleteResource = useConvexMutation(
    api.catalog.resources.deleteResource,
  );
  const deleteMaterial = useConvexMutation(
    api.catalog.materials.deleteMaterial,
  );
  const label = target.kind === "resource" ? "resource" : "material";
  const labelTitle = target.kind === "resource" ? "Resource" : "Material";
  return (
    <ConfirmActionDialog
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Delete ${target.name}`}
        >
          <Trash2 />
        </Button>
      }
      title={`Delete this ${label}?`}
      description={`${target.name} will be removed. ${labelTitle}s referenced by services or bookings cannot be deleted — the server will explain why.`}
      confirmLabel={`Delete ${label}`}
      pendingLabel="Deleting…"
      cancelLabel="Keep it"
      successMessage={`${labelTitle} deleted`}
      successDescription={target.name}
      invalidate
      onConfirm={async () => {
        if (target.kind === "resource") {
          await deleteResource({ resourceId: target.id });
        } else {
          await deleteMaterial({ materialId: target.id });
        }
      }}
      onSuccess={onDeleted}
    />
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
  const updateResource = useConvexMutation(
    api.catalog.resources.updateResource,
  );
  const { pending, run } = useAdminAction();
  const finishEditing = () => setEditing(false);
  return (
    <DetailSheet
      open={resource !== null}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
      title={resource?.name ?? "Resource"}
      description={
        editing ? "Update the resource details." : "Resource details."
      }
    >
      {resource ? (
        editing ? (
          <ResourceForm
            initial={resource}
            pending={pending}
            submitLabel="Save changes"
            pendingLabel="Saving…"
            onCancel={finishEditing}
            onSubmit={(values) => {
              void run(
                () =>
                  updateResource({
                    resourceId: resource._id,
                    ...values,
                  }),
                {
                  successMessage: "Resource updated",
                  successDescription: values.name,
                  invalidate: true,
                  onSuccess: finishEditing,
                },
              );
            }}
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
    </DetailSheet>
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
  const updateMaterial = useConvexMutation(
    api.catalog.materials.updateMaterial,
  );
  const { pending, run } = useAdminAction();
  const finishEditing = () => setEditing(false);
  const currentStock = material ? materialStockMilli(material) : undefined;
  const reorderThreshold = material
    ? materialReorderThresholdMilli(material)
    : undefined;
  const costPerUnit = material ? materialCostPerUnitCents(material) : undefined;
  return (
    <DetailSheet
      open={material !== null}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
      title={material?.name ?? "Material"}
      description={
        editing ? "Update the material details." : "Material details."
      }
    >
      {material ? (
        editing ? (
          <MaterialForm
            initial={material}
            pending={pending}
            submitLabel="Save changes"
            pendingLabel="Saving…"
            onCancel={finishEditing}
            onSubmit={(values) => {
              void run(
                () =>
                  updateMaterial({
                    materialId: material._id,
                    name: values.name,
                    category: values.category,
                    unit: values.unit,
                    reorderThresholdMilli: values.reorderThresholdMilli,
                    unitPriceCents: values.unitPriceCents,
                    costPerUnitCents: values.costPerUnitCents,
                  }),
                {
                  successMessage: "Material updated",
                  successDescription: values.name,
                  invalidate: true,
                  onSuccess: finishEditing,
                },
              );
            }}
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
    </DetailSheet>
  );
}
