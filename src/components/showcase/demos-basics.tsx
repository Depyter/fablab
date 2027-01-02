import { ArrowRight, Plus, Search, Star, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
} from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSeparator,
} from "@/components/ui/field";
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
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { BOOKING_TYPE_COLORS } from "@/lib/type-colors";

const TYPE_COLOR_ENTRIES = Object.values(BOOKING_TYPE_COLORS);
const FABRICATION_BADGE = BOOKING_TYPE_COLORS.fabrication.badgeClassName;

const BUTTON_VARIANTS = [
  ["Outline", "outline", true, null],
  ["Secondary", "secondary", false, null],
  ["Ghost", "ghost", false, null],
  ["Destructive", "destructive", false, Trash2],
  ["Link variant", "link", false, null],
] as const;

const BUTTON_SIZES = [
  ["xs", "outline", "Extra small", null, null],
  ["sm", "outline", "Small", null, null],
  ["default", "default", "Default size", null, null],
  ["lg", "secondary", "Large", null, null],
  ["icon", "outline", null, Plus, "Add"],
  ["icon-xs", "outline", null, Plus, "Add small"],
  ["icon-sm", "default", null, Star, "Star small"],
  ["icon-lg", "outline", null, Search, "Search large"],
] as const;

export function ButtonDemo() {
  const [clicks, setClicks] = useState(0);
  const bump = () => setClicks((c) => c + 1);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={bump}>Default ({clicks})</Button>
        {BUTTON_VARIANTS.map(([l, v, c, I]) => (
          <Button key={l} variant={v} onClick={c ? bump : undefined}>
            {I ? <I /> : null}
            {l}
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {BUTTON_SIZES.map(([s, v, l, I, a]) => (
          <Button key={s} size={s} variant={v} aria-label={a ?? undefined}>
            {I ? <I /> : null}
            {l}
          </Button>
        ))}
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

const STATUS_BADGES = [
  ["Money to verify", "fabrication"],
  ["Expiring hold", "workshop"],
  ["Workshop", "resource_booking"],
] as const;

export function BadgeDemo() {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Badge>Brand</Badge>
        <Badge variant="secondary">Secondary</Badge>
        <Badge variant="destructive">Destructive</Badge>
        <Badge variant="outline">Outline</Badge>
        <Badge variant="ghost">Ghost</Badge>
        <Badge variant="link">Link</Badge>
        <Badge asChild className="min-h-11 px-3 sm:min-h-0 sm:px-2">
          <a href="#badge">asChild link</a>
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {TYPE_COLOR_ENTRIES.map((color) => (
          <Badge
            key={color.label}
            variant={color.badgeVariant}
            className={color.badgeClassName}
          >
            {color.label}
          </Badge>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {STATUS_BADGES.map(([l, c]) => (
          <Badge
            key={l}
            variant="outline"
            className={BOOKING_TYPE_COLORS[c].badgeClassName}
          >
            {l}
          </Badge>
        ))}
        <Badge variant="default">Needs retry</Badge>
      </div>
    </div>
  );
}

const AVATARS = [
  ["SM", "sm", "bg-primary text-primary-foreground", false],
  ["JD", "default", undefined, true],
  ["LG", "lg", "bg-secondary text-secondary-foreground", false],
] as const;

const AVATAR_GROUP = [
  ["AB", "bg-muted text-muted-foreground"],
  ["CD", "bg-primary/10 text-primary"],
  ["EF", "bg-foreground text-background"],
] as const;

export function AvatarDemo() {
  return (
    <div className="flex flex-wrap items-center gap-8">
      <div className="flex items-center gap-3">
        {AVATARS.map(([initials, size, className, badge]) => (
          <Avatar key={initials} size={size}>
            <AvatarFallback className={className}>{initials}</AvatarFallback>
            {badge ? <AvatarBadge /> : null}
          </Avatar>
        ))}
      </div>
      <AvatarGroup>
        {AVATAR_GROUP.map(([initials, className]) => (
          <Avatar key={initials}>
            <AvatarFallback className={className}>{initials}</AvatarFallback>
          </Avatar>
        ))}
        <AvatarGroupCount>+3</AvatarGroupCount>
      </AvatarGroup>
      <p className="text-sm text-muted-foreground">
        Initials-only demo — no <code>AvatarImage</code> / external images.
      </p>
    </div>
  );
}

export function CardDemo() {
  return (
    <Card className="max-w-md">
      <CardHeader>
        <CardTitle>Laser cutter booking</CardTitle>
        <CardDescription>
          Full Card composition: header, description, action, content, footer.
        </CardDescription>
        <CardAction>
          <Badge variant="outline" className={FABRICATION_BADGE}>
            Fabrication
          </Badge>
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

export function InputDemo() {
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

export function TextareaDemo() {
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

export function LabelDemo() {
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

export function FieldDemo() {
  const [name, setName] = useState("");
  const isInvalid = name.length > 0 && name.length < 3;
  return (
    <FieldGroup className="max-w-md">
      <Field data-invalid={isInvalid}>
        <FieldLabel htmlFor="field-name">Display name</FieldLabel>
        <Input
          id="field-name"
          placeholder="Juan Dela Cruz"
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-invalid={isInvalid}
        />
        <FieldDescription>
          Shown on bookings and project pages. Needs at least 3 characters.
        </FieldDescription>
        {isInvalid ? <FieldError>Name is too short</FieldError> : null}
      </Field>
      <FieldSeparator>or</FieldSeparator>
      <Field orientation="horizontal">
        <FieldLabel htmlFor="field-email">Email</FieldLabel>
        <Input id="field-email" placeholder="you@example.com" />
      </Field>
    </FieldGroup>
  );
}

export function InputGroupDemo() {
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

const MATERIALS = [
  ["plywood", "Plywood", false],
  ["acrylic", "Acrylic", false],
  ["mdf", "MDF", false],
  ["cardstock", "Cardstock (out of stock)", true],
] as const;

export function SelectDemo() {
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
            {MATERIALS.map(([k, l, d]) => (
              <SelectItem key={k} value={k} disabled={d || undefined}>
                {l}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <p className="text-sm text-muted-foreground">
        Selected: <span className="font-medium">{value ?? "—"}</span>
      </p>
    </div>
  );
}

const RADIO_OPTIONS = [
  ["standard", "Standard", "Queue in order"],
  ["rush", "Rush", "Priority, +50%"],
  ["prototype", "Prototype", "Test fits only"],
] as const;

export function RadioGroupDemo() {
  const [value, setValue] = useState("standard");
  return (
    <div className="grid max-w-xs gap-3">
      <RadioGroup value={value} onValueChange={setValue} className="gap-3">
        {RADIO_OPTIONS.map(([value, label, hint]) => (
          <div key={value} className="flex min-h-11 items-start gap-3">
            <RadioGroupItem
              value={value}
              id={`radio-${value}`}
              aria-labelledby={`radio-label-${value}`}
              aria-describedby={`radio-hint-${value}`}
            />
            <div className="grid gap-0.5">
              <Label
                id={`radio-label-${value}`}
                htmlFor={`radio-${value}`}
                className="cursor-pointer"
              >
                {label}
              </Label>
              <p
                id={`radio-hint-${value}`}
                className="text-sm text-muted-foreground"
              >
                {hint}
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
