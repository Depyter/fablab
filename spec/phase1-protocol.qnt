// Phase 1 protocol -- Quint specification (small finite instance)
// =================================================================
// Sources modeled (branch rebuild/backend-v2):
//   convex/identity/organizations.ts  createOrganization (privilege-gated),
//                                     updateOrganization (owner/admin policy),
//                                     archiveOrganization (owner-only policy +
//                                     expire pending invitations)
//   convex/identity/memberships.ts    inviteMember, acceptInvitation,
//                                     revokeInvitation, updateMemberRole
//                                     (last-owner guard), removeMember
//                                     (last-owner guard), suspendMember /
//                                     unsuspendMember, platform-admin overrides
//   convex/identity/profiles.ts       requestBanUser (self-ban + last
//                                     platform-admin guards), requestUnbanUser
//   convex/lib/authz.ts               loadActor gate: active profile,
//                                     profile not suspended, org not
//                                     archived, active membership
//   shared/policy.ts                  evaluatePolicy subset used by the
//                                     org/member actions above
//
// Finite instance: 3 users (0,1,2); ONE organization (slug uniqueness on a
// single tracked org is modeled as orgStatus "none"/"active"/"archived").
// Fixed privileges: users 0 and 1 are platform admins (user 1 holds only
// "platform.admin", which hasPlatformPrivilege treats as implying
// "org.create"), user 2 has no privileges.
//
// Platform-admin override modeling: in organizations.ts update/archive and
// memberships.ts invite still call requirePolicy (no platform.admin bypass).
// updateMemberRole and removeMember bypass requirePolicy when the actor is a
// platform admin; suspendMember/unsuspendMember authorize a platform admin
// directly. Every org-scoped action still requires orgActorActive (an active
// membership in the active org), so a platform admin acting with a plain
// "member" org role can still update/remove members (subject to last-owner
// guards) but cannot invite/update/archive the org without the right org role.
// This is modeled in the action guards below.
//
// Simplifications (deliberate):
//  1. Emails are user ids: an invitation slot is per participant and
//     acceptInvitation's email-match check is implicit in the slot.
//     -- org creation enforces privilege + active account + slug not taken
//     (single org: create only when orgStatus == "none").
//  2. One invitation slot per participant (the code's inviteMember rejects
//     a duplicate pending, unexpired invitation for the same org+email, so
//     at most one live pending invitation exists). Statuses modeled:
//     "none", "pending", "accepted", "revoked", "expired".
//     -- revokeInvitation patches a pending invitation to "revoked" (owner/
//     admin policy); a pending expired invitation can still be revoked
//     because the code checks only status == "pending".
//     -- archiveOrganization persists "expired" on every pending invitation
//     in the same transaction; modeled as a status rewrite for pending slots.
//     -- acceptInvitation's lazy expiry currently throws without persisting
//     status "expired" (Convex rolls back the failed mutation), so time
//     passing is modeled by the boolean `invExpired` (set by
//     tickInviteExpiry); accept is DISABLED when it is true (throws = no
//     state change), and inviteMember's re-invite guard
//     (`pending && expiresAt > now`) maps to
//     `not(pending and not invExpired)`.
//  3. Time and temporary bans: banExpiresAt expiry (helper.ts
//     isSuspendedProfile lifts it logically) is omitted; bans are
//     permanent in this model. Better Auth onUpdate/onDelete triggers
//     (syncProfileFromAuthUpdate / suspendProfileOnAuthDelete) are
//     external authority and omitted: they can suspend any profile without
//     the last-admin guard, which is a stated trust boundary.
//  4. Privileges and profile existence are immutable after init (no
//     endpoint grants platform.admin or deletes profiles). The membership
//     roster is the state; `auditEvents`, memberships listing email
//     visibility, and the Level 1 policy matrix for booking/chat/catalog
//     actions are out of scope (covered by shared/policy.test.ts's
//     900-combination exhaustive check). updateOrganization models the
//     name and timezone validation over finite valid input domains; org
//     profile fields are abstracted (the guarded update is a stuttering
//     validation gate because field values do not affect the lifecycle/
//     membership/invitation invariants), slug is immutable after
//     createOrganization (no update endpoint), and currency/description/
//     websiteUrl validation are pure field validation omitted from state.
//  5. Re-suspending an already-suspended member and banning an
//     already-suspended profile are no-ops in state and disabled here;
//     updateMemberRole to the current role is an early return in the code
//     and disabled here.
//  6. Every action assigns every state variable explicitly: Quint 0.35
//     requires a uniform update set across `any` branches.

