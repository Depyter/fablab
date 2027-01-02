import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useState } from "react";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { EnumSelect } from "@/components/admin/shared/form-controls";
import { plural } from "@/components/admin/shared/format";
import { viewerHasRole } from "@/components/admin/shared/permissions";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { UserAvatar } from "@/components/admin/shared/user-avatar";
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";

const membershipQueries = api.identity.queries;
const membershipMutations = api.identity.mutations;
type Member = FunctionReturnType<typeof membershipQueries.listMembers>[number];
type MemberRole = Member["role"];
type RoleOption = {
  value: MemberRole;
  label: string;
  variant: "default" | "secondary" | "outline";
};
const ROLE_OPTIONS: ReadonlyArray<RoleOption> = [
  { value: "owner", label: "Owner", variant: "default" },
  { value: "admin", label: "Admin", variant: "default" },
  { value: "staff", label: "Staff", variant: "secondary" },
  { value: "member", label: "Member", variant: "outline" },
];
const TABLE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["Member", "pr-4 pb-3 text-xs font-semibold text-muted-foreground"],
  ["Role", "pr-4 pb-3 text-xs font-semibold text-muted-foreground"],
  ["Status", "pr-4 pb-3 text-xs font-semibold text-muted-foreground"],
  ["Actions", "pb-3 text-xs font-semibold text-muted-foreground"],
];
function roleOption(role: MemberRole) {
  return ROLE_OPTIONS.find((option) => option.value === role);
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
type MemberIdentityProps = { member: Member; className: string };
type MemberRowProps = { member: Member; actions: MemberRowActions };
type MemberActionsProps = {
  member: Member;
  actions: MemberCapabilities & MemberActionHandlers;
  showEmpty?: boolean;
};
type MemberDetailSheetProps = {
  member: Member | null;
  actions: MemberRowActions;
  onOpenChange: (open: boolean) => void;
};
function MemberIdentity({ member, className }: MemberIdentityProps) {
  return (
    <>
      <UserAvatar name={member.name} src={member.profilePicUrl} size="sm" />
      <span className={className}>
        <span className="font-medium wrap-break-word">{member.name}</span>
        <span className="text-xs break-all text-muted-foreground">
          {member.email ?? "Email hidden for your role"}
        </span>
      </span>
    </>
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
  MemberActionHandlers & { onSelect: (member: Member) => void };
type MemberConfirmTarget = { kind: "suspend" | "remove"; member: Member };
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
  actions,
  showEmpty = false,
}: MemberActionsProps) {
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
          onClick={() => onUpdateRole(member)}
        >
          Update role
        </Button>
      ) : null}
      {canToggleSuspend(member, actions) ? (
        <Button size="sm" variant="outline" onClick={() => onSuspend(member)}>
          {member.status === "active" ? "Suspend" : "Unsuspend"}
        </Button>
      ) : null}
      {canManageRoles ? (
        <Button
          size="sm"
          variant="destructive"
          onClick={() => onRemove(member)}
        >
          Remove
        </Button>
      ) : null}
    </div>
  );
}
function MemberCard({ member, actions }: MemberRowProps) {
  return (
    <li className="grid gap-3 rounded-xl border border-border p-3.5 transition-colors hover:bg-muted/50">
      <button
        type="button"
        aria-haspopup="dialog"
        className="flex cursor-pointer items-start gap-3 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        onClick={() => actions.onSelect(member)}
      >
        <MemberIdentity member={member} className="grid min-w-0 flex-1" />
      </button>
      <div className="flex flex-wrap items-center gap-1.5">
        <RolePill role={member.role} />
        <MemberStatusPill status={member.status} />
      </div>
      <MemberActions member={member} actions={actions} showEmpty />
    </li>
  );
}
function MemberTableRow({ member, actions }: MemberRowProps) {
  return (
    <tr className="border-b border-border transition-colors last:border-b-0 hover:bg-muted/50">
      <td className="py-3 pr-4">
        <button
          type="button"
          aria-haspopup="dialog"
          className="flex cursor-pointer items-center gap-3 rounded-lg text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          onClick={() => actions.onSelect(member)}
        >
          <MemberIdentity member={member} className="grid min-w-0" />
        </button>
      </td>
      <td className="py-3 pr-4">
        <RolePill role={member.role} />
      </td>
      <td className="py-3 pr-4">
        <MemberStatusPill status={member.status} />
      </td>
      <td className="py-3">
        <MemberActions member={member} actions={actions} showEmpty />
      </td>
    </tr>
  );
}
function MemberDetailSheet({
  member,
  actions,
  onOpenChange,
}: MemberDetailSheetProps) {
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
                  <UserAvatar
                    name={member.name}
                    src={member.profilePicUrl}
                    size="sm"
                  />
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
                  <DetailItem
                    label="Role"
                    value={roleOption(member.role)?.label ?? member.role}
                  />
                  <DetailItem
                    label="Status"
                    value={member.status === "active" ? "Active" : "Suspended"}
                  />
                </dl>
                {hasActions ? (
                  <div className="grid gap-2">
                    <h3 className="text-sm font-semibold">Actions</h3>
                    <MemberActions member={member} actions={actions} />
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
  const membersQuery = useQuery(convexQuery(membershipQueries.listMembers, {}));
  const profileQuery = useQuery(
    convexQuery(api.identity.queries.getMyProfile, {}),
  );
  const canManageRoles = viewerHasRole(profileQuery.data, ["owner", "admin"]);
  const canSuspend = viewerHasRole(profileQuery.data, ["owner"]);
  const canUnsuspend = canManageRoles;
  const updateMemberRole = useMutation(membershipMutations.updateMemberRole);
  const suspendMember = useMutation(membershipMutations.suspendMember);
  const unsuspendMember = useMutation(membershipMutations.unsuspendMember);
  const removeMember = useMutation(membershipMutations.removeMember);
  const { pending: rolePending, run: runRoleSave } = useAdminAction();
  const [roleTarget, setRoleTarget] = useState<Member | null>(null);
  const [roleValue, setRoleValue] = useState<MemberRole>("member");
  const [confirmTarget, setConfirmTarget] =
    useState<MemberConfirmTarget | null>(null);
  const [selectedMember, setSelectedMember] = useState<Member | null>(null);
  const members: Array<Member> = membersQuery.data ?? [];
  const suspendedCount = members.filter((m) => m.status === "suspended").length;
  const memberSummary = membersQuery.isPending
    ? "Loading members…"
    : `${plural(members.length, "member")}${suspendedCount > 0 ? ` · ${suspendedCount} suspended` : ""}`;
  const openRoleDialog = (member: Member) => {
    setRoleTarget(member);
    setRoleValue(member.role);
  };
  const handleRoleSave = async () => {
    if (!roleTarget) return;
    await runRoleSave(
      () =>
        updateMemberRole({
          membershipId: roleTarget.membershipId,
          role: roleValue,
        }),
      {
        successMessage: `Role updated for ${roleTarget.name}`,
        onSuccess: () => setRoleTarget(null),
      },
    );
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
    onSuspend: (member) => setConfirmTarget({ kind: "suspend", member }),
    onRemove: (member) => setConfirmTarget({ kind: "remove", member }),
  };
  const inSheet = (handler: (member: Member) => void) => (member: Member) => {
    setSelectedMember(null);
    handler(member);
  };
  const sheetActions: MemberRowActions = {
    ...rowActions,
    onUpdateRole: inSheet(openRoleDialog),
    onSuspend: inSheet(rowActions.onSuspend),
    onRemove: inSheet(rowActions.onRemove),
  };
  const confirmMember = confirmTarget?.member;
  const isRemove = confirmTarget?.kind === "remove";
  const isSuspending =
    confirmTarget?.kind === "suspend" && confirmMember?.status === "active";
  const confirmAction = isRemove
    ? "Remove member"
    : isSuspending
      ? "Suspend"
      : "Unsuspend";
  const confirmTitle = `${isRemove ? "Remove" : isSuspending ? "Suspend" : "Unsuspend"} ${confirmMember?.name ?? ""}?`;
  const confirmDescription = isRemove
    ? "Their membership is deleted and they lose access to this organization immediately. This cannot be undone — invite them again if they return."
    : isSuspending
      ? "They will lose access to this organization until unsuspended. Booking and project history is kept."
      : "They will regain access to this organization right away.";
  const confirmSuccess = confirmMember
    ? `${confirmMember.name} ${isRemove ? "removed from the organization" : isSuspending ? "suspended" : "unsuspended"}`
    : undefined;
  return (
    <Card>
      <CardHeader>
        <h2 className="text-lg font-semibold tracking-tight">Members</h2>
        <CardDescription>{memberSummary}</CardDescription>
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
                    {TABLE_COLUMNS.map(([label, className]) => (
                      <th key={label} scope="col" className={className}>
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {members.map((member) => (
                    <MemberTableRow
                      key={member.membershipId}
                      member={member}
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
            <EnumSelect
              id="member-role-select"
              value={roleValue}
              onValueChange={setRoleValue}
              options={ROLE_OPTIONS}
              fallback="member"
              placeholder="Pick a role"
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setRoleTarget(null)}
              disabled={rolePending}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                void handleRoleSave();
              }}
              disabled={
                rolePending ||
                roleTarget === null ||
                roleValue === roleTarget.role
              }
            >
              Save role
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmActionDialog
        open={confirmTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmTarget(null);
        }}
        title={confirmTitle}
        description={confirmDescription}
        confirmLabel={confirmAction}
        pendingLabel={confirmAction}
        variant={isRemove || isSuspending ? "destructive" : "default"}
        successMessage={confirmSuccess}
        onConfirm={async () => {
          if (!confirmTarget) return;
          const { member } = confirmTarget;
          if (isRemove) {
            await removeMember({ membershipId: member.membershipId });
          } else if (isSuspending) {
            await suspendMember({ membershipId: member.membershipId });
          } else {
            await unsuspendMember({ membershipId: member.membershipId });
          }
        }}
      />
      <MemberDetailSheet
        member={selectedMember}
        actions={sheetActions}
        onOpenChange={(open) => {
          if (!open) setSelectedMember(null);
        }}
      />
    </Card>
  );
}
