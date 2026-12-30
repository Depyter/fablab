import {
  Bell,
  Calendar as CalendarIcon,
  ChevronDown,
  Copy,
  Download,
  Trash2,
} from "lucide-react";
import { useState } from "react";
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
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useIsMounted } from "@/hooks/use-is-mounted";

function formatDate(date: Date | undefined) {
  if (!date) return "No date selected";
  return date.toLocaleDateString("en-US", {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function CalendarDemo() {
  const mounted = useIsMounted();
  const [selectedDate, setSelectedDate] = useState<Date | undefined | null>(
    null,
  );
  const [today] = useState(() => new Date());
  const date =
    selectedDate === null ? (mounted ? today : undefined) : selectedDate;
  return (
    <div className="flex flex-wrap items-start gap-6">
      <Calendar mode="single" selected={date} onSelect={setSelectedDate} />
      <div className="grid gap-2 pt-2">
        <h3 className="text-sm font-semibold">Selected date</h3>
        <Badge variant="secondary">{formatDate(date)}</Badge>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setSelectedDate(new Date())}
        >
          Jump to today
        </Button>
      </div>
    </div>
  );
}

export function PopoverDemo() {
  const [date, setDate] = useState<Date | undefined>(undefined);
  return (
    <div className="flex flex-wrap items-start gap-6">
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="outline">
            <CalendarIcon />
            {formatDate(date)}
            <ChevronDown />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar mode="single" selected={date} onSelect={setDate} />
        </PopoverContent>
      </Popover>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="secondary">
            <Bell /> Notifications
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start">
          <PopoverHeader>
            <PopoverTitle>Notifications</PopoverTitle>
            <PopoverDescription>
              You have 3 unread updates about your bookings.
            </PopoverDescription>
          </PopoverHeader>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function TooltipDemo() {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="outline">
            <Copy /> Hover me
          </Button>
        </TooltipTrigger>
        <TooltipContent>Copy to clipboard</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button size="icon" aria-label="Download">
            <Download />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Download file</TooltipContent>
      </Tooltip>
      <p className="text-sm text-muted-foreground">
        This whole page is wrapped in a <code>TooltipProvider</code>.
      </p>
    </div>
  );
}

export function DropdownMenuDemo() {
  const [bold, setBold] = useState(true);
  return (
    <div className="flex flex-wrap items-center gap-4">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline">
            Project actions <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>My project</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => toast("Opened project")}>
            Open <DropdownMenuShortcut>⌘O</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => toast("Link copied")}>
            <Copy /> Copy link <DropdownMenuShortcut>⌘C</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem checked={bold} onCheckedChange={setBold}>
            Bold labels
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => toast.error("Project deleted (demo)")}
          >
            <Trash2 /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <p className="text-sm text-muted-foreground">
        Bold labels: <span className="font-medium">{String(bold)}</span>
      </p>
    </div>
  );
}

export function DialogDemo() {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button>Open dialog</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Book a workshop</DialogTitle>
          <DialogDescription>
            Pick a slot and we will hold it for 15 minutes while you check out.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="dialog-name">Name</Label>
          <Input id="dialog-name" placeholder="Juan Dela Cruz" />
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Cancel</Button>
          </DialogClose>
          <DialogClose asChild>
            <Button onClick={() => toast.success("Workshop booked")}>
              Confirm booking
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AlertDialogDemo() {
  const [result, setResult] = useState("—");
  return (
    <div className="flex flex-wrap items-center gap-4">
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button variant="destructive">Delete project</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this project?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes the project and its files. This action
              cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setResult("Cancelled")}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              className="border border-destructive/20 bg-destructive/10 text-destructive hover:bg-destructive/15"
              onClick={() => setResult("Deleted (demo)")}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <p className="text-sm text-muted-foreground">
        Result: <span className="font-medium">{result}</span>
      </p>
    </div>
  );
}

const SHEET_SIDES = ["top", "right", "bottom", "left"] as const;

export function SheetDemo() {
  return (
    <div className="flex flex-wrap gap-3">
      {SHEET_SIDES.map((side) => (
        <Sheet key={side}>
          <SheetTrigger asChild>
            <Button variant="outline" className="capitalize">
              Open {side}
            </Button>
          </SheetTrigger>
          <SheetContent side={side}>
            <SheetHeader>
              <SheetTitle className="capitalize">{side} sheet</SheetTitle>
              <SheetDescription>
                A slide-over panel anchored to the {side} edge of the screen.
              </SheetDescription>
            </SheetHeader>
            <div className="px-4">
              <p className="text-sm text-muted-foreground">
                Sheets inherit most primitives from Dialog, with a configurable{" "}
                <code>side</code> prop.
              </p>
            </div>
            <SheetFooter>
              <Button onClick={() => toast.success(`${side} sheet action`)}>
                Action
              </Button>
            </SheetFooter>
          </SheetContent>
        </Sheet>
      ))}
    </div>
  );
}

