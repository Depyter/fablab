// Notion-style booking side peek: full booking detail in a wide sheet
// over the current page, with Open full page pinned in the header.
// Shared by Today queue rows and Calendar timeline blocks.
import type { Id } from "@convex/_generated/dataModel";
import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import { BookingDetail } from "@/components/admin/bookings/booking-detail";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";

export function BookingPeekSheet({
  bookingId,
  onOpenChange,
}: {
  bookingId: Id<"bookings"> | null;
  onOpenChange: (open: boolean) => void;
}) {
  if (!bookingId) return null;
  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent side="right" wide className="flex flex-col">
        <SheetHeader>
          <SheetTitle className="sr-only">Booking preview</SheetTitle>
          <SheetDescription className="sr-only">
            Review and act on this booking without leaving this page.
          </SheetDescription>
          <div className="flex">
            <Button asChild>
              <Link to="/admin/bookings/$bookingId" params={{ bookingId }}>
                Open full page
                <ExternalLink aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-4 sm:px-6 sm:pb-6">
            <BookingDetail bookingId={bookingId} inPeek />
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
