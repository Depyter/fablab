import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery, useConvexMutation } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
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
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage, formatPeso, milliToUnits } from "./format";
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
  if (status === "available")
    return (
      <Badge
        variant="outline"
        className="border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
      >
        Available
      </Badge>
    );
  if (status === "maintenance")
    return (
      <Badge
        variant="outline"
        className="border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
      >
        Maintenance
      </Badge>
    );
  return <Badge variant="secondary">Unavailable</Badge>;
}

function materialStatusBadge(status: string) {
  if (status === "IN_STOCK")
    return (
      <Badge
        variant="outline"
        className="border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
      >
        In stock
      </Badge>
    );
  if (status === "LOW_STOCK")
    return (
      <Badge
        variant="outline"
        className="border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
      >
        Low stock
      </Badge>
    );
  return <Badge variant="destructive">Out of stock</Badge>;
}

function DeleteResourceButton({ resource }: { resource: ResourceRow }) {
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
          className="text-muted-foreground"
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
            className="border border-destructive/20 bg-destructive/10 text-destructive hover:bg-destructive/15"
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

function DeleteMaterialButton({ material }: { material: MaterialRow }) {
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
          className="text-muted-foreground"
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
            className="border border-destructive/20 bg-destructive/10 text-destructive hover:bg-destructive/15"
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

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="grid content-start gap-4">
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-sm text-muted-foreground">
            {resourcesQuery.data
              ? `${resourcesQuery.data.length} resource${resourcesQuery.data.length === 1 ? "" : "s"}`
              : "Machines, rooms, and tools."}
          </p>
          <Button className="shrink-0" onClick={() => setResourceOpen(true)}>
            <Plus aria-hidden="true" /> New resource
          </Button>
        </div>
        {resourcesQuery.isPending ? (
          <Card>
            <CardContent className="p-0">
              <ListSkeleton />
            </CardContent>
          </Card>
        ) : resourcesQuery.error ? (
          <ErrorState
            message={errorMessage(resourcesQuery.error)}
            onRetry={() => void resourcesQuery.refetch()}
          />
        ) : (resourcesQuery.data?.length ?? 0) === 0 ? (
          <EmptyState
            title="No resources yet"
            description="Add a machine or room that members can book."
          />
        ) : (
          <Card>
            <CardHeader className="pb-2">
              <h2 className="text-base font-semibold tracking-tight">
                Resources
              </h2>
            </CardHeader>
            <CardContent className="p-0">
              <ul className="divide-y divide-border">
                {(resourcesQuery.data ?? []).map((resource) => {
                  const row = resource as ResourceRow;
                  return (
                    <li
                      key={row._id}
                      className="flex items-start gap-2 px-4 py-3.5 sm:px-5"
                    >
                      <div className="grid min-w-0 flex-1 gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{row.name}</span>
                          {resourceStatusBadge(row.status)}
                        </div>
                        <p className="text-xs break-words text-muted-foreground">
                          {row.category} · {row.type} · qty {row.quantityTotal}
                        </p>
                        <p className="line-clamp-1 text-sm text-muted-foreground">
                          {row.description}
                        </p>
                      </div>
                      <DeleteResourceButton resource={row} />
                    </li>
                  );
                })}
              </ul>
            </CardContent>
          </Card>
        )}
      </div>

      <div className="grid content-start gap-4">
        <div className="flex items-center justify-between gap-3">
          <p className="min-w-0 text-sm text-muted-foreground">
            {materialsQuery.data
              ? `${materialsQuery.data.length} material${materialsQuery.data.length === 1 ? "" : "s"}`
              : "Consumables with stock levels."}
          </p>
          <Button className="shrink-0" onClick={() => setMaterialOpen(true)}>
            <Plus aria-hidden="true" /> New material
          </Button>
        </div>
        {materialsQuery.isPending ? (
          <Card>
            <CardContent className="p-0">
              <ListSkeleton />
            </CardContent>
          </Card>
        ) : materialsQuery.error ? (
          <ErrorState
            message={errorMessage(materialsQuery.error)}
            onRetry={() => void materialsQuery.refetch()}
          />
        ) : (materialsQuery.data?.length ?? 0) === 0 ? (
          <EmptyState
            title="No materials yet"
            description="Track sheet goods, filaments, and other consumables here."
          />
        ) : (
          <Card>
            <CardHeader className="pb-2">
              <h2 className="text-base font-semibold tracking-tight">
                Materials
              </h2>
            </CardHeader>
            <CardContent className="p-0">
              <ul className="divide-y divide-border">
                {(materialsQuery.data ?? []).map((material) => {
                  const row = material as MaterialRow;
                  return (
                    <li
                      key={row._id}
                      className="flex items-start gap-2 px-4 py-3.5 sm:px-5"
                    >
                      <div className="grid min-w-0 flex-1 gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{row.name}</span>
                          {materialStatusBadge(row.status)}
                        </div>
                        <p className="text-xs break-words text-muted-foreground">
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
                        onClick={() =>
                          row.currentStockMilli !== undefined &&
                          setAdjusting({
                            _id: row._id,
                            name: row.name,
                            unit: row.unit,
                            currentStockMilli: row.currentStockMilli,
                          })
                        }
                      >
                        Adjust stock
                      </Button>
                      <DeleteMaterialButton material={row} />
                    </li>
                  );
                })}
              </ul>
            </CardContent>
          </Card>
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
    </div>
  );
}
