import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useState } from "react";
import { toast } from "sonner";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { initialsOf, plural } from "@/components/admin/shared/format";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { parseSelectValue } from "@/components/admin/shared/select-utils";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";

type Member = FunctionReturnType<
  typeof api.identity.memberships.listMembers
>[number];

type MemberRole = Member["role"];

const ROLE_OPTIONS: ReadonlyArray<{
  value: MemberRole;
  label: string;
  variant: "default" | "secondary" | "outline";
}> = [
  { value: "owner", label: "Owner", variant: "default" },
  { value: "admin", label: "Admin", variant: "default" },
  { value: "staff", label: "Staff", variant: "secondary" },
  { value: "member", label: "Member", variant: "outline" },
];

const MEMBER_ROLE_VALUES: ReadonlyArray<MemberRole> = ROLE_OPTIONS.map(
  (option) => option.value,
);

function roleOption(role: MemberRole) {
  return ROLE_OPTIONS.find((option) => option.value === role);
}

function roleLabel(role: MemberRole): string {
  return roleOption(role)?.label ?? role;
}

function statusLabel(status: Member["status"]): string {
  return status === "active" ? "Active" : "Suspended";
}

function RolePill({ role }: { role: MemberRole }) {
  const option = roleOption(role);
  return (
    <Badge variant={option?.variant ?? "outline"}>
      {option?.label ?? role}
    </Badge>
  );
}

function MemberStatusPill({ status }: { status: Member["status"] }) {
  return status === "active" ? (
    <Badge variant="outline">Active</Badge>
  ) : (
    <Badge variant="destructive">Suspended</Badge>
  );
}

function MemberAvatar({ member }: { member: Member }) {
  return (
    <Avatar size="sm">
      {member.profilePicUrl ? (
        <AvatarImage src={member.profilePicUrl} alt="" />
      ) : null}
      <AvatarFallback>{initialsOf(member.name)}</AvatarFallback>
    </Avatar>
  );
}

type MemberCapabilities = {
  canManageRoles: boolean;
  canSuspend: boolean;
  canUnsuspend: boolean;
};

type MemberActionHandlers = {
  onUpdateRole: (member: Member) => void;
  onSuspend: (member: Member) => void;
  onRemove: (member: Member) => void;
};

type MemberRowActions = MemberCapabilities &
  MemberActionHandlers & {
    onSelect: (member: Member) => void;
  };

function canToggleSuspend(
  member: Member,
  capabilities: MemberCapabilities,
): boolean {
  return member.status === "active"
    ? capabilities.canSuspend
    : capabilities.canUnsuspend;
}

function hasMemberActions(
  member: Member,
  capabilities: MemberCapabilities,
): boolean {
  return capabilities.canManageRoles || canToggleSuspend(member, capabilities);
}

function MemberActions({
  member,
  busy,
  actions,
  showEmpty = false,
}: {
  member: Member;
  busy: boolean;
  actions: MemberCapabilities & MemberActionHandlers;
  showEmpty?: boolean;
}) {
  if (!hasMemberActions(member, actions)) {
    return showEmpty ? (
      <span className="text-sm text-muted-foreground">—</span>
    ) : null;
  }
  const { canManageRoles, onUpdateRole, onSuspend, onRemove } = actions;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canManageRoles ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => onUpdateRole(member)}
        >
          Update role
        </Button>
      ) : null}
      {canToggleSuspend(member, actions) ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => onSuspend(member)}
        >
          {member.status === "active" ? "Suspend" : "Unsuspend"}
        </Button>
      ) : null}
      {canManageRoles ? (
        <Button
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => onRemove(member)}
        >
          Remove
        </Button>
      ) : null}
    </div>
  );
}

function MemberCard({
  member,
  busy,
  actions,
}: {
  member: Member;
  busy: boolean;
  actions: MemberRowActions;
}) {
  return (
    <li className="grid gap-3 rounded-xl border border-border p-3.5 transition-colors hover:bg-muted/50">
      <button
        type="button"
        aria-haspopup="dialog"
        className="flex cursor-pointer items-start gap-3 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => actions.onSelect(member)}
      >
        <MemberAvatar member={member} />
        <span className="grid min-w-0 flex-1">
          <span className="font-medium wrap-break-word">{member.name}</span>
          <span className="text-xs break-all text-muted-foreground">
            {member.email ?? "Email hidden for your role"}
          </span>
        </span>
      </button>
      <div className="flex flex-wrap items-center gap-1.5">
        <RolePill role={member.role} />
        <MemberStatusPill status={member.status} />
      </div>
      <MemberActions member={member} busy={busy} actions={actions} showEmpty />
    </li>
  );
}