module phase1_protocol {
  // ----- finite instance parameters -------------------------------------
  pure val Participants = Set(0, 1, 2)
  pure val PlatformAdmins = Set(0, 1)
  pure val InvitableRoles = Set("admin", "staff", "member")
  pure val AllRoles = Set("owner", "admin", "staff", "member")
  pure val OrgNames = Set("FabLab", "Makerspace")
  pure val OrgTimeZones = Set("Asia/Manila", "UTC")

  // ----- state ------------------------------------------------------------
  // organizations.status (single tracked org; "none" = not yet created)
  var orgStatus: str
  // userProfile.accountStatus (mirrored Better Auth ban state)
  var accountStatus: int -> str
  // memberships rows per participant
  var memberStatus: int -> str
  var memberRole: int -> str
  // invitations slot per invited participant (see simplification 2)
  var invStatus: int -> str
  var invRole: int -> str
  var invExpired: int -> bool

  // ----- pure helpers -------------------------------------------------------
  pure def isPlatformAdmin(u: int): bool = PlatformAdmins.contains(u)

  // shared/policy.ts hasPlatformPrivilege: platform.admin implies every
  // privilege, so both platform admins pass the org.create gate.
  pure def hasOrgCreatePrivilege(u: int): bool = isPlatformAdmin(u)

  // shared/policy.ts evaluatePolicy subset used by the modeled actions.
  pure def policyAllows(role: str, act: str): bool =
    if (act == "member.invite" or act == "member.role" or act == "member.remove" or act == "org.update")
      role == "owner" or role == "admin"
    else if (act == "org.archive")
      role == "owner"
    else if (act == "org.read")
      role == "owner" or role == "admin" or role == "staff" or role == "member"
    else
      false

  // authz.ts countMembersWithRole: active memberships only
  pure def activeOwnerCount(mStatus: int -> str, mRole: int -> str): int =
    Participants.fold(0, (acc, u) =>
      if (mStatus.get(u) == "active" and mRole.get(u) == "owner") acc + 1 else acc)

  // profiles.ts requestBanUser: platform admins whose account is not suspended
  pure def activePlatformAdminCount(accStatus: int -> str): int =
    Participants.fold(0, (acc, u) =>
      if (isPlatformAdmin(u) and accStatus.get(u) != "suspended") acc + 1 else acc)

  // authz.ts loadActor gate for org-scoped calls: active profile, org not
  // archived, active membership. (Suspended profile is caught by accountStatus.)
  pure def orgActorActive(a: int, oStatus: str, accStatus: int -> str, mStatus: int -> str): bool =
    oStatus == "active" and accStatus.get(a) == "active" and mStatus.get(a) == "active"

  // Archive expiry rewrite: every pending invitation becomes "expired".
  pure def expirePendingInvitations(statuses: int -> str): int -> str =
    Participants.fold(statuses, (acc, u) =>
      if (acc.get(u) == "pending") acc.set(u, "expired") else acc)

  // ----- initialization -----------------------------------------------------
  action init = all {
    orgStatus' = "none",
    accountStatus' = Participants.mapBy(_ => "active"),
    memberStatus' = Participants.mapBy(_ => "none"),
    memberRole' = Participants.mapBy(_ => "none"),
    invStatus' = Participants.mapBy(_ => "none"),
    invRole' = Participants.mapBy(_ => "none"),
    invExpired' = Participants.mapBy(_ => false),
  }

