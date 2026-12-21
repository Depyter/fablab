import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { useState } from "react";
import { toast } from "sonner";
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
import { errorMessage } from "./errors";

type InviteRole = "admin" | "staff" | "member";

export function InviteForm() {
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const viewerOrgRole = profileQuery.data?.orgRole ?? null;
  const canView = (roles: Array<string>): boolean =>
    (profileQuery.data?.privileges ?? []).includes("platform.admin") ||
    roles.includes(viewerOrgRole ?? "");
  const canInvite = canView(["owner", "admin"]);

  const inviteMember = useMutation(api.identity.memberships.inviteMember);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InviteRole>("member");
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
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
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!canInvite) {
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
          <FieldGroup className="gap-5">
            <p className="text-sm text-muted-foreground">
              Only owners and admins can invite members.
            </p>
          </FieldGroup>
        </CardContent>
      </Card>
    );
  }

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
        <FieldGroup className="gap-5">
          <form onSubmit={handleSubmit} className="grid gap-4">
            <FieldGroup className="gap-4 sm:grid sm:grid-cols-[1fr_12rem_auto] sm:items-end">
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
                  onValueChange={(value) => setRole(value as InviteRole)}
                >
                  <SelectTrigger id="invite-role" className="w-full">
                    <SelectValue placeholder="Pick a role" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">Admin</SelectItem>
                    <SelectItem value="staff">Staff</SelectItem>
                    <SelectItem value="member">Member</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Button
                type="submit"
                className="w-full sm:w-auto"
                disabled={busy || email.trim() === ""}
              >
                {busy ? "Sending…" : "Send invitation"}
              </Button>
            </FieldGroup>
            <FieldDescription>
              Pending invitations can&apos;t be listed yet — there is no
              endpoint for that, so sent invites aren&apos;t shown here.
              Invitations expire after 7 days.
            </FieldDescription>
          </form>
        </FieldGroup>
      </CardContent>
    </Card>
  );
}