function MemberTableRow({
  member,
  busy,
  actions,
}: {
  member: Member;
  busy: boolean;
  actions: MemberRowActions;
}) {
  return (
    <tr className="border-b border-border transition-colors last:border-b-0 hover:bg-muted/50">
      <td className="py-3 pr-4">
        <button
          type="button"
          aria-haspopup="dialog"
          className="flex cursor-pointer items-center gap-3 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          onClick={() => actions.onSelect(member)}
        >
          <MemberAvatar member={member} />
          <span className="grid min-w-0">
            <span className="font-medium wrap-break-word">{member.name}</span>
            <span className="text-xs break-all text-muted-foreground">
              {member.email ?? "Email hidden for your role"}
            </span>
          </span>
        </button>
      </td>
      <td className="py-3 pr-4">
        <RolePill role={member.role} />
      </td>
      <td className="py-3 pr-4">
        <MemberStatusPill status={member.status} />
      </td>
      <td className="py-3">
        <MemberActions
          member={member}
          busy={busy}
          actions={actions}
          showEmpty
        />
      </td>
    </tr>
  );
}

function MemberDetailSheet({
  member,
  busy,
  actions,
  onOpenChange,
}: {
  member: Member | null;
  busy: boolean;
  actions: MemberRowActions;
  onOpenChange: (open: boolean) => void;
}) {
  const hasActions = member !== null && hasMemberActions(member, actions);
  return (
    <Sheet open={member !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" wide>
        <SheetHeader>
          <SheetTitle>{member?.name}</SheetTitle>
          <SheetDescription>
            {member?.email ?? "Email hidden for your role"}
          </SheetDescription>
        </SheetHeader>
        {member ? (
          <div className="min-h-0 flex-1">
            <ScrollArea>
              <div className="grid gap-6 px-6 pb-6">
                <div className="flex items-center gap-3">
                  <MemberAvatar member={member} />
                  <div className="flex flex-wrap items-center gap-1.5">
                    <RolePill role={member.role} />
                    <MemberStatusPill status={member.status} />
                  </div>
                </div>
                <dl className="grid gap-3">
                  <DetailItem label="Name" value={member.name} />
                  <DetailItem
                    label="Email"
                    value={
                      <span className="break-all">
                        {member.email ?? "Email hidden for your role"}
                      </span>
                    }
                  />
                  <DetailItem label="Role" value={roleLabel(member.role)} />
                  <DetailItem
                    label="Status"
                    value={statusLabel(member.status)}
                  />
                </dl>
                {hasActions ? (
                  <div className="grid gap-2">
                    <h3 className="text-sm font-semibold">Actions</h3>
                    <MemberActions
                      member={member}
                      busy={busy}
                      actions={actions}
                    />
                  </div>
                ) : null}
              </div>
            </ScrollArea>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

export function MembersTable() {
  const membersQuery = useQuery(
    convexQuery(api.identity.memberships.listMembers, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const canManageRoles = viewerHasRole(profileQuery.data, ["owner", "admin"]);
  const canSuspend = viewerHasRole(profileQuery.data, ["owner"]);
  const canUnsuspend = canManageRoles;
  const updateMemberRole = useMutation(
    api.identity.memberships.updateMemberRole,
  );
  const suspendMember = useMutation(api.identity.memberships.suspendMember);
  const unsuspendMember = useMutation(api.identity.memberships.unsuspendMember);
  const removeMember = useMutation(api.identity.memberships.removeMember);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [roleTarget, setRoleTarget] = useState<Member | null>(null);
  const [roleValue, setRoleValue] = useState<MemberRole>("member");
  const [suspendTarget, setSuspendTarget] = useState<Member | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Member | null>(null);
  const [selectedMember, setSelectedMember] = useState<Member | null>(null);

  const members: Array<Member> = membersQuery.data ?? [];
  const suspendedCount = members.filter((m) => m.status === "suspended").length;

  const openRoleDialog = (member: Member) => {
    setRoleTarget(member);
    setRoleValue(member.role);
  };

  const handleRoleSave = async () => {
    if (!roleTarget) return;
    setBusyId(roleTarget.membershipId);
    try {
      await updateMemberRole({
        membershipId: roleTarget.membershipId,
        role: roleValue,
      });
      toast.success(`Role updated for ${roleTarget.name}`);
      setRoleTarget(null);
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleSuspendToggle = async (member: Member) => {
    setBusyId(member.membershipId);
    try {
      if (member.status === "active") {
        await suspendMember({ membershipId: member.membershipId });
        toast.success(`${member.name} suspended`);
      } else {
        await unsuspendMember({ membershipId: member.membershipId });
        toast.success(`${member.name} unsuspended`);
      }
      setSuspendTarget(null);
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (member: Member) => {
    setBusyId(member.membershipId);
    try {
      await removeMember({ membershipId: member.membershipId });
      toast.success(`${member.name} removed from the organization`);
      setRemoveTarget(null);
    } catch (err) {
      toast.error(cleanErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const capabilities: MemberCapabilities = {
    canManageRoles,
    canSuspend,
    canUnsuspend,
  };
  const rowActions: MemberRowActions = {
    ...capabilities,
    onSelect: setSelectedMember,
    onUpdateRole: openRoleDialog,
    onSuspend: setSuspendTarget,
    onRemove: setRemoveTarget,
  };
  const sheetActions: MemberRowActions = {
    ...capabilities,
    onSelect: setSelectedMember,
    onUpdateRole: (member) => {
      setSelectedMember(null);
      openRoleDialog(member);
    },
    onSuspend: (member) => {
      setSelectedMember(null);
      setSuspendTarget(member);
    },
    onRemove: (member) => {
      setSelectedMember(null);
      setRemoveTarget(member);
    },
  };

  return (
    <Card>
      <CardHeader>
        <h2 className="text-lg font-semibold tracking-tight">Members</h2>
        <CardDescription>
          {membersQuery.isPending
            ? "Loading members…"
            : `${plural(members.length, "member")}${
                suspendedCount > 0 ? ` · ${suspendedCount} suspended` : ""
              }`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {membersQuery.isPending ? (
          <div className="grid gap-3">
            <Skeleton className="h-14 w-full rounded-xl" />
            <Skeleton className="h-14 w-full rounded-xl" />
            <Skeleton className="h-14 w-full rounded-xl" />
          </div>
        ) : membersQuery.isError ? (
          <ErrorState
            title="Couldn’t load members"
            message={cleanErrorMessage(membersQuery.error)}
            onRetry={() => void membersQuery.refetch()}
          />
        ) : members.length === 0 ? (
          <EmptyState
            titleAs="h3"
            title="No members yet"
            description="Invite someone below to get started."
            className="py-8"
          />
        ) : (
          <>
            {/* Mobile: stacked member cards */}
            <ul className="grid gap-2.5 md:hidden">
              {members.map((member) => (
                <MemberCard
                  key={member.membershipId}
                  member={member}
                  busy={busyId === member.membershipId}
                  actions={rowActions}
                />
              ))}
            </ul>

            {/* Desktop: table */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-sm">
                <caption className="sr-only">
                  Organization members, their roles, status, and actions
                </caption>
                <thead>
                  <tr className="border-b border-border text-left">
                    <th
                      scope="col"
                      className="pr-4 pb-3 text-xs font-semibold text-muted-foreground"
                    >
                      Member
                    </th>
                    <th
                      scope="col"
                      className="pr-4 pb-3 text-xs font-semibold text-muted-foreground"
                    >
                      Role
                    </th>
                    <th
                      scope="col"
                      className="pr-4 pb-3 text-xs font-semibold text-muted-foreground"
                    >
                      Status
                    </th>
                    <th
                      scope="col"
                      className="pb-3 text-xs font-semibold text-muted-foreground"
                    >
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((member) => (
                    <MemberTableRow
                      key={member.membershipId}
                      member={member}
                      busy={busyId === member.membershipId}
                      actions={rowActions}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardContent>

      <Dialog
        open={roleTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRoleTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Update role</DialogTitle>
            <DialogDescription>
              {roleTarget ? `Choose a new role for ${roleTarget.name}.` : null}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="member-role-select">Role</Label>
            <Select
              value={roleValue}
              onValueChange={(value) =>
                setRoleValue(
                  parseSelectValue(value, MEMBER_ROLE_VALUES, "member"),
                )
              }
            >
              <SelectTrigger id="member-role-select">
                <SelectValue placeholder="Pick a role" />
              </SelectTrigger>
              <SelectContent>
                {ROLE_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setRoleTarget(null)}
              disabled={busyId !== null}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                void handleRoleSave();
              }}
              disabled={
                busyId !== null ||
                roleTarget === null ||
                roleValue === roleTarget.role
              }
            >
              Save role
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={suspendTarget !== null}
        onOpenChange={(open) => {
          if (!open) setSuspendTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {suspendTarget?.status === "active"
                ? `Suspend ${suspendTarget.name}?`
                : `Unsuspend ${suspendTarget?.name}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {suspendTarget?.status === "active"
                ? "They will lose access to this organization until unsuspended. Booking and project history is kept."
                : "They will regain access to this organization right away."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyId !== null}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant={
                suspendTarget?.status === "active" ? "destructive" : "default"
              }
              disabled={busyId !== null || suspendTarget === null}
              onClick={() => {
                if (suspendTarget) void handleSuspendToggle(suspendTarget);
              }}
            >
              {suspendTarget?.status === "active" ? "Suspend" : "Unsuspend"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removeTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Their membership is deleted and they lose access to this
              organization immediately. This cannot be undone — invite them
              again if they return.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyId !== null}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busyId !== null || removeTarget === null}
              onClick={() => {
                if (removeTarget) void handleRemove(removeTarget);
              }}
            >
              Remove member
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <MemberDetailSheet
        member={selectedMember}
        busy={selectedMember !== null && busyId === selectedMember.membershipId}
        actions={sheetActions}
        onOpenChange={(open) => {
          if (!open) setSelectedMember(null);
        }}
      />
    </Card>
  );
}
