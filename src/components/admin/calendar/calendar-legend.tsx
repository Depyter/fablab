import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { BOOKING_TYPE_COLORS } from "@/lib/type-colors";
import type { FrameResourceLike, FrameServiceLike } from "./calendar-utils";
import { errorMessage } from "./calendar-utils";

function MicroLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
      {children}
    </p>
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
    <Card className="rounded-2xl">
      <CardHeader className="pb-3">
        <CardTitle className="text-base font-medium tracking-tight">
          Legend
        </CardTitle>
      </CardHeader>
      <CardContent className="grid gap-6">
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
            <div className="grid gap-3">
              <MicroLabel>Services</MicroLabel>
              {services && services.length > 0 ? (
                <ul className="grid gap-2">
                  {services.map((service) => {
                    const color =
                      service.serviceCategoryType === "FABRICATION"
                        ? BOOKING_TYPE_COLORS.fabrication
                        : BOOKING_TYPE_COLORS.workshop;
                    return (
                      <li
                        key={service._id}
                        className="flex items-center gap-2 text-sm"
                      >
                        <span
                          aria-hidden
                          className="size-2.5 shrink-0 rounded-full border border-border"
                          style={{ backgroundColor: color.hex }}
                        />
                        <span className="min-w-0 flex-1 truncate font-medium">
                          {service.name}
                        </span>
                        <Badge
                          variant={color.badgeVariant}
                          className="shrink-0"
                        >
                          {color.label}
                        </Badge>
                        {service.status === "Unavailable" ? (
                          <Badge variant="secondary" className="shrink-0">
                            Unavailable
                          </Badge>
                        ) : null}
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
              <div className="grid gap-3">
                <MicroLabel>Resources</MicroLabel>
                <ul className="grid gap-2">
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
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {resource.name}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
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
