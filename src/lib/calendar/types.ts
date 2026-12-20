import type { Id } from "../../../convex/_generated/dataModel";
import type { ProjectStatusType } from "../../../convex/constants";

export type CalendarViewMode = "day" | "week" | "month";
export type CalendarTab = "resources" | "services";
export type CalendarServiceCategoryType = "WORKSHOP" | "FABRICATION";

export interface CalendarAbsoluteTimeRange {
  startTime: number;
  endTime: number;
}

export interface CalendarDayWindow {
  startTime: number;
  endTime: number;
}

export interface CalendarBookingItem {
  _id: string;
  startTime: number;
  endTime: number;
  projectId: Id<"bookings"> | null;
  projectAlias: string;
  projectStatus: string;
  clientName: string;
  serviceId: Id<"eventTypes"> | null;
  resourceId: Id<"catalogResources"> | null;
}

export interface CalendarMachine {
  id: string;
  name: string;
  status: string;
  description: string;
  group?: string;
  href?: string;
  serviceCategoryType?: CalendarServiceCategoryType;
}

export interface CalendarSlotPresentation {
  slotClassName: string;
  accentClassName: string;
  isPendingReview: boolean;
}

export interface CalendarMachineUsage extends CalendarSlotPresentation {
  id: string;
  machineId: string;
  projectId: Id<"bookings"> | null;
  projectAlias: string;
  projectStatus: ProjectStatusType;
  clientName: string;
  date: number;
  startTime: number;
  endTime: number;
  serviceCategoryType: CalendarServiceCategoryType;
  /** The service this usage belongs to — used for workshop-slot navigation. */
  serviceId?: Id<"eventTypes"> | null;
}

export interface CalendarRangeEvent {
  id: string;
  projectId: Id<"bookings"> | null;
  projectAlias: string;
  projectStatus: ProjectStatusType;
  clientName: string;
  startTime: number;
  endTime: number;
  serviceId: Id<"eventTypes"> | null;
  secondaryLabel: string;
  serviceCategoryType: CalendarServiceCategoryType;
  slotClassName: string;
  accentClassName: string;
  isPendingReview: boolean;
}

export interface CalendarFrameService {
  _id: Id<"eventTypes">;
  name: string;
  slug: string;
  status: string;
  serviceCategoryType: CalendarServiceCategoryType;
}

export interface CalendarFrameResource {
  _id: Id<"catalogResources">;
  name: string;
  category: string | null;
  description?: string | null;
  status: string;
}

export interface CalendarFrameData {
  services?: Array<CalendarFrameService>;
  resources?: Array<CalendarFrameResource>;
}
