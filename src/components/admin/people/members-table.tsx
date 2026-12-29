import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage as errorMessage } from "@/components/admin/shared/errors";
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

type MemberRole = "owner" | "admin" | "staff" | "member";

type Member = {
  membershipId: Id<"memberships">;
  userProfileId: Id<"userProfile">;
  name: string;
  email: string | null;
  role: MemberRole;
  status: "active" | "suspended";
  profilePicUrl: string | null;
};

const ROLE_OPTIONS: Array<{ value: MemberRole; label: string }> = [
  { value: "owner", label: "Owner" },
  { value: "admin", label: "Admin" },
  { value: "staff", label: "Staff" },
  { value: "member", label: "Member" },
];

function RolePill({ role }: { role: MemberRole }) {
  const variant =
    role === "owner"
      ? "default"
      : role === "admin"
        ? "default"
        : role === "staff"
          ? "secondary"
          : "outline";
  const label = ROLE_OPTIONS.find((o) => o.value === role)?.label ?? role;
  return <Badge variant={variant}>{label}</Badge>;
}

function StatusPill({ status }: { status: Member["status"] }) {
  return status === "active" ? (
    <Badge variant="outline">Active</Badge>
  ) : (
    <Badge variant="destructive">Suspended</Badge>
  );
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0] ?? "?").slice(0, 2).toUpperCase();
  return `${(parts[0] ?? "")[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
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

export function MembersTable() {
  const membersQuery = useQuery(
    convexQuery(api.identity.memberships.listMembers, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const viewerOrgRole = profileQuery.data?.orgRole ?? null;
  const viewerIsPlatformAdmin = (profileQuery.data?.privileges ?? []).includes(
    "platform.admin",
  );
  const canView = (roles: Array<string>): boolean =>
    viewerIsPlatformAdmin || roles.includes(viewerOrgRole ?? "");
  const canManageRoles = canView(["owner", "admin"]);
  const canSuspend = viewerIsPlatformAdmin || viewerOrgRole === "owner";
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
      toast.error(errorMessage(err));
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
      toast.error(errorMessage(err));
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
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const renderActions = (member: Member) => {
    const busy = busyId === member.membershipId;
    const hasActions = canManageRoles || canSuspend || canUnsuspend;
    if (!hasActions) {
      return <span className="text-sm text-muted-foreground">—</span>;
    }
    return (
      <div className="flex flex-wrap items-center gap-2">
        {canManageRoles ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              openRoleDialog(member);
            }}
          >
            Update role
          </Button>
        ) : null}
        {member.status === "active" ? (
          canSuspend ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
                setSuspendTarget(member);
              }}
            >
              Suspend
            </Button>
          ) : null
        ) : canUnsuspend ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              setSuspendTarget(member);
            }}
          >
            Unsuspend
          </Button>
        ) : null}
        {canManageRoles ? (
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              setRemoveTarget(member);
            }}
          >
            Remove
          </Button>
        ) : null}
      </div>
    );
  };

  return (
    <Card>
      <CardHeader>
        <h2 className="text-lg font-semibold tracking-tight">Members</h2>
        <CardDescription>
          {membersQuery.isPending
            ? "Loading members…"
            : `${members.length} member${members.length === 1 ? "" : "s"}${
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
            message={errorMessage(membersQuery.error)}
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
                // biome-ignore lint/a11y/useKeyWithClickEvents: Card click is a pointer enhancement; the member name <button> below is the keyboard path.
                <li
                  key={member.membershipId}
                  className="grid cursor-pointer gap-3 rounded-xl border border-border p-3.5 transition-colors hover:bg-muted/50"
                  onClick={() => setSelectedMember(member)}
                >
                  <div className="flex items-start gap-3">
                    <MemberAvatar member={member} />
                    <div className="grid min-w-0 flex-1">
                      <button
                        type="button"
                        aria-haspopup="dialog"
                        className="text-left font-medium wrap-break-word"
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelectedMember(member);
                        }}
                      >
                        {member.name}
                      </button>
                      <span className="text-xs break-all text-muted-foreground">
                        {member.email ?? "Email hidden for your role"}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <RolePill role={member.role} />
                    <StatusPill status={member.status} />
                  </div>
                  {renderActions(member)}
                </li>
              ))}
            </ul>

            {/* Desktop: table */}
            <div className="hidden md:block">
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
                    <tr
                      key={member.membershipId}
                      className="cursor-pointer border-b border-border transition-colors last:border-b-0 hover:bg-muted/50"
                      onClick={() => setSelectedMember(member)}
                    >
                      <td className="py-3 pr-4">
                        <div className="flex items-center gap-3">
                          <MemberAvatar member={member} />
                          <div className="grid min-w-0">
                            <button
                              type="button"
                              aria-haspopup="dialog"
                              className="text-left font-medium wrap-break-word"
                              onClick={(event) => {
                                event.stopPropagation();
                                setSelectedMember(member);
                              }}
                            >
                              {member.name}
                            </button>
                            <span className="text-xs break-all text-muted-foreground">
                              {member.email ?? "Email hidden for your role"}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 pr-4">
                        <RolePill role={member.role} />
                      </td>
                      <td className="py-3 pr-4">
                        <StatusPill status={member.status} />
                      </td>
                      <td className="py-3">{renderActions(member)}</td>
                    </tr>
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
              onValueChange={(value) => setRoleValue(value as MemberRole)}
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

      <Sheet
        open={selectedMember !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedMember(null);
        }}
      >
        <SheetContent side="right" wide>
          <SheetHeader>
            <SheetTitle>{selectedMember?.name}</SheetTitle>
            <SheetDescription>
              {selectedMember?.email ?? "Email hidden for your role"}
            </SheetDescription>
          </SheetHeader>
          {selectedMember ? (
            <div className="min-h-0 flex-1">
              <ScrollArea>
                <div className="grid gap-6 px-6 pb-6">
                  <div className="flex items-center gap-3">
                    <MemberAvatar member={selectedMember} />
                    <div className="flex flex-wrap items-center gap-1.5">
                      <RolePill role={selectedMember.role} />
                      <StatusPill status={selectedMember.status} />
                    </div>
                  </div>
                  <dl className="grid gap-3">
                    <div className="grid gap-1">
                      <dt className="text-xs text-muted-foreground">Name</dt>
                      <dd className="wrap-break-word">{selectedMember.name}</dd>
                    </div>
                    <div className="grid gap-1">
                      <dt className="text-xs text-muted-foreground">Email</dt>
                      <dd className="break-all">
                        {selectedMember.email ?? "Email hidden for your role"}
                      </dd>
                    </div>
                    <div className="grid gap-1">
                      <dt className="text-xs text-muted-foreground">Role</dt>
                      <dd>
                        {ROLE_OPTIONS.find(
                          (option) => option.value === selectedMember.role,
                        )?.label ?? selectedMember.role}
                      </dd>
                    </div>
                    <div className="grid gap-1">
                      <dt className="text-xs text-muted-foreground">Status</dt>
                      <dd>
                        {selectedMember.status === "active"
                          ? "Active"
                          : "Suspended"}
                      </dd>
                    </div>
                  </dl>
                  {canManageRoles || canSuspend || canUnsuspend ? (
                    <div className="grid gap-2">
                      <h3 className="text-sm font-semibold">Actions</h3>
                      <div className="flex flex-wrap items-center gap-2">
                        {canManageRoles ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busyId === selectedMember.membershipId}
                            onClick={() => {
                              const member = selectedMember;
                              setSelectedMember(null);
                              openRoleDialog(member);
                            }}
                          >
                            Update role
                          </Button>
                        ) : null}
                        {selectedMember.status === "active" ? (
                          canSuspend ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busyId === selectedMember.membershipId}
                              onClick={() => {
                                const member = selectedMember;
                                setSelectedMember(null);
                                setSuspendTarget(member);
                              }}
                            >
                              Suspend
                            </Button>
                          ) : null
                        ) : canUnsuspend ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busyId === selectedMember.membershipId}
                            onClick={() => {
                              const member = selectedMember;
                              setSelectedMember(null);
                              setSuspendTarget(member);
                            }}
                          >
                            Unsuspend
                          </Button>
                        ) : null}
                        {canManageRoles ? (
                          <Button
                            size="sm"
                            variant="destructive"
                            disabled={busyId === selectedMember.membershipId}
                            onClick={() => {
                              const member = selectedMember;
                              setSelectedMember(null);
                              setRemoveTarget(member);
                            }}
                          >
                            Remove
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </div>
              </ScrollArea>
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
    </Card>
  );
}