  // ----- organizations -------------------------------------------------------
  // createOrganization: authz wrapper only (no orgId arg -> profile active),
  // org.create privilege required, slug free (single org tracked). Defaults
  // are modeled as name "FabLab", timezone "Asia/Manila".
  action createOrganization(a: int): bool = all {
    accountStatus.get(a) == "active",
    hasOrgCreatePrivilege(a),
    orgStatus == "none",
    orgStatus' = "active",
    memberStatus' = memberStatus.set(a, "active"),
    memberRole' = memberRole.set(a, "owner"),
    accountStatus' = accountStatus,
    invStatus' = invStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // updateOrganization: policy org.update (owner/admin, no platform-admin
  // bypass) and field-validation gates (name non-empty/valid, timezone valid)
  // while org is active. The finite protocol state tracks lifecycle,
  // membership and invitations; org profile field values are validation-only
  // state whose write does not affect those invariants, so the update is
  // modeled as a guarded stutter (still explores unauthorized/invalid inputs
  // as disabled and keeps TLC's state space feasible).
  action updateOrganization(a: int, newName: str, newTimeZone: str): bool = all {
    orgActorActive(a, orgStatus, accountStatus, memberStatus),
    policyAllows(memberRole.get(a), "org.update"),
    OrgNames.contains(newName),
    OrgTimeZones.contains(newTimeZone),
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    memberStatus' = memberStatus,
    memberRole' = memberRole,
    invStatus' = invStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // archiveOrganization: policy org.archive (owner only); archived orgs
  // are frozen afterwards because loadActor rejects them. Pending
  // invitations are expired in the same transaction (organizations.ts).
  action archiveOrganization(a: int): bool = all {
    orgActorActive(a, orgStatus, accountStatus, memberStatus),
    policyAllows(memberRole.get(a), "org.archive"),
    orgStatus' = "archived",
    accountStatus' = accountStatus,
    memberStatus' = memberStatus,
    memberRole' = memberRole,
    invStatus' = expirePendingInvitations(invStatus),
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // ----- invitations -----------------------------------------------------------
  // inviteMember: policy member.invite (owner/admin), target not already a
  // member, no duplicate live pending invitation, role from {admin,staff,member}.
  action inviteMember(a: int, t: int, r: str): bool = all {
    orgActorActive(a, orgStatus, accountStatus, memberStatus),
    policyAllows(memberRole.get(a), "member.invite"),
    r.in(InvitableRoles),
    memberStatus.get(t) == "none",
    not (invStatus.get(t) == "pending" and not(invExpired.get(t))),
    invStatus' = invStatus.set(t, "pending"),
    invRole' = invRole.set(t, r),
    invExpired' = invExpired.set(t, false),
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    memberStatus' = memberStatus,
    memberRole' = memberRole,
  }

  // acceptInvitation: authz wrapper profile-active gate; invitation pending
  // and not expired (revoked/expired/expired-by-tick -> throws/no state
  // change); org must be active; email match implicit; existing membership
  // returns alreadyMember.
  action acceptInvitation(a: int): bool = all {
    accountStatus.get(a) == "active",
    invStatus.get(a) == "pending",
    not(invExpired.get(a)),
    orgStatus == "active",
    invStatus' = invStatus.set(a, "accepted"),
    memberStatus' = if (memberStatus.get(a) == "none") memberStatus.set(a, "active") else memberStatus,
    memberRole' = if (memberStatus.get(a) == "none") memberRole.set(a, invRole.get(a)) else memberRole,
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // revokeInvitation: policy member.invite (owner/admin), org active, target
  // invitation pending; patches status "revoked" (even if time-expired is
  // true, since the code checks only status == "pending").
  action revokeInvitation(a: int, t: int): bool = all {
    orgActorActive(a, orgStatus, accountStatus, memberStatus),
    policyAllows(memberRole.get(a), "member.invite"),
    invStatus.get(t) == "pending",
    invStatus' = invStatus.set(t, "revoked"),
    invRole' = invRole,
    invExpired' = invExpired,
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    memberStatus' = memberStatus,
    memberRole' = memberRole,
  }

  // time passing past an invitation's 7-day expiresAt (see simplification 2:
  // the code's lazy patch is rolled back by its throw, so only the boolean
  // "expired" fact is observable while status remains pending).
  action tickInviteExpiry(a: int): bool = all {
    invStatus.get(a) == "pending",
    invExpired.get(a) == false,
    invExpired' = invExpired.set(a, true),
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    memberStatus' = memberStatus,
    memberRole' = memberRole,
    invStatus' = invStatus,
    invRole' = invRole,
  }

  // ----- memberships -------------------------------------------------------------
  // updateMemberRole: policy member.role (owner/admin) OR platform-admin
  // override (code skips requirePolicy for platform admins); only an owner or
  // a platform admin may grant owner or demote an owner; the last ACTIVE
  // owner (countMembersWithRole) cannot be demoted. Same-role calls are early
  // returns in the code and disabled here.
  action updateMemberRole(a: int, t: int, r: str): bool = all {
    orgActorActive(a, orgStatus, accountStatus, memberStatus),
    policyAllows(memberRole.get(a), "member.role") or isPlatformAdmin(a),
    r.in(AllRoles),
    memberStatus.get(t) != "none",
    memberRole.get(t) != r,
    // granting owner
    r != "owner" or memberRole.get(a) == "owner" or isPlatformAdmin(a),
    // demoting an owner
    memberRole.get(t) != "owner" or r == "owner" or
      ((memberRole.get(a) == "owner" or isPlatformAdmin(a)) and
        activeOwnerCount(memberStatus, memberRole) > 1),
    memberRole' = memberRole.set(t, r),
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    memberStatus' = memberStatus,
    invStatus' = invStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // removeMember: policy member.remove (owner/admin) OR platform-admin
  // override (code skips requirePolicy for platform admins); removing an
  // owner requires owner/platform-admin and more than one active owner.
  action removeMember(a: int, t: int): bool = all {
    orgActorActive(a, orgStatus, accountStatus, memberStatus),
    policyAllows(memberRole.get(a), "member.remove") or isPlatformAdmin(a),
    memberStatus.get(t) != "none",
    memberRole.get(t) != "owner" or
      ((memberRole.get(a) == "owner" or isPlatformAdmin(a)) and
        activeOwnerCount(memberStatus, memberRole) > 1),
    memberStatus' = memberStatus.set(t, "none"),
    memberRole' = memberRole.set(t, "none"),
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    invStatus' = invStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // suspendMember: no requirePolicy call in the code; authorized iff actor
  // is an owner or platform admin (authz wrapper still requires active
  // profile + active membership). Self-suspension rejected. Suspending an
  // owner requires >1 active owner. Only active targets modeled (re-suspend
  // no-op disabled).
  action suspendMember(a: int, t: int): bool = all {
    orgActorActive(a, orgStatus, accountStatus, memberStatus),
    memberRole.get(a) == "owner" or isPlatformAdmin(a),
    t != a,
    memberStatus.get(t) == "active",
    memberRole.get(t) != "owner" or activeOwnerCount(memberStatus, memberRole) > 1,
    memberStatus' = memberStatus.set(t, "suspended"),
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    memberRole' = memberRole,
    invStatus' = invStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // unsuspendMember: authorized iff actor is owner, admin, or platform admin;
  // unsuspending an owner requires owner or platform admin (memberships.ts).
  action unsuspendMember(a: int, t: int): bool = all {
    orgActorActive(a, orgStatus, accountStatus, memberStatus),
    memberRole.get(a) == "owner" or memberRole.get(a) == "admin" or isPlatformAdmin(a),
    memberStatus.get(t) == "suspended",
    memberRole.get(t) != "owner" or memberRole.get(a) == "owner" or isPlatformAdmin(a),
    memberStatus' = memberStatus.set(t, "active"),
    orgStatus' = orgStatus,
    accountStatus' = accountStatus,
    memberRole' = memberRole,
    invStatus' = invStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // ----- platform administration (profiles.ts) ------------------------------------
  // requestBanUser: platform admin only; no self-ban; if target holds
  // platform.admin, refuses when active platform admins <= 1. Banning an
  // already-suspended profile is state-identical (the code's last-admin
  // guard can still reject it) and is disabled here.
  action platformBan(a: int, t: int): bool = all {
    accountStatus.get(a) == "active",
    isPlatformAdmin(a),
    t != a,
    accountStatus.get(t) == "active",
    not(isPlatformAdmin(t)) or activePlatformAdminCount(accountStatus) > 1,
    accountStatus' = accountStatus.set(t, "suspended"),
    orgStatus' = orgStatus,
    memberStatus' = memberStatus,
    memberRole' = memberRole,
    invStatus' = invStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // requestUnbanUser: platform admin only; restores active status.
  action platformUnban(a: int, t: int): bool = all {
    accountStatus.get(a) == "active",
    isPlatformAdmin(a),
    accountStatus.get(t) == "suspended",
    accountStatus' = accountStatus.set(t, "active"),
    orgStatus' = orgStatus,
    memberStatus' = memberStatus,
    memberRole' = memberRole,
    invStatus' = invStatus,
    invRole' = invRole,
    invExpired' = invExpired,
  }

  // ----- step --------------------------------------------------------------------
  // Each branch scopes only the nondet inputs its action needs (rather than
  // multiplying every action by every other action's choice domains); this
  // keeps TLC's explored transition count feasible for the finite instance.
  action step = any {
    {
      nondet a = Participants.oneOf()
      createOrganization(a)
    },
    {
      nondet a = Participants.oneOf()
      nondet newOrgName = OrgNames.oneOf()
      nondet newOrgTimeZone = OrgTimeZones.oneOf()
      updateOrganization(a, newOrgName, newOrgTimeZone)
    },
    {
      nondet a = Participants.oneOf()
      archiveOrganization(a)
    },
    {
      nondet a = Participants.oneOf()
      nondet t = Participants.oneOf()
      nondet invR = InvitableRoles.oneOf()
      inviteMember(a, t, invR)
    },
    {
      nondet a = Participants.oneOf()
      acceptInvitation(a)
    },
    {
      nondet a = Participants.oneOf()
      nondet t = Participants.oneOf()
      revokeInvitation(a, t)
    },
    {
      nondet a = Participants.oneOf()
      tickInviteExpiry(a)
    },
    {
      nondet a = Participants.oneOf()
      nondet t = Participants.oneOf()
      nondet newR = AllRoles.oneOf()
      updateMemberRole(a, t, newR)
    },
    {
      nondet a = Participants.oneOf()
      nondet t = Participants.oneOf()
      removeMember(a, t)
    },
    {
      nondet a = Participants.oneOf()
      nondet t = Participants.oneOf()
      suspendMember(a, t)
    },
    {
      nondet a = Participants.oneOf()
      nondet t = Participants.oneOf()
      unsuspendMember(a, t)
    },
    {
      nondet a = Participants.oneOf()
      nondet t = Participants.oneOf()
      platformBan(a, t)
    },
    {
      nondet a = Participants.oneOf()
      nondet t = Participants.oneOf()
      platformUnban(a, t)
    },
  }

  // ----- invariants ----------------------------------------------------------------
  invariant member_state_valid =
    Participants.forall(u =>
      memberStatus.get(u).in(Set("none", "active", "suspended")) and
      memberRole.get(u).in(Set("none", "owner", "admin", "staff", "member")) and
      ((memberStatus.get(u) == "none").iff(memberRole.get(u) == "none")))

  invariant account_state_valid =
    Participants.forall(u => accountStatus.get(u).in(Set("active", "suspended")))

  // every existing organization keeps at least one ACTIVE owner
  // (createOrganization seeds the creator as owner; last-owner guards hold)
  invariant active_owner_always_exists =
    orgStatus != "none" implies activeOwnerCount(memberStatus, memberRole) >= 1

  // invitations can only carry admin/staff/member, never owner
  invariant invitation_role_never_owner =
    Participants.forall(u => invRole.get(u).in(Set("none", "admin", "staff", "member")))

  invariant invitation_status_valid =
    Participants.forall(u => invStatus.get(u).in(Set("none", "pending", "accepted", "revoked", "expired")))

  // a pending invitation is only ever held by a non-member
  invariant pending_invite_not_member =
    Participants.forall(u => invStatus.get(u) == "pending" implies memberStatus.get(u) == "none")

  // revoked/expired invitations never grant membership (accept requires
  // status pending and not expired; revoked/expired arise only from pending)
  invariant revoked_or_expired_invitation_cannot_be_accepted =
    Participants.forall(u =>
      (invStatus.get(u) == "revoked" or invStatus.get(u) == "expired") implies
        memberStatus.get(u) == "none")

  // memberships only exist after an organization was created
  invariant memberships_require_org =
    Participants.forall(u => memberStatus.get(u) == "none" or orgStatus != "none")

  // requestBanUser's last-platform-admin guard keeps at least one active
  // platform admin (Better Auth triggers excluded, see simplification 3)
  invariant active_platform_admin_exists = activePlatformAdminCount(accountStatus) >= 1

  // the tracked org is in a known lifecycle state and archived orgs retain
  // no path back (no unarchive endpoint exists; actions require orgStatus active)
  invariant org_status_valid = orgStatus.in(Set("none", "active", "archived"))

  // invitations belong to an existing organization
  invariant invitations_require_org =
    Participants.forall(u => invStatus.get(u) == "none" or orgStatus != "none")

  // archiveOrganization expires every pending invitation in the same
  // transaction, and no action can create a pending invite in an archived org
  invariant archived_org_has_no_pending_invitations =
    orgStatus == "archived" implies
      Participants.forall(u => invStatus.get(u) != "pending")
}
