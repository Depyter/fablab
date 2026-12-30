import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { parseSelectValue } from "@/components/admin/shared/select-utils";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type InviteRole = "admin" | "staff" | "member";

const INVITE_ROLES: ReadonlyArray<{ value: InviteRole; label: string }> = [
  { value: "admin", label: "Admin" },
  { value: "staff", label: "Staff" },
  { value: "member", label: "Member" },
];

const INVITE_ROLE_VALUES: ReadonlyArray<InviteRole> = INVITE_ROLES.map(
  (option) => option.value,
);

export function InviteForm() {
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const canInvite = viewerHasRole(profileQuery.data, ["owner", "admin"]);

  const inviteMember = useMutation(api.identity.memberships.inviteMember);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InviteRole>("member");
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) {
      toast.error("Enter an email address to invite");
      return;
    }
    setBusy(true);
    try {
      await inviteMember({ email: trimmed, role });
      toast.success(`Invitation sent to ${trimmed}`);
      setEmail("");
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusy(false);
    }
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
                  <Select
                    value={role}
                    onValueChange={(value) =>
                      setRole(
                        parseSelectValue(value, INVITE_ROLE_VALUES, "member"),
                      )
                    }
                  >
                    <SelectTrigger id="invite-role">
                      <SelectValue placeholder="Pick a role" />
                    </SelectTrigger>
                    <SelectContent>
                      {INVITE_ROLES.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Button type="submit" disabled={busy || email.trim() === ""}>
                  {busy ? "Sending…" : "Send invitation"}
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
