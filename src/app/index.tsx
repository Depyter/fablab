import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowRight,
  Bell,
  Calendar as CalendarIcon,
  ChevronDown,
  Component as ComponentIcon,
  Copy,
  Download,
  Home,
  Inbox,
  Mail,
  Plus,
  Search,
  Settings,
  Star,
  Trash2,
  User,
  Users,
} from "lucide-react";
import { useEffect, useState } from "react";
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
import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
} from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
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
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSeparator,
} from "@/components/ui/field";
import { FormSection } from "@/components/ui/form-section";
import { Input } from "@/components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { GsapArrowButton } from "@/components/ui/push-up-button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInput,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  ViewHeader,
  ViewHeaderLeading,
  ViewHeaderMain,
  ViewHeaderRow,
} from "@/components/ui/view-header";
import { BOOKING_TYPE_COLORS } from "@/lib/type-colors";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Component Showcase · FabLab" },
      {
        name: "description",
        content:
          "Interactive showcase of the FabLab shadcn/ui component library.",
      },
    ],
  }),
  component: ShowcasePage,
});

/* ------------------------------------------------------------------ */
/* Section shell                                                       */
/* ------------------------------------------------------------------ */

function Section({
  id,
  name,
  path,
  description,
  children,
}: {
  id: string;
  name: string;
  path: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <Card id={id} className="scroll-mt-24">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 className="text-xl font-semibold tracking-tight">{name}</h2>
          <code className="max-w-full rounded-lg border border-border bg-muted px-2 py-1 font-mono text-xs break-all text-muted-foreground">
            "@/components/ui/{path}"
          </code>
        </div>
        {description ? (
          <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        ) : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

const PALETTE = [
  { label: "default", hex: "#F4F6EC" },
  { label: "surface", hex: "#FFFFFF" },
  { label: "subtle", hex: "#ECEAF1" },
  { label: "navy", hex: "#302D43" },
  { label: "brand", hex: "#9D1A58" },
  { label: "sky", hex: "#7AD8FF" },
  { label: "amber", hex: "#EBAA57" },
  { label: "lilac", hex: "#B9A7FF" },
  { label: "success", hex: "#1A7F52" },
  { label: "error", hex: "#C02A1A" },
];

const SECTIONS: Array<{ id: string; name: string; path: string }> = [
  { id: "button", name: "Button", path: "button" },
  { id: "badge", name: "Badge", path: "badge" },
  { id: "avatar", name: "Avatar", path: "avatar" },
  { id: "card", name: "Card", path: "card" },
  { id: "input", name: "Input", path: "input" },
  { id: "textarea", name: "Textarea", path: "textarea" },
  { id: "label", name: "Label", path: "label" },
  { id: "field", name: "Field", path: "field" },
  { id: "input-group", name: "Input Group", path: "input-group" },
  { id: "select", name: "Select", path: "select" },
  { id: "radio-group", name: "Radio Group", path: "radio-group" },
  { id: "calendar", name: "Calendar", path: "calendar" },
  { id: "popover", name: "Popover", path: "popover" },
  { id: "tooltip", name: "Tooltip", path: "tooltip" },
  { id: "dropdown-menu", name: "Dropdown Menu", path: "dropdown-menu" },
  { id: "dialog", name: "Dialog", path: "dialog" },
  { id: "alert-dialog", name: "Alert Dialog", path: "alert-dialog" },
  { id: "sheet", name: "Sheet", path: "sheet" },
  { id: "tabs", name: "Tabs", path: "tabs" },
  { id: "scroll-area", name: "Scroll Area", path: "scroll-area" },
  { id: "separator", name: "Separator", path: "separator" },
  { id: "skeleton", name: "Skeleton", path: "skeleton" },
  { id: "sonner", name: "Sonner (Toaster)", path: "sonner" },
  { id: "sidebar", name: "Sidebar", path: "sidebar" },
  { id: "form-section", name: "Form Section", path: "form-section" },
  { id: "view-header", name: "View Header", path: "view-header" },
  { id: "push-up-button", name: "Push-up Button", path: "push-up-button" },
];

function formatDate(date: Date | undefined) {
  if (!date) return "No date selected";
  return date.toLocaleDateString("en-US", {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/* ------------------------------------------------------------------ */
/* Demos                                                               */
/* ------------------------------------------------------------------ */

function ButtonDemo() {
  const [clicks, setClicks] = useState(0);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => setClicks((c) => c + 1)}>
          Default ({clicks})
        </Button>
        <Button variant="outline" onClick={() => setClicks((c) => c + 1)}>
          Outline
        </Button>
        <Button variant="secondary">Secondary</Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="destructive">
          <Trash2 /> Destructive
        </Button>
        <Button variant="link">Link variant</Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="xs" variant="outline">
          Extra small
        </Button>
        <Button size="sm" variant="outline">
          Small
        </Button>
        <Button>Default size</Button>
        <Button size="lg" variant="secondary">
          Large
        </Button>
        <Button size="icon" variant="outline" aria-label="Add">
          <Plus />
        </Button>
        <Button size="icon-xs" variant="outline" aria-label="Add small">
          <Plus />
        </Button>
        <Button size="icon-sm" aria-label="Star small">
          <Star />
        </Button>
        <Button size="icon-lg" variant="outline" aria-label="Search large">
          <Search />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled>Disabled</Button>
        <Button variant="outline" asChild>
          <a href="#button">asChild anchor</a>
        </Button>
        <Button variant="secondary">
          With icon <ArrowRight />
        </Button>
      </div>
    </div>
  );
}

function BadgeDemo() {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Badge>Brand</Badge>
        <Badge variant="secondary">Secondary</Badge>
        <Badge variant="destructive">Destructive</Badge>
        <Badge variant="outline">Outline</Badge>
        <Badge variant="ghost">Ghost</Badge>
        <Badge variant="link">Link</Badge>
        <Badge variant="inverse">Inverse</Badge>
        <Badge asChild className="min-h-11 px-3 sm:min-h-0 sm:px-2">
          <a href="#badge">asChild link</a>
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Badge variant="info">Fabrication</Badge>
        <Badge variant="warning">Workshop</Badge>
        <Badge variant="lilac">Resource booking</Badge>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Badge variant="success">Confirmed</Badge>
        <Badge variant="info">Money to verify</Badge>
        <Badge variant="warning">Expiring hold</Badge>
        <Badge variant="lilac">Workshop</Badge>
        <Badge variant="inverse">Needs retry</Badge>
      </div>
    </div>
  );
}

function AvatarDemo() {
  return (
    <div className="flex flex-wrap items-center gap-8">
      <div className="flex items-center gap-3">
        <Avatar size="sm">
          <AvatarFallback className="bg-[#7AD8FF] text-[#302D43]">
            SM
          </AvatarFallback>
        </Avatar>
        <Avatar>
          <AvatarFallback>JD</AvatarFallback>
          <AvatarBadge />
        </Avatar>
        <Avatar size="lg">
          <AvatarFallback className="bg-[#EBAA57] text-[#302D43]">
            LG
          </AvatarFallback>
        </Avatar>
      </div>
      <AvatarGroup>
        <Avatar>
          <AvatarFallback className="bg-[#B9A7FF] text-[#302D43]">
            AB
          </AvatarFallback>
        </Avatar>
        <Avatar>
          <AvatarFallback className="bg-[#1A7F52] text-white">
            CD
          </AvatarFallback>
        </Avatar>
        <Avatar>
          <AvatarFallback className="bg-foreground text-background">
            EF
          </AvatarFallback>
        </Avatar>
        <AvatarGroupCount>+3</AvatarGroupCount>
      </AvatarGroup>
      <p className="text-sm text-muted-foreground">
        Initials-only demo — no <code>AvatarImage</code> / external images.
      </p>
    </div>
  );
}

function CardDemo() {
  return (
    <Card className="max-w-md">
      <CardHeader>
        <CardTitle>Laser cutter booking</CardTitle>
        <CardDescription>
          Full Card composition: header, description, action, content, footer.
        </CardDescription>
        <CardAction>
          <Badge variant="info">Fabrication</Badge>
        </CardAction>
      </CardHeader>
      <CardContent>
        <p className="text-sm">
          Two-hour slot on the main CO₂ laser. Materials and operator assistance
          are included in the booking.
        </p>
      </CardContent>
      <CardFooter className="gap-3">
        <Button size="sm">Book slot</Button>
        <Button size="sm" variant="outline">
          Details
        </Button>
      </CardFooter>
    </Card>
  );
}

function InputDemo() {
  const [value, setValue] = useState("");
  return (
    <div className="grid max-w-md gap-4">
      <Input
        aria-label="Email address"
        placeholder="you@example.com"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Input
        aria-label="Disabled input"
        placeholder="Disabled input"
        disabled
      />
      <p className="text-sm text-muted-foreground">
        Current value: <span className="font-medium">{value || "—"}</span>
      </p>
    </div>
  );
}

function TextareaDemo() {
  const [value, setValue] = useState("");
  return (
    <div className="grid max-w-md gap-4">
      <Textarea
        aria-label="Project details"
        placeholder="Tell us about your project…"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Textarea
        aria-label="Disabled textarea"
        placeholder="Disabled textarea"
        disabled
      />
      <p className="text-sm text-muted-foreground">
        {value.length} character{value.length === 1 ? "" : "s"}
      </p>
    </div>
  );
}

function LabelDemo() {
  const [checked, setChecked] = useState(false);
  return (
    <div className="flex max-w-md flex-col gap-4">
      <div className="grid gap-2">
        <Label htmlFor="label-demo-input">Email address</Label>
        <Input id="label-demo-input" placeholder="you@example.com" />
      </div>
      <Label
        htmlFor="label-demo-checkbox"
        className="flex min-h-11 cursor-pointer items-center gap-3 font-normal"
      >
        <input
          id="label-demo-checkbox"
          type="checkbox"
          className="size-6 shrink-0 accent-primary"
          checked={checked}
          onChange={(event) => setChecked(event.target.checked)}
        />
        <span>Subscribe to the FabLab newsletter</span>
      </Label>
    </div>
  );
}

function FieldDemo() {
  const [name, setName] = useState("");
  return (
    <FieldGroup className="max-w-md">
      <Field data-invalid={name.length > 0 && name.length < 3}>
        <FieldLabel htmlFor="field-name">Display name</FieldLabel>
        <Input
          id="field-name"
          placeholder="Juan Dela Cruz"
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-invalid={name.length > 0 && name.length < 3}
        />
        <FieldDescription>
          Shown on bookings and project pages. Needs at least 3 characters.
        </FieldDescription>
        {name.length > 0 && name.length < 3 ? (
          <FieldError>Name is too short</FieldError>
        ) : null}
      </Field>
      <FieldSeparator>or</FieldSeparator>
      <Field orientation="horizontal">
        <FieldLabel htmlFor="field-email">Email</FieldLabel>
        <Input id="field-email" placeholder="you@example.com" />
      </Field>
    </FieldGroup>
  );
}

function InputGroupDemo() {
  const [query, setQuery] = useState("");
  return (
    <div className="grid max-w-md gap-4">
      <InputGroup>
        <InputGroupInput
          aria-label="Search components"
          placeholder="Search components…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <InputGroupAddon align="inline-end" className="pr-1.5">
          <InputGroupButton
            size="icon-sm"
            aria-label="Run search"
            className="rounded-full text-muted-foreground hover:text-foreground"
            onClick={() =>
              toast(`Search: ${query || "(empty)"}`, { icon: <Search /> })
            }
          >
            <Search />
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <InputGroup>
        <InputGroupAddon align="inline-start">
          <InputGroupText>$</InputGroupText>
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Amount in US dollars"
          placeholder="0.00"
          inputMode="decimal"
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>USD</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
      <InputGroup>
        <InputGroupTextarea
          aria-label="Add a comment"
          placeholder="Add a comment…"
        />
        <InputGroupAddon align="block-end">
          <InputGroupText className="ml-auto">0/280</InputGroupText>
          <InputGroupButton
            size="sm"
            variant="default"
            onClick={() => toast.success("Comment posted")}
          >
            Post
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}

function SelectDemo() {
  const [value, setValue] = useState<string | undefined>(undefined);
  return (
    <div className="grid max-w-xs gap-3">
      <Label htmlFor="select-demo">Material</Label>
      <Select value={value} onValueChange={setValue}>
        <SelectTrigger id="select-demo" className="w-full">
          <SelectValue placeholder="Pick a material" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectLabel>Sheet goods</SelectLabel>
            <SelectItem value="plywood">Plywood</SelectItem>
            <SelectItem value="acrylic">Acrylic</SelectItem>
            <SelectItem value="mdf">MDF</SelectItem>
            <SelectItem value="cardstock" disabled>
              Cardstock (out of stock)
            </SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>
      <p className="text-sm text-muted-foreground">
        Selected: <span className="font-medium">{value ?? "—"}</span>
      </p>
    </div>
  );
}

function RadioGroupDemo() {
  const [value, setValue] = useState("standard");
  const options = [
    { value: "standard", label: "Standard", hint: "Queue in order" },
    { value: "rush", label: "Rush", hint: "Priority, +50%" },
    { value: "prototype", label: "Prototype", hint: "Test fits only" },
  ];
  return (
    <div className="grid max-w-xs gap-3">
      <RadioGroup value={value} onValueChange={setValue} className="gap-3">
        {options.map((option) => (
          <div key={option.value} className="flex min-h-11 items-start gap-3">
            <RadioGroupItem
              value={option.value}
              id={`radio-${option.value}`}
              aria-labelledby={`radio-label-${option.value}`}
              aria-describedby={`radio-hint-${option.value}`}
            />
            <div className="grid gap-0.5">
              <Label
                id={`radio-label-${option.value}`}
                htmlFor={`radio-${option.value}`}
                className="cursor-pointer"
              >
                {option.label}
              </Label>
              <p
                id={`radio-hint-${option.value}`}
                className="text-sm text-muted-foreground"
              >
                {option.hint}
              </p>
            </div>
          </div>
        ))}
      </RadioGroup>
      <p className="text-sm text-muted-foreground">
        Selected: <span className="font-medium">{value}</span>
      </p>
    </div>
  );
}

function CalendarDemo() {
  const [date, setDate] = useState<Date | undefined>(undefined);
  useEffect(() => {
    setDate(new Date());
  }, []);
  return (
    <div className="flex flex-wrap items-start gap-6">
      <Calendar mode="single" selected={date} onSelect={setDate} />
      <div className="grid gap-2 pt-2">
        <h3 className="text-sm font-semibold">Selected date</h3>
        <Badge variant="secondary">{formatDate(date)}</Badge>
        <Button variant="outline" size="sm" onClick={() => setDate(new Date())}>
          Jump to today
        </Button>
      </div>
    </div>
  );
}

function PopoverDemo() {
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

function TooltipDemo() {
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

function DropdownMenuDemo() {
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
          <DropdownMenuCheckboxItem
            checked={bold}
            onCheckedChange={(checked) => setBold(checked === true)}
          >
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

function DialogDemo() {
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

function AlertDialogDemo() {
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
              className="border border-danger-fg/20 bg-danger-bg text-danger-fg hover:bg-danger-bg/75"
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

function SheetDemo() {
  const sides = ["top", "right", "bottom", "left"] as const;
  return (
    <div className="flex flex-wrap gap-3">
      {sides.map((side) => (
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

function TabsDemo() {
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

function ScrollAreaDemo() {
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

function SeparatorDemo() {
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

function SkeletonDemo() {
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

function SonnerDemo() {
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

const SIDEBAR_DEMO_PAGES: Record<
  string,
  { description: string; lines: Array<string> }
> = {
  Overview: {
    description:
      "Your FabLab at a glance — upcoming bookings, holds, and anything waiting on you.",
    lines: [
      "2 upcoming bookings today",
      "1 booking needs payment verification",
    ],
  },
  Bookings: {
    description:
      "Reserved machines and workshop seats, from holds awaiting payment to confirmed slots.",
    lines: ["Laser cutter — today 14:00", "Intro workshop — tomorrow 10:00"],
  },
  Inbox: {
    description:
      "Messages from the FabLab team about your bookings, files, and project visits.",
    lines: ["3 unread booking updates", "1 reply about your mug glazing"],
  },
  Team: {
    description: "The makers, staff, and operators you share projects with.",
    lines: ["Juan Dela Cruz — Maker", "FabLab staff — Operators"],
  },
  Settings: {
    description:
      "Profile, notifications, and workspace preferences for this demo account.",
    lines: ["Notifications on", "Theme follows system"],
  },
};

function SidebarDemoMenu({
  items,
  active,
  onSelect,
}: {
  items: Array<{
    label: string;
    icon: React.ComponentType;
    badge: string | undefined;
  }>;
  active: string;
  onSelect: (label: string) => void;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <SidebarMenu>
      {items.map((item) => (
        <SidebarMenuItem key={item.label}>
          <SidebarMenuButton
            type="button"
            isActive={active === item.label}
            tooltip={item.label}
            onClick={() => {
              onSelect(item.label);
              if (isMobile) setOpenMobile(false);
            }}
          >
            <item.icon />
            <span>{item.label}</span>
          </SidebarMenuButton>
          {item.badge ? (
            <SidebarMenuBadge>{item.badge}</SidebarMenuBadge>
          ) : null}
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
}

function SidebarDemo() {
  const [active, setActive] = useState("Overview");
  const items = [
    { label: "Overview", icon: Home, badge: undefined as string | undefined },
    { label: "Bookings", icon: CalendarIcon, badge: "3" },
    { label: "Inbox", icon: Inbox, badge: "12" },
    { label: "Team", icon: Users, badge: undefined },
    { label: "Settings", icon: Settings, badge: undefined },
  ];
  const page = SIDEBAR_DEMO_PAGES[active] ?? SIDEBAR_DEMO_PAGES.Overview;
  return (
    <div className="grid gap-3">
      <div className="h-[420px] overflow-hidden rounded-2xl border border-border">
        <SidebarProvider className="h-full min-h-0">
          {/*
            Stock Sidebar renders a fixed, full-viewport container on desktop.
            Inside this 420px frame, override it in-flow: cn/tailwind-merge lets
            these later classes win over `fixed inset-y-0 h-svh`, while the
            --sidebar-width / --sidebar-width-icon vars still drive icon mode.
          */}
          <Sidebar collapsible="icon" className="relative inset-y-auto h-full">
            <SidebarHeader>
              <div className="flex items-center gap-2 px-2 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
                <Avatar size="sm">
                  <AvatarFallback>FL</AvatarFallback>
                </Avatar>
                <span className="font-medium tracking-tight group-data-[collapsible=icon]:hidden">
                  FabLab
                </span>
              </div>
              <div className="group-data-[collapsible=icon]:hidden">
                <SidebarInput
                  aria-label="Search demo sidebar"
                  placeholder="Search…"
                />
              </div>
            </SidebarHeader>
            <SidebarContent>
              <SidebarGroup>
                <SidebarGroupLabel>General</SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarDemoMenu
                    items={items}
                    active={active}
                    onSelect={setActive}
                  />
                </SidebarGroupContent>
              </SidebarGroup>
            </SidebarContent>
            <SidebarFooter>
              <div className="flex items-center gap-2 px-2 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
                <Avatar size="sm">
                  <AvatarFallback>JD</AvatarFallback>
                </Avatar>
                <div className="grid text-xs group-data-[collapsible=icon]:hidden">
                  <span className="font-medium">Juan Dela Cruz</span>
                  <span className="text-sidebar-foreground/70">Maker</span>
                </div>
              </div>
            </SidebarFooter>
          </Sidebar>
          <SidebarInset as="div" className="min-w-0">
            <header className="flex items-center gap-2 border-b p-3">
              <SidebarTrigger aria-label="Toggle demo sidebar" />
              <span className="font-medium">{active}</span>
            </header>
            <div className="grid gap-3 p-4">
              <p className="text-sm text-muted-foreground">
                {page.description}
              </p>
              <ul className="grid gap-2">
                {page.lines.map((line) => (
                  <li
                    key={line}
                    className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm"
                  >
                    {line}
                  </li>
                ))}
              </ul>
            </div>
          </SidebarInset>
        </SidebarProvider>
      </div>
      <p className="text-sm text-muted-foreground">
        Click a menu item to swap the inset content. On desktop the trigger
        collapses the sidebar to icons; on mobile it opens the sidebar as a
        sheet.
      </p>
    </div>
  );
}

function FormSectionDemo() {
  return (
    <div className="max-w-lg">
      <FormSection
        title="Workshop details"
        titleAs="h3"
        description="This whole block is a FormSection (Card + FieldGroup)."
      >
        <Field>
          <FieldLabel htmlFor="form-section-title">Workshop title</FieldLabel>
          <Input id="form-section-title" placeholder="Intro to laser cutting" />
        </Field>
        <Field>
          <FieldLabel htmlFor="form-section-seats">Seats</FieldLabel>
          <Input
            id="form-section-seats"
            type="number"
            placeholder="12"
            min={1}
          />
          <FieldDescription>
            Maximum 12 participants per session.
          </FieldDescription>
        </Field>
      </FormSection>
    </div>
  );
}

function ViewHeaderDemo() {
  return (
    <div className="overflow-hidden rounded-lg border border-border">
      <ViewHeader className="static">
        <ViewHeaderRow>
          <ViewHeaderLeading width="clamp(4.5rem, 22vw, 10rem)">
            <span className="text-xs font-medium text-muted-foreground">
              Bookings
            </span>
          </ViewHeaderLeading>
          <ViewHeaderMain>
            <span className="min-w-0 truncate text-sm font-medium">
              Today&apos;s schedule
            </span>
            <Badge className="ml-auto shrink-0">Live demo</Badge>
          </ViewHeaderMain>
        </ViewHeaderRow>
        <ViewHeaderRow>
          <ViewHeaderLeading width="clamp(4.5rem, 22vw, 10rem)">
            <span className="text-xs text-muted-foreground">Filters</span>
          </ViewHeaderLeading>
          <ViewHeaderMain className="flex-wrap">
            <Button size="sm" variant="outline">
              All
            </Button>
            <Button size="sm" variant="ghost">
              Mine
            </Button>
            <Button size="sm" variant="ghost" className="sm:ml-auto">
              <Plus /> New
            </Button>
          </ViewHeaderMain>
        </ViewHeaderRow>
      </ViewHeader>
    </div>
  );
}

function PushUpButtonDemo() {
  return (
    <div className="flex flex-wrap items-center gap-6">
      <GsapArrowButton
        label="Book now"
        onClick={() => toast.success("Push-up button clicked")}
      />
      <GsapArrowButton label="Back to top" href="/" />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

function ShowcaseSidebarNav({
  activeSection,
  onNavigate,
}: {
  activeSection: string;
  onNavigate: (id: string) => void;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <SidebarMenu>
      {SECTIONS.map((section) => (
        <SidebarMenuItem key={section.id}>
          <SidebarMenuButton
            asChild
            isActive={activeSection === section.id}
            tooltip={section.name}
          >
            <a
              href={`#${section.id}`}
              aria-current={activeSection === section.id || undefined}
              onClick={(event) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                event.preventDefault();
                onNavigate(section.id);
                if (isMobile) {
                  setOpenMobile(false);
                }
              }}
            >
              <ComponentIcon />
              <span>{section.name}</span>
            </a>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
}

function ShowcasePage() {
  const [activeSection, setActiveSection] = useState(SECTIONS[0].id);

  // Scroll-spy: track which section cards cross a band below the sticky
  // header (rootMargin top accounts for the h-14 header + scroll-mt-24).
  useEffect(() => {
    const hashId = window.location.hash.replace("#", "");
    if (SECTIONS.some((section) => section.id === hashId)) {
      setActiveSection(hashId);
    }
    const sectionElements = SECTIONS.map((section) =>
      document.getElementById(section.id),
    ).filter((element): element is HTMLElement => element !== null);
    if (sectionElements.length === 0) {
      return;
    }
    const visibleIds = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            visibleIds.add(entry.target.id);
          } else {
            visibleIds.delete(entry.target.id);
          }
        }
        const firstVisible = SECTIONS.find((section) =>
          visibleIds.has(section.id),
        );
        if (firstVisible) {
          setActiveSection(firstVisible.id);
        }
      },
      { root: null, rootMargin: "-96px 0px -60% 0px", threshold: 0 },
    );
    for (const element of sectionElements) {
      observer.observe(element);
    }
    return () => observer.disconnect();
  }, []);

  const navigateToSection = (id: string) => {
    setActiveSection(id);
    document
      .getElementById(id)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
    window.history.replaceState(null, "", `#${id}`);
  };

  const activeSectionName =
    SECTIONS.find((section) => section.id === activeSection)?.name ??
    SECTIONS[0].name;

  return (
    <TooltipProvider>
      <SidebarProvider>
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-full focus:border focus:border-border-control focus:bg-card focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-foreground focus:shadow-lg"
        >
          Skip to content
        </a>
        <Sidebar collapsible="icon">
          <SidebarHeader className="px-3 pt-3 pb-1">
            <div className="flex items-center gap-2 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-2">
              <Avatar size="sm" className="shrink-0">
                <AvatarFallback className="bg-primary text-xs font-semibold tracking-wide text-primary-foreground">
                  FL
                </AvatarFallback>
              </Avatar>
              <div className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
                <span className="truncate text-[15px] font-medium tracking-tight">
                  FabLab
                </span>
                <span className="mt-0.5 text-xs tracking-wide text-sidebar-muted">
                  COMPONENT SHOWCASE
                </span>
              </div>
              <SidebarTrigger
                aria-label="Collapse or expand sidebar"
                className="shrink-0 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              />
            </div>
          </SidebarHeader>
          <SidebarContent className="px-1 pt-1">
            <SidebarGroup className="p-1">
              <SidebarGroupLabel>Components</SidebarGroupLabel>
              <SidebarGroupContent>
                <ShowcaseSidebarNav
                  activeSection={activeSection}
                  onNavigate={navigateToSection}
                />
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>
          <SidebarFooter className="px-3 pb-3">
            <div className="flex items-center gap-2.5 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
              <Avatar size="sm" className="shrink-0">
                <AvatarFallback className="bg-primary text-xs font-semibold text-primary-foreground">
                  FL
                </AvatarFallback>
              </Avatar>
              <div className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
                <span className="truncate text-sm font-medium">UI Library</span>
                <span className="mt-0.5 text-xs tracking-wide text-sidebar-muted">
                  {SECTIONS.length} components
                </span>
              </div>
            </div>
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>
        <SidebarInset id="main-content" tabIndex={-1} className="min-w-0">
          <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-border bg-background/95 px-3 backdrop-blur sm:px-6 md:gap-2">
            <SidebarTrigger
              size="icon"
              className="size-11 rounded-full text-foreground hover:bg-muted md:hidden"
              aria-label="Open navigation"
            />
            <span className="truncate text-[15px] font-semibold tracking-tight md:hidden">
              FabLab
            </span>
            <span aria-hidden="true" className="text-soft md:hidden">
              /
            </span>
            <span className="min-w-0 truncate text-sm text-muted-foreground md:text-sm md:font-medium md:text-foreground">
              {activeSectionName}
            </span>
            <span className="ml-auto hidden text-xs font-medium text-muted-foreground sm:block">
              {SECTIONS.length} components
            </span>
          </header>
          <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
            <header className="mb-10 grid gap-3">
              <p className="text-sm font-medium text-muted-foreground">
                IskoLab · FabLab UP Cebu
              </p>
              <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
                shadcn/ui Showcase
              </h1>
              <p className="max-w-2xl text-base leading-relaxed text-muted-foreground">
                A single-page catalog of every component in{" "}
                <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-sm font-medium text-foreground">
                  src/components/ui
                </code>
                . Each section is a live, interactive demo — click, type, and
                toggle away. No backend or sign-in required.
              </p>
              <ul
                className="mt-2 flex flex-wrap gap-x-5 gap-y-2.5"
                aria-label="Color tokens"
              >
                {Object.values(BOOKING_TYPE_COLORS).map((c) => (
                  <li
                    key={`booking-${c.label}`}
                    className="flex items-center gap-2"
                  >
                    <span
                      aria-hidden="true"
                      className="size-4 rounded-md border border-border"
                      style={{ backgroundColor: c.hex }}
                    />
                    <span className="font-mono text-xs text-muted-foreground">
                      {c.label} {c.hex}
                    </span>
                  </li>
                ))}
                {PALETTE.map((c) => (
                  <li
                    key={`palette-${c.label}`}
                    className="flex items-center gap-2"
                  >
                    <span
                      aria-hidden="true"
                      className="size-4 rounded-md border border-border"
                      style={{ backgroundColor: c.hex }}
                    />
                    <span className="font-mono text-xs text-muted-foreground">
                      {c.label} {c.hex}
                    </span>
                  </li>
                ))}
              </ul>
            </header>

            <div className="grid gap-6 sm:gap-8">
              <Section
                id="button"
                name="Button"
                path="button"
                description="Variants, sizes, disabled state, and asChild composition."
              >
                <ButtonDemo />
              </Section>

              <Section
                id="badge"
                name="Badge"
                path="badge"
                description="All badge variants, plus asChild rendering a link."
              >
                <BadgeDemo />
              </Section>

              <Section
                id="avatar"
                name="Avatar"
                path="avatar"
                description="Fallback initials at every size, presence badge, and a stacked group with count."
              >
                <AvatarDemo />
              </Section>

              <Section
                id="card"
                name="Card"
                path="card"
                description="Full composition: CardHeader, CardTitle, CardDescription, CardAction, CardContent, CardFooter."
              >
                <CardDemo />
              </Section>

              <Section
                id="input"
                name="Input"
                path="input"
                description="Controlled text input with a live value readout."
              >
                <InputDemo />
              </Section>

              <Section
                id="textarea"
                name="Textarea"
                path="textarea"
                description="Multi-line input with a character count."
              >
                <TextareaDemo />
              </Section>

              <Section
                id="label"
                name="Label"
                path="label"
                description="Labels bound to inputs via htmlFor, including a checkbox row."
              >
                <LabelDemo />
              </Section>

              <Section
                id="field"
                name="Field"
                path="field"
                description="Field, FieldLabel, FieldDescription, FieldError, FieldSeparator, and horizontal orientation."
              >
                <FieldDemo />
              </Section>

              <Section
                id="input-group"
                name="Input Group"
                path="input-group"
                description="InputGroup with inline addons, adornment text, a button addon, and a textarea variant."
              >
                <InputGroupDemo />
              </Section>

              <Section
                id="select"
                name="Select"
                path="select"
                description="Grouped items with a placeholder, a disabled item, and a controlled value."
              >
                <SelectDemo />
              </Section>

              <Section
                id="radio-group"
                name="Radio Group"
                path="radio-group"
                description="Controlled radio group with labelled options."
              >
                <RadioGroupDemo />
              </Section>

              <Section
                id="calendar"
                name="Calendar"
                path="calendar"
                description="Single-date picker with selected-date state (react-day-picker under the hood)."
              >
                <CalendarDemo />
              </Section>

              <Section
                id="popover"
                name="Popover"
                path="popover"
                description="A date-picker popover and a simple informational popover."
              >
                <PopoverDemo />
              </Section>

              <Section
                id="tooltip"
                name="Tooltip"
                path="tooltip"
                description="Hover/focus tooltips on buttons, wrapped in TooltipProvider."
              >
                <TooltipDemo />
              </Section>

              <Section
                id="dropdown-menu"
                name="Dropdown Menu"
                path="dropdown-menu"
                description="Labelled menu with shortcuts, separator, a checkbox item, and a destructive item."
              >
                <DropdownMenuDemo />
              </Section>

              <Section
                id="dialog"
                name="Dialog"
                path="dialog"
                description="Modal dialog with header, description, fields, and footer actions."
              >
                <DialogDemo />
              </Section>

              <Section
                id="alert-dialog"
                name="Alert Dialog"
                path="alert-dialog"
                description="Confirmation dialog; the outcome is reported back to the page."
              >
                <AlertDialogDemo />
              </Section>

              <Section
                id="sheet"
                name="Sheet"
                path="sheet"
                description="Slide-over panels from every edge."
              >
                <SheetDemo />
              </Section>

              <Section
                id="tabs"
                name="Tabs"
                path="tabs"
                description="Three tab panels with triggers and content."
              >
                <TabsDemo />
              </Section>

              <Section
                id="scroll-area"
                name="Scroll Area"
                path="scroll-area"
                description="Fixed-height vertical scrolling plus a horizontal strip with a ScrollBar."
              >
                <ScrollAreaDemo />
              </Section>

              <Section
                id="separator"
                name="Separator"
                path="separator"
                description="Horizontal and vertical dividers."
              >
                <SeparatorDemo />
              </Section>

              <Section
                id="skeleton"
                name="Skeleton"
                path="skeleton"
                description="Loading placeholders you can toggle against real content."
              >
                <SkeletonDemo />
              </Section>

              <Section
                id="sonner"
                name="Sonner (Toaster)"
                path="sonner"
                description="Toast notifications via toast() from sonner; the Toaster itself lives in __root."
              >
                <SonnerDemo />
              </Section>

              <Section
                id="sidebar"
                name="Sidebar"
                path="sidebar"
                description="Framed mini-app: SidebarProvider, Sidebar with header/input/group/menu/footer, and a SidebarInset with trigger. Click items to swap inset content; the trigger collapses to icons with tooltips inside the frame."
              >
                <SidebarDemo />
              </Section>

              <Section
                id="form-section"
                name="Form Section"
                path="form-section"
                description="FormSection wraps fields in a titled Card with FieldGroup."
              >
                <FormSectionDemo />
              </Section>

              <Section
                id="view-header"
                name="View Header"
                path="view-header"
                description="ViewHeader / ViewHeaderRow / ViewHeaderLeading / ViewHeaderMain composition."
              >
                <ViewHeaderDemo />
              </Section>

              <Section
                id="push-up-button"
                name="Push-up Button"
                path="push-up-button"
                description="GsapArrowButton — GSAP fill-up hover animation, as a button and as a router link."
              >
                <PushUpButtonDemo />
              </Section>
            </div>

            <footer className="mt-12 flex flex-col gap-4 border-t border-border pt-6 sm:flex-row sm:items-center sm:justify-between">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                <Mail className="size-4" aria-hidden="true" /> IskoLab shadcn/ui
                showcase — {SECTIONS.length} components, one page.
                <span className="inline-flex items-center gap-1">
                  <User className="size-4" aria-hidden="true" /> No auth, no
                  backend calls.
                </span>
              </p>
              <a
                href="#main-content"
                className="inline-flex min-h-11 w-fit items-center rounded-full px-2 text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none"
              >
                Back to top
              </a>
            </footer>
          </div>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}
