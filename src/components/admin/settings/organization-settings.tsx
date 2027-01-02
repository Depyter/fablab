import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { type SubmitEvent, useState } from "react";
import { FormActions } from "@/components/admin/shared/form-controls";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Badge } from "@/components/ui/badge";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SettingsQueryCard, useCanManageSettings } from "./settings-card";

const orgQueries = api.identity.queries;
const orgMutations = api.identity.mutations;
type OrganizationData = FunctionReturnType<typeof orgQueries.getOrganization>;
type OrganizationFieldsProps = { org: OrganizationData; canManage: boolean };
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
}: OrganizationFieldsProps) {
  const updateOrganization = useMutation(orgMutations.updateOrganization);
  const { pending, run } = useAdminAction();
  const [name, setName] = useState(org.name);
  const [description, setDescription] = useState(org.description ?? "");
  const [websiteUrl, setWebsiteUrl] = useState(org.websiteUrl ?? "");
  const [timeZone, setTimeZone] = useState(org.timeZone);
  const [currency, setCurrency] = useState(org.currency);
  const handleSave = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    await run(
      () =>
        updateOrganization({
          name: name.trim(),
          description,
          websiteUrl: websiteUrl.trim(),
          timeZone: timeZone.trim(),
          currency: currency.trim().toUpperCase(),
        }),
      { successMessage: "Organization settings saved" },
    );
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
        <FormActions
          className="justify-start"
          pending={pending}
          submitLabel="Save organization"
          pendingLabel="Saving…"
          disabled={!canManage || name.trim() === ""}
        />
      </FieldGroup>
    </form>
  );
}
export function OrganizationSettings() {
  const query = useQuery(convexQuery(orgQueries.getOrganization, {}));
  const canManage = useCanManageSettings();
  return (
    <SettingsQueryCard
      title="Organization"
      description="How this FabLab organization appears to members and in exports."
      query={query}
      errorTitle="Couldn’t load organization settings"
      skeletonRows={3}
    >
      {query.data ? (
        <OrganizationSettingsFields
          key={query.data._id}
          org={query.data}
          canManage={canManage}
        />
      ) : null}
    </SettingsQueryCard>
  );
}
