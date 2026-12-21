import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { BOOKING_TYPE_COLORS } from "@/lib/type-colors";
import type { FrameResourceLike, FrameServiceLike } from "./calendar-utils";
import { errorMessage } from "./calendar-utils";

function LegendGroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
      {children}
    </h3>
  );
}

export function CalendarLegend({
  services,
  resources,
  isPending,
  error,
}: {
  services: ReadonlyArray<FrameServiceLike> | undefined;
  resources: ReadonlyArray<FrameResourceLike> | undefined;
  isPending: boolean;
  error: Error | null;
}) {
  return (
    <Card className="min-w-0">
      <CardHeader className="pb-3">
        <h2 className="text-base font-semibold tracking-tight">Legend</h2>
      </CardHeader>
      <CardContent className="grid gap-5">
        {isPending ? (
          <div className="grid gap-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-3/5" />
          </div>
        ) : error ? (
          <p className="text-sm text-muted-foreground">{errorMessage(error)}</p>
        ) : (
          <>
            <div className="grid gap-2.5">
              <LegendGroupLabel>Services</LegendGroupLabel>
              {services && services.length > 0 ? (
                <ul className="grid gap-2.5">
                  {services.map((service) => {
                    const color =
                      service.serviceCategoryType === "FABRICATION"
                        ? BOOKING_TYPE_COLORS.fabrication
                        : BOOKING_TYPE_COLORS.workshop;
                    return (
                      <li
                        key={service._id}
                        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm"
                      >
                        <span
                          aria-hidden
                          className="size-2.5 shrink-0 rounded-full border border-border"
                          style={{ backgroundColor: color.hex }}
                        />
                        <span
                          className="min-w-0 flex-1 truncate font-medium"
                          title={service.name}
                        >
                          {service.name}
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          <Badge
                            variant={color.badgeVariant}
                            className={color.badgeClassName}
                          >
                            {color.label}
                          </Badge>
                          {service.status === "Unavailable" ? (
                            <Badge variant="secondary">Unavailable</Badge>
                          ) : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No active services yet.
                </p>
              )}
            </div>
            {resources && resources.length > 0 ? (
              <div className="grid gap-2.5">
                <LegendGroupLabel>Resources</LegendGroupLabel>
                <ul className="grid gap-2.5">
                  {resources.map((resource) => (
                    <li
                      key={resource._id}
                      className="flex items-center gap-2 text-sm"
                    >
                      <span
                        aria-hidden
                        className="size-2.5 shrink-0 rounded-full border border-border"
                        style={{
                          backgroundColor:
                            BOOKING_TYPE_COLORS.resource_booking.hex,
                        }}
                      />
                      <span
                        className="min-w-0 flex-1 truncate font-medium"
                        title={resource.name}
                      >
                        {resource.name}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {resource.category}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
