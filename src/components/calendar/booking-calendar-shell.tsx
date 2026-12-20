import { useNavigate } from "@tanstack/react-router";
import * as React from "react";
import { ProjectDetails } from "@/components/projects/project-details";
import { CalendarContentLoadingState } from "./calendar-loading";
import { useBookingCalendarController } from "./use-booking-calendar-controller";

const BookingCalendarClient = React.lazy(() =>
  import("./booking-calendar-view").then((module) => ({
    default: module.BookingCalendarView,
  })),
);

export function BookingCalendarShell() {
  const navigate = useNavigate();
  const controller = useBookingCalendarController();

  return (
    <>
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-white">
        <React.Suspense
          fallback={
            <CalendarContentLoadingState
              viewMode={controller.viewMode}
              activeTab={controller.activeTab}
            />
          }
        >
          <BookingCalendarClient
            date={controller.date}
            viewMode={controller.viewMode}
            visibleRange={controller.visibleRange}
            onSelectDay={controller.handleOpenDay}
            onOpenProjectDetails={controller.handleOpenProjectDetails}
            onOpenWorkshopEvent={(serviceId, startTime) => {
              navigate({
                to: "/dashboard/workshops",
                search: { service: serviceId, startTime },
              });
            }}
            activeTab={controller.activeTab}
            isAdminOrMaker={controller.isAdminOrMaker}
            bookingsLoading={controller.bookingsLoading}
            serviceMachines={controller.serviceMachines}
            resourceMachines={controller.resourceMachines}
            serviceUsages={controller.serviceUsages}
            resourceUsages={controller.resourceUsages}
            rangeEvents={controller.rangeEvents}
          />
        </React.Suspense>
      </div>

      <ProjectDetails
        projectId={controller.selectedProjectId}
        open={controller.isDetailsOpen}
        onOpenChange={controller.handleDetailsOpenChange}
        hideTrigger
      />
    </>
  );
}
