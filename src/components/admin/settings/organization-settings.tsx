import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/admin/shared/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "./errors";

const COMMON_TIMEZONES = [
  "Asia/Manila",
  "Asia/Singapore",
  "Asia/Tokyo",
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
];

export function OrganizationSettings() {
  const orgQuery = useQuery(
    convexQuery(api.identity.organizations.getOrganization, {}),
  );
  const updateOrganization = useMutation(
    api.identity.organizations.updateOrganization,
  );

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [timeZone, setTimeZone] = useState("Asia/Manila");
  const [currency, setCurrency] = useState("PHP");
  const [busy, setBusy] = useState(false);

  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const viewerOrgRole = profileQuery.data?.orgRole ?? null;
  const canView = (roles: Array<string>): boolean =>
    (profileQuery.data?.privileges ?? []).includes("platform.admin") ||
    roles.includes(viewerOrgRole ?? "");
  const canManage = canView(["owner", "admin"]);

  const org = orgQuery.data;
  // Initialize fields from the query ONCE: later query identity changes
  // (refetches, invalidations) must not clobber in-progress edits.
  const initializedRef = useRef(false);
  useEffect(() => {
    if (!org || initializedRef.current) return;
    initializedRef.current = true;
    setName(org.name ?? "");
    setDescription(org.description ?? "");
    setWebsiteUrl(org.websiteUrl ?? "");
    setTimeZone(org.timeZone ?? "Asia/Manila");
    setCurrency(org.currency ?? "PHP");
  }, [org]);

  if (orgQuery.isPending) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              Organization
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-24 w-full" />
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

  if (orgQuery.isError || !org) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              Organization
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <ErrorState
              title="Couldn’t load organization settings"
              message={
                orgQuery.isError
                  ? errorMessage(orgQuery.error)
                  : "Organization unavailable."
              }
              onRetry={() => void orgQuery.refetch()}
            />
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await updateOrganization({
        name: name.trim(),
        description,
        websiteUrl: websiteUrl.trim(),
        timeZone: timeZone.trim(),
        currency: currency.trim().toUpperCase(),
      });
      toast.success("Organization settings saved");
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={handleSave}>
      <Card>
        <CardHeader>
          <CardTitle>
            <h2 className="text-lg font-semibold tracking-tight">
              Organization
            </h2>
          </CardTitle>
          <CardDescription>
            How this FabLab organization appears to members and in exports.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup className="gap-5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">Slug · {org.slug}</Badge>
              <Badge
                variant={org.status === "active" ? "outline" : "secondary"}
                className={
                  org.status === "active"
                    ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
                    : undefined
                }
              >
                {org.status === "active" ? "Active" : "Archived"}
              </Badge>
            </div>
            <FieldGroup className="gap-4 sm:grid sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="org-name">Name</FieldLabel>
                <Input
                  id="org-name"
                  value={name}
                  disabled={!canManage}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="FabLab UP Cebu"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="org-website">Website</FieldLabel>
                <Input
                  id="org-website"
                  type="url"
                  value={websiteUrl}
                  disabled={!canManage}
                  onChange={(event) => setWebsiteUrl(event.target.value)}
                  placeholder="https://example.org"
                />
                <FieldDescription>
                  Leave blank to clear. Must be a public http(s) URL.
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="org-timezone">Time zone</FieldLabel>
                <Input
                  id="org-timezone"
                  value={timeZone}
                  disabled={!canManage}
                  onChange={(event) => setTimeZone(event.target.value)}
                  placeholder="Asia/Manila"
                  list="org-timezones"
                />
                <datalist id="org-timezones">
                  {COMMON_TIMEZONES.map((zone) => (
                    <option key={zone} value={zone} />
                  ))}
                </datalist>
                <FieldDescription>
                  IANA zone name used for schedules and quiet hours.
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="org-currency">Currency</FieldLabel>
                <Input
                  id="org-currency"
                  value={currency}
                  disabled={!canManage}
                  onChange={(event) => setCurrency(event.target.value)}
                  placeholder="PHP"
                  maxLength={3}
                />
                <FieldDescription>
                  Three-letter ISO code, e.g. PHP.
                </FieldDescription>
              </Field>
            </FieldGroup>
            <Field>
              <FieldLabel htmlFor="org-description">Description</FieldLabel>
              <Textarea
                id="org-description"
                value={description}
                disabled={!canManage}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="A community fabrication lab…"
                rows={4}
              />
              <FieldDescription>
                Shown on public pages. Leave blank to clear.
              </FieldDescription>
            </Field>
            {!canManage ? (
              <p className="text-sm text-muted-foreground">
                Only owners and admins can change organization settings.
              </p>
            ) : null}
            <div>
              <Button
                type="submit"
                className="w-full sm:w-auto"
                disabled={busy || !canManage || name.trim() === ""}
              >
                {busy ? "Saving…" : "Save organization"}
              </Button>
            </div>
          </FieldGroup>
        </CardContent>
      </Card>
    </form>
  );
}