export function TabsDemo() {
  return (
    <Tabs defaultValue="overview" className="max-w-lg">
      <TabsList>
        <TabsTrigger value="overview">Overview</TabsTrigger>
        <TabsTrigger value="files">Files</TabsTrigger>
        <TabsTrigger value="settings">Settings</TabsTrigger>
      </TabsList>
      <TabsContent value="overview" className="pt-3">
        <p className="text-sm text-muted-foreground">
          Project overview panel. Switch tabs to preview each panel.
        </p>
      </TabsContent>
      <TabsContent value="files" className="pt-3">
        <p className="text-sm text-muted-foreground">
          Uploaded design files, photos, and receipts would be listed here.
        </p>
      </TabsContent>
      <TabsContent value="settings" className="pt-3">
        <p className="text-sm text-muted-foreground">
          Visibility, notifications, and sharing controls live here.
        </p>
      </TabsContent>
    </Tabs>
  );
}

export function ScrollAreaDemo() {
  const rows = Array.from({ length: 20 }, (_, i) => `Row ${i + 1}`);
  const chips = Array.from({ length: 12 }, (_, i) => `Tag ${i + 1}`);
  return (
    <div className="grid max-w-md gap-4">
      <ScrollArea className="h-56 rounded-lg border border-border">
        <div className="flex flex-col">
          {rows.map((row) => (
            <div
              key={row}
              className="flex items-center justify-between border-b px-4 py-2 text-sm last:border-b-0"
            >
              <span>{row}</span>
              <Badge variant="outline">Item</Badge>
            </div>
          ))}
        </div>
      </ScrollArea>
      <ScrollArea className="w-full whitespace-nowrap">
        <div className="flex w-max gap-2 pb-4">
          {chips.map((chip) => (
            <Badge key={chip} variant="secondary">
              {chip}
            </Badge>
          ))}
        </div>
        <ScrollBar orientation="horizontal" />
      </ScrollArea>
    </div>
  );
}

export function SeparatorDemo() {
  return (
    <div className="max-w-md">
      <p className="text-sm font-medium">Above the separator</p>
      <p className="text-sm text-muted-foreground">
        Horizontal separators divide stacked content.
      </p>
      <Separator className="my-4" />
      <p className="text-sm font-medium">Below the separator</p>
      <div className="mt-4 flex h-5 items-center gap-4 text-sm">
        <span>One</span>
        <Separator orientation="vertical" />
        <span>Two</span>
        <Separator orientation="vertical" />
        <span>Three</span>
      </div>
    </div>
  );
}

export function SkeletonDemo() {
  const [loading, setLoading] = useState(true);
  return (
    <div className="grid max-w-md gap-4">
      <Button
        variant="outline"
        size="sm"
        className="w-fit"
        onClick={() => setLoading((value) => !value)}
      >
        {loading ? "Show content" : "Show skeleton"}
      </Button>
      {loading ? (
        <div className="flex items-center gap-4">
          <Skeleton className="size-12 rounded-full" />
          <div className="grid flex-1 gap-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-4">
          <Avatar>
            <AvatarFallback>JD</AvatarFallback>
          </Avatar>
          <div>
            <p className="font-medium">Juan Dela Cruz</p>
            <p className="text-sm text-muted-foreground">
              Ceramic mug — glazing in progress
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

export function SonnerDemo() {
  return (
    <div className="flex flex-wrap gap-3">
      <Button onClick={() => toast("Hello from FabLab")}>Show toast</Button>
      <Button
        variant="outline"
        onClick={() =>
          toast.success("Booking confirmed", {
            description: "See you at the workshop.",
          })
        }
      >
        Success
      </Button>
      <Button
        variant="outline"
        onClick={() => toast.error("Something went wrong")}
      >
        Error
      </Button>
      <Button
        variant="outline"
        onClick={() =>
          toast.promise(new Promise((resolve) => setTimeout(resolve, 1200)), {
            loading: "Saving…",
            success: "Saved",
            error: "Failed to save",
          })
        }
      >
        Promise
      </Button>
    </div>
  );
}
