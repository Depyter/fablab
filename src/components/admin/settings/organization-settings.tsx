import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SettingsQueryCard } from "./settings-card";

type OrganizationData = FunctionReturnType<
  typeof api.identity.organizations.getOrganization
>;

const COMMON_TIMEZONES = [
  "Asia/Manila",
  "Asia/Singapore",
  "Asia/Tokyo",
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
];

function OrganizationSettingsFields({
  org,
  canManage,
}: {
  org: OrganizationData;
  canManage: boolean;
}) {
  const updateOrganization = useMutation(
    api.identity.organizations.updateOrganization,
  );
  const [name, setName] = useState(org.name);
  const [description, setDescription] = useState(org.description ?? "");
  const [websiteUrl, setWebsiteUrl] = useState(org.websiteUrl ?? "");
  const [timeZone, setTimeZone] = useState(org.timeZone);
  const [currency, setCurrency] = useState(org.currency);
  const [busy, setBusy] = useState(false);

  const handleSave = async (event: SubmitEvent<HTMLFormElement>) => {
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
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => {
        void handleSave(event);
      }}
    >
      <FieldGroup>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">Slug · {org.slug}</Badge>
          <Badge variant={org.status === "active" ? "outline" : "secondary"}>
            {org.status === "active" ? "Active" : "Archived"}
          </Badge>
        </div>
        <FieldGroup>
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
            disabled={busy || !canManage || name.trim() === ""}
          >
            {busy ? "Saving…" : "Save organization"}
          </Button>
        </div>
      </FieldGroup>
    </form>
  );
}

export function OrganizationSettings() {
  const orgQuery = useQuery(
    convexQuery(api.identity.organizations.getOrganization, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const canManage = viewerHasRole(profileQuery.data, ["owner", "admin"]);
  const org = orgQuery.data;

  return (
    <SettingsQueryCard
      title="Organization"
      description="How this FabLab organization appears to members and in exports."
      isPending={orgQuery.isPending}
      isError={orgQuery.isError}
      error={orgQuery.error}
      errorTitle="Couldn’t load organization settings"
      onRetry={() => void orgQuery.refetch()}
      skeletonRows={3}
    >
      {org ? (
        <OrganizationSettingsFields
          key={org._id}
          org={org}
          canManage={canManage}
        />
      ) : null}
    </SettingsQueryCard>
  );
}
