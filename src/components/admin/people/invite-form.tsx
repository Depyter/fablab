import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import {
  EnumSelect,
  type EnumSelectOption,
} from "@/components/admin/shared/form-controls";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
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

type InviteRole = "admin" | "staff" | "member";
const INVITE_ROLES: ReadonlyArray<EnumSelectOption<InviteRole>> = [
  { value: "admin", label: "Admin" },
  { value: "staff", label: "Staff" },
  { value: "member", label: "Member" },
];
export function InviteForm() {
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const canInvite = viewerHasRole(profileQuery.data, ["owner", "admin"]);
  const inviteMember = useMutation(api.identity.memberships.inviteMember);
  const { pending, run } = useAdminAction();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InviteRole>("member");
  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) {
      toast.error("Enter an email address to invite");
      return;
    }
    await run(() => inviteMember({ email: trimmed, role }), {
      successMessage: `Invitation sent to ${trimmed}`,
      onSuccess: () => setEmail(""),
    });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="text-lg font-semibold tracking-tight">
            Invite a member
          </h2>
        </CardTitle>
        <CardDescription>
          They will receive an invite to join this organization with the role
          you pick.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {canInvite ? (
          <FieldGroup>
            <form
              onSubmit={(event) => {
                void handleSubmit(event);
              }}
              className="grid gap-4"
            >
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="invite-email">Email address</FieldLabel>
                  <Input
                    id="invite-email"
                    type="email"
                    autoComplete="email"
                    placeholder="you@example.com"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="invite-role">Role</FieldLabel>
                  <EnumSelect
                    id="invite-role"
                    value={role}
                    onValueChange={setRole}
                    options={INVITE_ROLES}
                    fallback="member"
                    placeholder="Pick a role"
                  />
                </Field>
                <Button type="submit" disabled={pending || email.trim() === ""}>
                  {pending ? "Sending…" : "Send invitation"}
                </Button>
              </FieldGroup>
              <FieldDescription>
                Invitations expire after 7 days and can be accepted via the
                emailed link.
              </FieldDescription>
            </form>
          </FieldGroup>
        ) : (
          <FieldGroup>
            <p className="text-sm text-muted-foreground">
              Only owners and admins can invite members.
            </p>
          </FieldGroup>
        )}
      </CardContent>
    </Card>
  );
}
