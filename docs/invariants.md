# System Invariants

This document states the invariants of the system.
Each main table states only invariants that deterministic simulation tests assert.
Each row cites the simulation file and the assertion that checks the invariant.

## How to read this document

- Write style is Simplified Technical English (STE 100 style).
- Sentences are short. Sentences use the active voice.
- The word "must" states an invariant.
- Flow steps use the imperative form.
- Section 1 to Section 8 give one subsystem per section.
- Each section gives a purpose, an invariant table, a flow, and failure behavior.
- Each section ends with production invariants that DST does not cover.
- Section 9 registers user-visible surprises and ill-defined invariants.
- Do not read production-only invariants as DST coverage.
- Simulation files carry the invariant IDs in a header comment.
- Change the invariant ID and the simulation assertion together.

## DST rules for all sections

| ID     | Invariant                                                            | Verification                                          |
| ------ | -------------------------------------------------------------------- | ----------------------------------------------------- |
| DST-01 | One seed must produce one operation sequence.                        | `test/simulation/harness.test.ts` PRNG vectors        |
| DST-02 | One seed must produce the same trace hash in two fresh runs.         | Each `test/simulation/*.test.ts` determinism test     |
| DST-03 | A different seed must produce a different trace hash.                | Each `test/simulation/*.test.ts` alternate-seed test  |
| DST-04 | The trace must contain no raw ids, emails, or wall-clock timestamps. | Each `test/simulation/*.test.ts` scenario setup       |
| DST-05 | The clock must be fixed or advanced by steps.                        | `withFakeClock` in each scenario                      |
| DST-06 | The invariant battery must run after each operation or tick.         | Each `test/simulation/*.test.ts` scenario loop        |
| DST-07 | A model trace must be byte-identical for one seed.                   | `test/simulation/quintDeterminism.test.ts` ITF hashes |

## Section map

| Section | Subsystem                                   | DST invariants      | Production-only invariants |
| ------- | ------------------------------------------- | ------------------- | -------------------------- |
| 1       | Identity, Authentication, and Authorization | ID-01 to ID-13 (13) | 26 bullets in Section 1.5  |
| 2       | Events, Registrations, and Time             | EV-01 to EV-22 (22) | 25 bullets in Section 2.5  |
| 3       | Catalog, Inventory, and Pricing             | CT-01 to CT-21 (21) | PX-01 to PX-16 (16)        |
| 4       | Bookings, Payments, and Lifecycle           | BK-01 to BK-31 (31) | P-01 to P-37 (37)          |
| 5       | Outbox, Reconciliation, and Schedules       | OB-01 to OB-33 (33) | PR-01 to PR-39 (39)        |
| 6       | Files, Moderation, and Content              | FM-01 to FM-36 (36) | PF-01 to PF-21 (21)        |
| 7       | Comms, Notify, Webhooks, and Providers      | CN-01 to CN-19 (19) | PE-01 to PE-24 (24)        |
| 8       | Read Models and Shared Kernels              | RM-01 to RM-66 (66) | EX-01 to EX-18 (18)        |

Total DST invariants: 241.
Total production-only invariants: 211 plus 51 bullets in Sections 1.5 and 2.5.

# 1. Identity, Authentication, and Authorization

## 1.1 Purpose

This section lists the identity invariants that deterministic simulation tests assert.
The main table contains only properties with an explicit DST assertion.
Section 1.5 lists production invariants that DST does not assert.

## 1.2 Invariant table

Table 1 lists each DST-backed invariant, its production enforcement, and its DST verification.
The verification column cites a DST helper, branch, or final assertion by name.
A row enters Table 1 only when DST code contains an explicit expect or rejects check.
Operation success alone does not qualify a property for Table 1.
Section 1.5 covers properties that production code enforces through other tests.

| ID    | Invariant                                                                                                                 | Enforcement (file:function)                                                                                                                | Verification (DST file + assertion/helper)                                                                                                                                             |
| ----- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ID-01 | The system must reject a tombstoned actor with the Account deleted error.                                                 | `convex/lib/authz.ts:resolveActorContext` checks `accountDeletedAt` before suspension.                                                     | `test/simulation/identityComms.test.ts`: `assertInvariants` tombstone branch rejects `listConversations`. Final test asserts `tombstoneRejected` > 0.                                  |
| ID-02 | The system must reject a suspended membership with the Account suspended error.                                           | `convex/lib/authz.ts:resolveActorContext` requires `membership.status === "active"`.                                                       | `test/simulation/identityComms.test.ts`: `assertInvariants` suspended-membership loop rejects `listConversations`. It bumps `suspendedRejected`.                                       |
| ID-03 | The system must reject an actor during an unexpired timed ban.                                                            | `convex/identity/service/profiles.ts:isProfileSuspendedProfile` and `convex/lib/authz.ts:resolveActorContext`.                             | `test/simulation/identityComms.test.ts`: `assertInvariants` banned-user loop rejects `listConversations`. It bumps `bannedRejected`.                                                   |
| ID-04 | The system must stop rejecting an actor after the timed ban expiry time passes.                                           | `convex/lib/profileHelpers.ts:isSuspendedProfile` treats `banExpiresAt <= now` as lifted.                                                  | `test/simulation/identityComms.test.ts`: `refreshBans` bumps `banLifted` at `now >= banUntil`. `opBanExpiry` advances the clock past expiry. Final test asserts `banLifted` > 0.       |
| ID-05 | The system must reject a removed member as not a member of the organization.                                              | `convex/lib/authz.ts:resolveActorContext` finds no membership after `convex/identity/service/memberships.ts:removeMember` deletes the row. | `test/simulation/identityComms.test.ts`: `assertInvariants` lastRemoved branch rejects `listConversations`. The final sweep repeats the check for every removed pair.                  |
| ID-06 | A non-member must not list conversations in another organization.                                                         | `convex/lib/authz.ts:resolveActorContext` requires a membership in the explicit organization.                                              | `test/simulation/identityComms.test.ts`: `assertInvariants` sentinel branch rejects org A `listConversations` for the B-only sentinel `u5`. Final test asserts `crossOrgRejected` > 0. |
| ID-07 | The system must reject a cross-organization thread read through the wrong organization.                                   | `convex/lib/authz.ts:resolveActorContext` plus `convex/comms/service/chatMessages.ts:listMessagesForActor`.                                | `test/simulation/identityComms.test.ts`: `assertInvariants` sentinel branch rejects org B `listMessages` for org A thread `convA1`.                                                    |
| ID-08 | The system must reject acceptance of an expired invitation.                                                               | `convex/identity/service/memberships.ts:acceptInvitation` rejects `expiresAt <= Date.now()`.                                               | `test/simulation/identityComms.test.ts`: `opExpireInvite` advances the clock past `expiresAt` and expects acceptance to reject with expired.                                           |
| ID-09 | The system must hide content and files for non-clean messages in message DTOs.                                            | `convex/comms/service/chatMessages.ts:buildMessageDto` blanks content and files when moderation is not visible.                            | `test/simulation/identityComms.test.ts`: `assertModerationHidden` checks content, files, and fileUrl. The final sweep checks content and files on every conversation thread.           |
| ID-10 | The same seed must reproduce the same trace and hash. A different seed must produce a different hash.                     | `test/simulation/harness.ts:createSeededRng`, `canonicalize`, `TraceRecorder`, and `traceHash`.                                            | `test/simulation/identityComms.test.ts` final test compares repeated and other-seed hashes. `test/simulation/harness.test.ts` tests RNG and recorder determinism.                      |
| ID-11 | The DST trace must not contain raw email addresses.                                                                       | `test/simulation/harness.ts:TraceRecorder.record` stores only the label and data that call sites pass.                                     | `test/simulation/identityComms.test.ts` final test expects the first trace not to contain `@example.test`.                                                                             |
| ID-12 | Each DST run must execute at least 50 operations. Each required op kind must succeed at least once per seed.              | `test/simulation/identityComms.test.ts`: `OP_DECK`, `REQUIRED_KINDS`, and the mop-up loop in `runSimulation`.                              | `test/simulation/identityComms.test.ts` final test asserts `opsRun` >= 50 and each `successes[kind]` >= 1.                                                                             |
| ID-13 | The fake clock must pin `Date.now` during the callback. The fake clock must restore real timers after success or failure. | `test/simulation/harness.ts:withFakeClock` installs fake Date timers and restores them in a finally block.                                 | `test/simulation/harness.test.ts`: `withFakeClock` tests pin the date and restore timers after success and after a throw.                                                              |

**DST oracle model notes.**

- The DST model tracks membership with `membershipOf` and `isActiveMember` helpers.
- The DST model tracks timed bans with `isBannedNow` and `refreshBans` helpers.
- The DST model tracks invites with an `expiresAt` value of now plus seven days.
- The seven-day invite value mirrors `INVITE_TTL_MS` in the memberships service.
- The sentinel user `u5` stays a member of org B only.
- `inviteCandidates` excludes `u5` from org A to protect the sentinel design.
- Setup tombstones user `u7` through the Better Auth delete trigger path.
- Setup creates one lifer invite for user `u6` in org A.
- Only the `expireInvite` op may consume the lifer invite.
- Op helpers pre-filter ineligible actors before they call production endpoints.
- `inviteCandidates` excludes tombstoned, banned, pending, and existing members.
- Message and conversation ops exclude banned, tombstoned, and inactive actors.
- Denial probes live mainly in `assertInvariants`, not in op attempts.
- `opExpireInvite` is the one op that attempts a production call and expects rejection.
- `runOp` calls `assertInvariants` after every operation.
- The final test asserts only four observed counters above zero.
- Those counters are `tombstoneRejected`, `crossOrgRejected`, `flaggedHidden`, and `banLifted`.
- The branches bump `suspendedRejected`, `bannedRejected`, and `removedRejected` without a final counter assertion.
- The final sweep bumps `removedRejectedFinal` and `finalThreadSwept` without a final counter assertion.
- ID-04 relies on the DST ban model and later eligible-actor selection.
- DST does not probe the exact instant where `banExpiresAt` equals now.
- DST does not name one lifted user in a dedicated regain-access expect probe.
- ID-11 checks only the first trace and only the `@example.test` substring.
- Raw-id absence in traces rests on `trace.record` call sites and naming discipline.
- `opSystemMessage` asserts system-message deduplication inside the op.
- This section omits that comms property from Table 1 as an op-internal comms check.

## 1.3 Flow

Production resolves the Actor before a handler runs.
DST drives that path with seeded ops and probes the result after each op.
The chart shows actor resolution and organization resolution for DST ops.

```mermaid
flowchart TD
    A["DST op calls endpoint with explicit organizationId"] --> B{"Identity present?"}
    B -->|"no"| C["Throw Unauthenticated call"]
    B -->|"yes"| D["Load profile by auth subject"]
    D --> E{"Profile exists?"}
    E -->|"no"| F["Throw User profile not found"]
    E -->|"yes"| G{"accountDeletedAt set?"}
    G -->|"yes"| H["Throw Account deleted"]
    G -->|"no"| I{"Profile suspended at fake now?"}
    I -->|"yes"| J["Throw Account suspended"]
    I -->|"no"| K{"Explicit organizationId?"}
    K -->|"yes"| L["Load organization and membership"]
    L --> M{"Org active and membership active?"}
    M -->|"no"| N["Throw org or membership error"]
    M -->|"yes"| O["Stamp Actor role and platformAdmin"]
    K -->|"no"| P["Scan oldest active membership in active org"]
    P -->|"found"| O
    P -->|"none"| O
    O --> Q{"Rate limit configured?"}
    Q -->|"yes"| R["Rate limiter checks profile key"]
    Q -->|"no"| S["Run handler policy checks"]
    R --> S
    S --> T["DST assertInvariants probes access"]
```

1. Start the DST op with the seeded actor identity.
2. Pass an explicit `organizationId` for org-scoped ops such as `invite` and `message`.
3. Reject the call when no authenticated identity exists.
4. Load the profile by subject through the `by_userId` index.
5. Reject the call when no profile row exists.
6. Reject tombstoned actors before the suspension check.
7. Reject suspended profiles at the current fake-clock time.
8. Resolve the explicit organization or scan for the default organization.
9. Require an active organization and an active membership for explicit orgs.
10. Stamp `effectiveOrgRole` and `platformAdmin` from profile and membership.
11. Apply the wrapper rate limit after resolution for mutations and actions.
12. Run the handler policy check, then run `assertInvariants` in DST.

The `accept` op omits `organizationId` at the endpoint boundary.
The invitation row supplies the organization inside `acceptInvitation`.
The `invite`, `suspend`, `unsuspend`, and `removeMember` ops pass the org explicitly.
The `timedBan` op calls `requestBanUser` as the seeded platform admin actor `aera`.
The `banExpiry` and `advanceClock` ops move fake time through `vi.setSystemTime`.
The `expireInvite` op moves fake time past the invite expiry time.
The `flagMessage` op flags a tracked message through internal moderation.
The `assertInvariants` probe then reads DTOs through an eligible actor.

## 1.4 Failure behavior

- A denial probe succeeds only when production rejects the forbidden call.
- A wrongly allowed call makes the DST expect assertion throw and fail the test.
- The tombstone probe expects the Account deleted error text.
- The suspended-membership probe expects the Account suspended error text.
- The timed-ban probe expects the Account suspended error text.
- The removed-member probe expects the Not a member error text.
- The cross-org list probe expects the Not a member error text.
- The cross-org thread probe expects a not-found or membership error.
- The expired-invite op expects the expired error text.
- Production keeps an expired invite in pending status after a failed accept.
- DST removes that invite from its model list after the expected rejection.
- DST hides invalid DTO content instead of throwing on the read path.
- Non-clean DTO rows return empty content and no files.
- `assertModerationHidden` also expects a null fileUrl for hidden rows.
- The final sweep checks empty content and empty files on every thread.
- The final sweep does not check fileUrl on every thread.
- Ops record skipped outcomes when no eligible candidate exists.
- Skipped outcomes carry labels such as skipped-no-candidate and skipped-no-sender.
- The mop-up loop reruns required kinds that recorded zero successes.
- A seed run fails when any required kind still records zero successes.
- A seed run fails when the trace contains the `@example.test` substring.
- Counter gaps fail silently for branches without a final counter assertion.
- The suspended, banned, and removed counters have no final greater-than-zero assertion.

**Production gaps that DST does not cover.**

- NOT ENFORCED: The internal ban helper has no last-admin guard.
- NOT ENFORCED: The internal ban helper has no self-ban guard.
- The public `requestBanUser` path enforces both guards.
- NOT ENFORCED: The auth-delete helper does not revoke Better Auth sessions.
- The tombstone gate still blocks app endpoints for deleted accounts.
- NOT ENFORCED: `authzQuery` exposes no wrapper rate-limit option.
- NOT ENFORCED: Batch profile helpers impose no input-length cap.
- Callers must bound batch helper inputs at the call site.

## 1.5 Enforced invariants not covered by DST

- **Single Actor resolution.** All wrappers must share one resolution path.
  Production enforces parity in `convex/lib/authz.ts`.
  `test/authzCore.test.ts` and `test/authMatrix.test.ts` assert the parity.
  DST probes queries and executes mutations but asserts no parity property.
- **Anonymous rejection.** The wrappers must reject unauthenticated calls.
  Production enforces the check in `convex/lib/authz.ts:loadActor`.
  DST always binds a subject identity and sends no anonymous call.
- **Missing profile rejection.** The wrappers must reject a missing profile row.
  Production enforces the check in `convex/lib/authz.ts:loadActorBase`.
  DST inserts a profile row for every simulated user at setup.
- **Exact ban boundary.** A ban must lift when `banExpiresAt` equals now.
  `test/authzCore.test.ts` asserts the boundary for all wrapper kinds.
  DST advances five minutes past expiry and asserts no equality boundary.
- **Archived organization rejection.** Explicit archived orgs must reject access.
  Production enforces the check in `convex/lib/authz.ts:resolveActorContext`.
  DST keeps both organizations active and runs no archive op.
- **Default organization determinism.** The default org must be the oldest active membership.
  Production resolves it in `convex/identity/service/memberships.ts:resolveDefaultOrganizationMembershipForProfile`.
  DST passes explicit orgs for org-scoped ops and asserts no default result.
- **Platform admin bootstrap.** Only verified allowlisted emails must gain platform privileges.
  Production enforces the rule in `convex/identity/service/profiles.ts:upsertProfileFromAuthUser`.
  DST inserts pool profiles directly and calls no upsert path.
- **Platform admin flag backfill.** The derived flag must match the privileges array.
  Production heals it in `convex/identity/service/profiles.ts:backfillProfilePlatformAdminFlags`.
  DST sets the flag at insert time and calls no backfill.
- **Last-admin ban guard.** The public ban path must not ban the last effective admin.
  Production enforces the guard in `convex/identity/service/profiles.ts:requestBanUser`.
  DST bans only pool or harley actors and never targets the last admin.
- **Last-owner guards.** Member ops must not remove the last effective owner.
  Production enforces the guards in the memberships service count helpers.
  DST excludes owner roles from suspend and remove target selection.
- **Owner grant rules.** Only owners or platform admins must grant or change owners.
  Production enforces the rules in `convex/identity/service/memberships.ts:updateMemberRole`.
  DST has no role-change op kind and grants no owner role.
- **Invitation creation guards.** Duplicate members and duplicate pending invites must reject.
  Production enforces the guards in `convex/identity/service/memberships.ts:inviteMember`.
  DST pre-filters candidates in `inviteCandidates` and sends no negative probe.
- **Invitation acceptance identity guards.** Verified matching emails must be required.
  Production enforces the guards in `convex/identity/service/memberships.ts:acceptInvitation`.
  DST creates verified users with matching emails by construction.
- **Invitation revocation.** Revocation must require org scope and pending status.
  Production enforces the rules in `convex/identity/service/memberships.ts:revokeInvitation`.
  DST has no revoke op and stages no revocation attempt.
- **Removal invite expiry.** Removing a member must expire pending invites for that email.
  Production enforces the sweep in `convex/identity/service/memberships.ts:removeMember`.
  DST stages no pending invite for a user at removal time.
- **Archive invite expiry.** Archiving an org must expire all pending invites.
  Production enforces the sweep in `convex/identity/service/organizations.ts:archiveOrganization`.
  DST runs no archive op and keeps both orgs active.
- **Ban mirror and session revocation.** Convex bans must mirror to Better Auth and delete sessions.
  Production enforces the mirror in `convex/identity/service/profiles.ts:mirrorBanState`.
  DST asserts no Better Auth user fields or session counts after `timedBan`.
- **Auth sync asymmetry.** Auth updates must never clear a local suspension.
  Production enforces the rule in `convex/identity/service/profiles.ts:syncProfileFromAuthUpdate`.
  DST uses the delete trigger at setup and probes no update sync.
- **Display role isolation.** Display roles must never authorize an action.
  Production isolates the mapping in `convex/lib/displayRole.ts`.
  DST never calls `getMyProfile`, `getMyRole`, or `listMembers`.
- **Rate-limit ordering.** Wrapper rate limits must run after actor resolution.
  Production enforces the order in `convex/lib/authz.ts:authzMutation` and `authzAction`.
  `test/authzCore.test.ts` asserts the ordering quota property.
  DST sends no invalid-org call to a rate-limited mutation.
- **Bounded query caps.** Identity list and count queries must fail closed over caps.
  Production enforces caps through `convex/lib/boundedRows.ts:assertBoundedRows` and service constants.
  DST runs fifteen users and two orgs and approaches no cap.
- **Email visibility.** Member lists must hide emails from non-staff viewers.
  Production enforces the rule in `convex/identity/memberships.ts:listMembers`.
  DST never calls the member-list endpoint.
- **Org-create privilege denial.** Org creation must require the org.create privilege.
  Production enforces the gate in `convex/identity/organizations.ts:createOrganization`.
  DST creates orgs only through privileged actors and probes no denial.
- **Platform admin membership separation.** Platform admins must not bypass membership checks.
  Production enforces the separation in `shared/policy.ts:evaluatePolicy`.
  DST probes a non-admin sentinel and never probes a platform admin outsider.
- **Auto-join scope.** New profiles must join only opt-in active orgs as members.
  Production enforces the scope in `convex/identity/service/profiles.ts:runAutoJoinScan`.
  DST creates orgs without opt-in and inserts pool profiles directly.
- **Unsuspended access probe.** Unsuspension must restore org access for the member.
  Production enforces the transition in `convex/identity/service/memberships.ts:unsuspendMember`.
  DST executes `unsuspend` but probes no named restored-access assertion.

# 2. Events, Registrations, and Time

## 2.1 Purpose

This section defines actual invariants used in deterministic simulation testing.
The primary suite is `test/simulation/eventsCatalog.test.ts`.
The shared harness is `test/simulation/harness.ts`.
Section 2.2 lists only properties that the simulation suite asserts.
Each row cites the DST assertion or helper in the Verification column.
Production enforcement alone does not qualify a row for the main table.
Section 2.5 lists production-enforced invariants without DST assertions.
Section 3 owns the catalog stock and quote invariants from the same suite.
This section owns only events, registrations, time, and discovery rows.
The simulation creates one organization and six active participants.
The clock starts Monday 2030-01-07 09:00 UTC.
The clock advances exactly one hour per operation.
The series starts seven days after the clock start.
The clock never crosses an occurrence start during forty ops.
The event type is daily, public, active, and moderation clean.
Those four type fields are scenario setup preconditions.
They are not universal invariants for all event types.
Occurrence capacity is 2 in every simulation run.
The series holds six daily occurrences after materialization.
The series uses recurrence count 1 at creation.
The scenario patches recurrence count 6 by raw database patch.
The harness pins `Date.now()` through `withFakeClock`.
The harness supplies mulberry32 seeded randomness through `createSeededRng`.
The harness records semantic trace lines through `TraceRecorder`.
Raw ids and raw timestamps never enter trace lines.
The scenario loads a full database snapshot after setup.
The scenario reloads that snapshot after every operation.
`assertSyncInvariants` checks the snapshot after every operation.
`assertQuoteAndDiscovery` cross-checks discovery after every operation.
Load failures carry a `where` label such as `op-3-register`.
Catalog stock and quote checks run in the same battery.
Readers must find those checks in section 3, not in this section.
The primary seed is 20261225 for the standard scenario run.
The alternate seed is 20261226 for the divergence run.
The battery rechecks fixture preconditions after every operation.
The backbone fixes the first twenty operations deterministically.
Seeded filler operations supply the final twenty operations.
Filler transfers stop after four completed transfers.
Filler occurrence cancels stop after two completed cancels.
Filler reschedule offers only non-overlapping thirty minute shifts.
Filler reschedule offers only non-overlapping sixty minute shifts.
`loadSnapshot` sorts occurrences by start time and then identifier.
`loadSnapshot` sorts registrations by creation time and then identifier.

## 2.2 Invariant table

| ID    | Invariant                                                                                                                                                                       | Enforcement file:function                                                                                                                                                    | Verification                                                                                                                     |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| EV-01 | An occurrence must belong to one organization. An occurrence must name the fixture event type.                                                                                  | `convex/events/service/occurrences.ts:createOccurrence` inserts org, series, and type ids together. `createEventSeries` and `expandAndInsert` use the org-scoped event type. | `eventsCatalog.test.ts:assertSyncInvariants` occurrence org and type expects after every op                                      |
| EV-02 | A registration must belong to the scenario organization. A registration event type must equal the occurrence event type.                                                        | `convex/events/service/registrations.ts:createRegistrationRecord` copies org and type from the occurrence. `registerForOccurrence` loads both rows in one organization.      | `eventsCatalog.test.ts:assertSyncInvariants` registration org expect and type equality expect                                    |
| EV-03 | Occurrence `startsAt` values must be unique across the snapshot. Materialized and rescheduled slots must never duplicate.                                                       | `occurrences.ts:expandAndInsert` skips starts and `originalStartsAt` values already present. `updateOccurrence` preserves the first `originalStartsAt` on reschedule.        | `eventsCatalog.test.ts:assertSyncInvariants` starts set uniqueness expect after every op                                         |
| EV-04 | `registeredCount` must equal live seat-holding registrations. Seat-holding means registered, confirmed, checkedIn, or attended.                                                 | `registrations.ts:countSeatHolding` counts live rows by status. `recountAndPromote` rewrites the cache from that live count.                                                 | `eventsCatalog.test.ts:assertSyncInvariants` with `liveSeatCount` helper and `SEAT_HOLDING` set                                  |
| EV-05 | Live seat-holding count must not exceed occurrence capacity. Cached `registeredCount` must not exceed occurrence capacity.                                                      | `registrations.ts:createRegistrationRecord` recounts seats before registered or waitlisted. `approvePendingRegistrationRecord` applies the same recount.                     | `eventsCatalog.test.ts:assertSyncInvariants` seats-at-most-capacity and cache-at-most-capacity expects                           |
| EV-06 | An open occurrence with a free seat must hold no waitlisted registration. Open means scheduled and starting after now.                                                          | `registrations.ts:recountAndPromote` promotes FIFO rows while seats remain free. `cancelRegistrationRecord` calls recount after seat release.                                | `eventsCatalog.test.ts:assertSyncInvariants` no-waitlisted-while-seat-open expect with `isOpenOccurrence`                        |
| EV-07 | At most one non-cancelled registration may exist per participant per occurrence. Cancelled rows may repeat for one participant.                                                 | `registrations.ts:createRegistrationRecord` rejects any non-cancelled duplicate row. Duplicate scan uses the occurrence-participant index with a 100-row bound.              | `eventsCatalog.test.ts:assertSyncInvariants` active registration key uniqueness expect                                           |
| EV-08 | Register must return registered when a seat is free. Register must return waitlisted when seats are full.                                                                       | `registrations.ts:createRegistrationRecord` compares live seats with capacity in one transaction. Approval mode returns pendingApproval instead and stays outside this row.  | `eventsCatalog.test.ts:registerOp` expectedStatus computed from `liveSeatCount`, then result equality expect                     |
| EV-09 | Cancelling a seat-holding registration on an open occurrence must promote the earliest waitlisted registration.                                                                 | `registrations.ts:cancelRegistrationRecord` calls `recountAndPromote` after a seat-holding cancel. Promotion scans waitlisted rows in creation order.                        | `eventsCatalog.test.ts:cancelRegistrationOp` expectedPromoted from creation-ordered snapshot, then promoted id expect            |
| EV-10 | A cancelled registration must end in cancelled status. Cancelling a waitlisted registration must promote no registration.                                                       | `registrations.ts:cancelRegistrationRecord` patches cancelled and promotes only after seat release. Waitlisted rows hold no seat before the patch.                           | `eventsCatalog.test.ts:cancelRegistrationOp` promoted-null expect and post-cancel status expect                                  |
| EV-11 | Transfer must keep the registration status unchanged. The returned status and database status must both stay unchanged.                                                         | `registrations.ts:transferRegistration` patches participant and code only. The service returns the pre-transfer status value.                                                | `eventsCatalog.test.ts:transferOp` result status expect and post-transfer database status expect                                 |
| EV-12 | Transfer must move the registration to the target participant. The target must hold no active registration on that occurrence.                                                  | `registrations.ts:transferRegistration` rejects targets with any non-cancelled registration. DST picks targets through `eligibleParticipantIndices` before the call.         | `eventsCatalog.test.ts:transferOp` post-transfer `participantProfileId` equality expect with `eligibleParticipantIndices` filter |
| EV-13 | Materialize must insert each missing daily slot once. Materialize must skip the existing slot and report no conflicts.                                                          | `occurrences.ts:expandAndInsert` inserts missing windows and counts present windows as skipped. Resource and material conflicts skip insertion and collect messages.         | `eventsCatalog.test.ts:materializeOp` backbone expects of 5 inserted, 1 skipped, and empty conflicts                             |
| EV-14 | Re-materialization must leave occurrence starts unique and seat counts consistent. The battery must pass after every re-materialize op.                                         | `occurrences.ts:expandAndInsert` rebuilds the existing-start set on every call. `materializeOccurrences` requires an active series and active type.                          | `eventsCatalog.test.ts:loadAll` after backbone re-materialize and filler materialize ops, then full battery                      |
| EV-15 | Reschedule must report `changed` true for the seeded time shift.                                                                                                                | `occurrences.ts:updateOccurrence` patches window fields and returns changed true on a real change. `rescheduleOp` shifts start and end by one seeded delta.                  | `eventsCatalog.test.ts:rescheduleOp` changed-true expect, then battery and discovery checks                                      |
| EV-16 | Public discovery must list only the clean public fixture event type. Every listed type must carry public visibility.                                                            | `convex/publishing/service/discovery.ts:listPublicEventTypes` filters public clean rows. Events services expose the fixture type as public and active.                       | `eventsCatalog.test.ts:assertQuoteAndDiscovery` slug list equality and visibility expects                                        |
| EV-17 | Public upcoming occurrences must equal scheduled future database rows. Row order must match the snapshot order exactly.                                                         | `discovery.ts:listPublicOccurrences` returns scheduled future rows for the organization. `occurrences.ts:listUpcomingOccurrences` applies the same status and time gates.    | `eventsCatalog.test.ts:assertQuoteAndDiscovery` expectedUpcoming filter and ordered id equality expect                           |
| EV-18 | Each public occurrence row must name the fixture event type. Each row must stay scheduled with exact remaining capacity. Each row must report truncated false in this scenario. | `discovery.ts:listPublicOccurrences` derives remaining capacity from capacity minus registered count. Bounded scans surface truncation instead of hiding overflow.           | `eventsCatalog.test.ts:assertQuoteAndDiscovery` per-row type, status, remaining capacity, and truncated expects                  |
| EV-19 | Cancelling an occurrence must keep later seat counts consistent. The cancelled occurrence must leave public upcoming results.                                                   | `occurrences.ts:cancelOccurrenceRecord` cascades registrations and rewrites `registeredCount`. Discovery filters out every non-scheduled occurrence.                         | `eventsCatalog.test.ts:cancelOccurrenceOp` plus `loadAll` battery and `assertQuoteAndDiscovery` after the op                     |
| EV-20 | The same seed must reproduce the identical trace hash and final snapshot. The trace must contain forty-two entries.                                                             | `harness.ts:createSeededRng` derives every draw from the seed state. `harness.ts:TraceRecorder` canonicalizes and hashes recorded lines.                                     | `eventsCatalog.test.ts` final test same-seed hash and snapshot equality expects; trace entry count expect                        |
| EV-21 | A different seed must produce a different trace hash. The different-seed trace must still contain forty-two entries.                                                            | `harness.ts:createSeededRng` maps divergent seeds to divergent draw sequences. `harness.ts:traceHash` appends the entry count to the digest.                                 | `eventsCatalog.test.ts` final test alt-seed hash inequality and entry-count expects                                              |
| EV-22 | Every backbone op kind must run at least once. Promotion, waitlist, transfer, insert, and cancel counters must meet floors.                                                     | `eventsCatalog.test.ts:backbone` fixes milestone ops before seeded filler ops. Filler offers only state-eligible kinds with fixed weights.                                   | `eventsCatalog.test.ts` final test coverage and counter floor expects                                                            |

## 2.3 Flow

```mermaid
flowchart TD
  A[Pin fake clock at scenario start] --> B[Build org owner and six participants]
  B --> C[Create daily public event type]
  C --> D[Create series and patch recurrence count]
  D --> E[Run setup loadAll battery]
  E --> F[Materialize backbone expects five inserts]
  F --> G[Register and waitlist on first occurrences]
  G --> H[Cancel seat holder]
  H --> I[Promote earliest waitlisted row]
  I --> J{Seeded filler choice}
  J -->|Register or cancel| K[Run registration op]
  J -->|Transfer| L[Transfer to eligible participant]
  J -->|Reschedule| M[Shift occurrence window]
  J -->|Cancel occurrence| N[Cancel scheduled occurrence]
  J -->|Materialize| O[Re-materialize all windows]
  K --> P[Load snapshot and run full battery]
  L --> P
  M --> P
  N --> P
  O --> P
  P --> Q[Record semantic trace line]
  Q --> R{Forty ops complete}
  R -->|No| J
  R -->|Yes| S[Record final snapshot]
  S --> T[Rerun same seed and compare]
  T --> U[Run alternate seed and compare divergence]
```

1. Pin the fake clock through `withFakeClock` from `harness.ts`.
   Advance the fake clock by one hour before every operation.
2. Insert one organization, one owner, and six active participants.
3. Create the daily public event type with capacity 2.
4. Create the series and expect exactly one initial insertion.
   Patch recurrence count from 1 to 6 with a raw database patch.
5. Run `loadAll` for setup and record the semantic setup trace.
6. Run backbone `materializeOp` and expect five inserts and one skip.
7. Run `registerOp` three times on the first occurrence.
   Expect registered, registered, and waitlisted results in that order.
8. Cancel one seated registration on the first occurrence.
   Expect promotion of the earliest waitlisted registration next.
9. Register and waitlist on the second occurrence.
   Cancel the waitlisted registration and expect no promotion back.
10. Transfer one eligible registration to a participant without an active row.
11. Run catalog stock and quote backbone operations next.
    Section 3 owns the invariants for those catalog operations.
12. Reschedule the third occurrence and expect `changed` true back.
    Register one participant on the rescheduled third occurrence.
13. Cancel the last open occurrence with only cancelled registrations.
    Re-materialize the series and expect the full battery to pass.
14. Run seeded filler ops until exactly forty operations complete.
    Run the full battery and record one trace line after each op.
    Compare same-seed results, then check alt-seed hash divergence.

## 2.4 Failure behavior

- A broken snapshot invariant fails the current expect immediately.
- Each failure message carries the `where` label for the current operation.
- The label format is `op-<step>-<kind>` after setup.
- Same-seed divergence fails hash equality or final snapshot equality.
- Alt-seed equality fails the divergence expect and signals a vacuous trace.
- A wrong trace length fails the forty-two-entry hash suffix expect.
- Missing backbone coverage fails the relevant coverage or counter expect.
- DST filler ops never attempt a known ineligible operation.
- DST ops therefore assert no production rejection path directly.
- Production rejection behavior appears only in section 2.5.
- Materialize conflicts return messages and skip insertion in production.
- The DST backbone asserts an empty conflict list for its fixture.
- NOT ENFORCED by DST: booking-linked registration guards and payment guards.
- NOT ENFORCED by DST: feedback, approval, check-in, and completion flows.
- NOT ENFORCED by schema: unique constraints for slots, participants, and feedback.
- NOT ENFORCED by DST: promotion past five hundred ineligible waitlisted rows.
- NOT ENFORCED in events service: `availableDays` gating for occurrence creation.
- NOT ENFORCED in events service: opening hours and blackout gating.
- NOT ENFORCED for transfer in DST: check-in code rotation after transfer.
- NOT ENFORCED for transfer in DST: form response clearing after transfer.

## 2.5 Enforced invariants not covered by DST

No row in section 2.5 carries an EV identifier.
Each bullet names the production enforcement point only.
DST silence means the simulation never asserts the property.
DST silence must not read as proof of absence in production.

- Booking-managed registrations must reject direct cancel, approve, reject, and transfer calls. Enforcement sits in `registrations.ts:assertNotBookingManaged`. The DST fixture creates no booking and no booking-linked registration.
- Transfer must reject tombstoned, suspended, and non-member target profiles. Enforcement sits in `registrations.ts:transferRegistration`. DST targets always hold active membership in the fixture.
- Transfer must rotate the derived check-in code to the new participant. Enforcement sits in `registrations.ts:transferRegistration` with `shared/checkin.ts:checkInCodeFor`. DST `transferOp` never reads the code field.
- Transfer must clear stored form responses for the old participant. Enforcement sits in the same transfer patch in `registrations.ts`. DST registers without form responses and types without form fields.
- Check-in codes must resolve to exactly one registration per organization. Enforcement sits in `registrations.ts:checkInByCode` with a two-row look-ahead. DST runs no check-in-by-code operation at all.
- Confirm, check-in, attended, and no-show transitions must follow fixed source statuses. Enforcement sits in `registrations.ts:transitionLoadedRegistration` and callers. DST runs no confirm, check-in, attend, or no-show operation.
- Approval-mode registrations must hold no seat before approval. Enforcement sits in `registrations.ts:createRegistrationRecord` and `approvePendingRegistrationRecord`. DST uses open registration mode for the fixture type.
- Reschedule must move flat linked booking lines in the same transaction. Enforcement sits in `occurrences.ts:updateOccurrence` with the bookings line mover. DST creates no booking lines and asserts only `changed` true.
- Reschedule must reject linked time-priced lines and capacity conflicts first. Enforcement sits in `occurrences.ts:updateOccurrence` resource revalidation. DST filler excludes overlapping windows before offering reschedule.
- Occurrence cancel must reject paid, claimed, and net-paid linked bookings first. Enforcement sits in `occurrences.ts:cancelOccurrenceRecord` payment guards. DST creates no bookings and no payments.
- Occurrence completion must cascade non-seated rows to terminal statuses. Enforcement sits in `occurrences.ts:completeOccurrence`. DST runs no completion operation in any scenario.
- Archive must reuse the full occurrence cancel cascade atomically. Enforcement sits in `eventTypes.ts:archiveEventType` with `cancelOccurrenceRecord`. DST archives no event type during the scenario.
- Feedback must open only after completion or scheduled end time. Enforcement sits in `feedback.ts:submitFeedback` with checked-in attendee checks. DST submits no feedback and reads no feedback rows.
- Feedback must allow at most one row per participant per occurrence. Enforcement sits in `feedback.ts:submitFeedback` duplicate lookup. DST creates no feedback fixture rows for exclusion checks.
- Recurrence expansion must reject invalid rules, ranges, and unbounded horizons. Enforcement sits in `shared/schedule.ts:validateRecurrenceRule` and `shared/zonedTime.ts:expandRecurrenceZoned`. DST exercises one valid daily rule with count 6.
- Occurrence windows must use safe timestamps and durations up to thirty-one days. Enforcement sits in `occurrences.ts:assertOccurrenceWindow` and duration constants. DST uses valid one-hour windows in UTC only.
- Event type creation must validate timezone, capacity, duration, and recurrence fields. Enforcement sits in `eventTypes.ts:createEventType` and `assertRecurrenceFields`. DST creates one valid type and patches count directly.
- Capacity shrink must stay at or above live seated registrations. Enforcement sits in `occurrences.ts:updateOccurrence` and `eventTypes.ts:updateEventType`. DST never shrinks capacity below the fixture value 2.
- Promotion must continue in batches past five hundred ineligible rows. Enforcement sits in `registrations.ts:recountAndPromote` with a 5000 absolute bound. DST promotes one eligible row from a three-registration queue.
- Resource capacity must reject over-quantity occurrence windows. Enforcement sits in `occurrences.ts:validateOccurrenceResources` with `canFitQuantity`. DST asserts empty materialize conflicts but creates no conflict.
- Material stock must block occurrence creation when stock reaches zero. Enforcement sits in `occurrences.ts:validateOccurrenceMaterials`. DST keeps both fixture materials above zero always.
- Public reads must hide private and non-clean types from non-staff viewers. Enforcement sits in `eventTypes.ts:getEventTypeForViewer` and occurrence list gates. DST discovery checks one public clean fixture only.
- Registration must reject unavailable, archived, private, and started occurrences. Enforcement sits in `registrations.ts:registerForOccurrence` and `assertEventTypeAvailable`. DST registers only on open public future occurrences.
- Bounded occurrence scans must fail closed or surface truncation explicitly. Enforcement sits in `occurrences.ts:listOccurrenceDocsByOrgWindow` with keyset cursors. DST loads six occurrences and never reaches any scan cap.
- Workshop schedule reads must merge booking and direct attendees without duplicates. Enforcement sits in `workshopEvents.ts:listWorkshopEventsForViewer`. DST calls no workshop schedule endpoint during the scenario.

# 3. Catalog, Inventory, and Pricing

## 3.1 Purpose

This section states actual DST catalog invariants only.
DST means deterministic seeded simulation tests.
Sampled simulation is never a machine proof.
The primary suite is `test/simulation/eventsCatalog.test.ts`.
The bookings suite is `test/simulation/bookings.test.ts`.
Shared helpers live in `test/simulation/harness.ts`.
The harness provides a seeded PRNG with one draw per call.
The harness pins `Date.now()` through a fake clock.
The harness canonicalizes trace data with sorted object keys.
The harness hashes traces with FNV-1a plus an entry-count suffix.
Each suite runs exactly 40 operations per scenario.
Each suite advances the fake clock by one hour per operation.
Each suite rechecks invariants after every operation.
EventsCatalog checks stocks through `assertSyncInvariants`.
EventsCatalog re-quotes a fixed basket through `assertQuoteAndDiscovery`.
Bookings checks stock through `assertInvariants`.
Bookings also checks frozen booking line money and stock flags.
Seat, registration, payment, and refund invariants belong elsewhere.
Moderation lease invariants belong to the moderation section.
Production-only catalog rules appear in section 3.5 instead.
Section 3.5 rows must not be read as DST coverage.
Money in DST quotes uses integer cents.
Stock in DST uses integer milli-units.
DST reviewers must cite the exact helper and assertion label.
DST reviewers must never weaken an invariant to pass a run.

## 3.2 DST invariant table

| ID    | Invariant                                                                                                                              | Enforcement                                                                                                                                                                                    | Verification                                                                                                                                                                             |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CT-01 | Each material row must carry the scenario organization id.                                                                             | Catalog loaders scope materials to the actor organization.                                                                                                                                     | `eventsCatalog.test.ts` `assertSyncInvariants` assertion "material org"; `bookings.test.ts` `assertInvariants` assertion "material org"                                                  |
| CT-02 | Each stock movement row must carry the scenario organization id.                                                                       | Stock writes copy the material organization into every movement.                                                                                                                               | `eventsCatalog.test.ts` `assertSyncInvariants` assertion "movement org"; `bookings.test.ts` assertion "movement org"                                                                     |
| CT-03 | Each snapshot movement must name the scenario material id.                                                                             | Ledger queries filter movements by material id.                                                                                                                                                | `bookings.test.ts` `assertInvariants` assertion "movement material"                                                                                                                      |
| CT-04 | Cached stock must be a safe integer after every operation.                                                                             | Material writes require safe-integer milli values.                                                                                                                                             | `eventsCatalog.test.ts` assertion "stock safe integer"; `bookings.test.ts` assertion "stock safe integer"                                                                                |
| CT-05 | Cached stock must be greater than or equal to zero after every operation.                                                              | Stock movements reject results below zero.                                                                                                                                                     | `eventsCatalog.test.ts` assertion "stock >= 0"; `bookings.test.ts` assertion "stock >= 0"                                                                                                |
| CT-06 | Each movement delta must be a safe integer.                                                                                            | Movement writes require safe-integer milli deltas.                                                                                                                                             | `eventsCatalog.test.ts` `assertSyncInvariants` assertion "movement delta safe integer"                                                                                                   |
| CT-07 | Cached stock must equal the BigInt sum of movement deltas for that material.                                                           | Cache patch and movement insert share one transaction. Initial stock inserts an initial movement.                                                                                              | `eventsCatalog.test.ts` assertion "stock cache == sum(stockMovements)"; `bookings.test.ts` same assertion label                                                                          |
| CT-08 | An `adjustStock` result must equal prior stock plus the submitted delta.                                                               | `applyStockDelta` patches the cache from re-read material state. DST submits only deltas that keep stock non-negative.                                                                         | `eventsCatalog.test.ts` `adjustStockOp` assertion "adjustStock resulting stock"; `bookings.test.ts` `adjustStockOp` same label                                                           |
| CT-09 | Fixed-basket quote line totals must sum to the quote subtotal.                                                                         | `quotePriceBook` sums frozen line totals with checked addition.                                                                                                                                | `eventsCatalog.test.ts` `assertQuoteAndDiscovery` assertion "quote lines sum == subtotal"; `quoteOp` assertion "quote op lines sum"                                                      |
| CT-10 | Fixed-basket subtotal and total must equal 30000 cents.                                                                                | Basket is two flat tickets at 10000 cents plus one workshop line. Workshop line is 1000 setup plus 9000 time cost for 90 minutes. No discount, tax, coupon, deposit, or material term applies. | `eventsCatalog.test.ts` assertions "quote subtotal == fixed basket expectation" and "quote total == subtotal"; `quoteOp` assertion "quote op total" against `EXPECTED_QUOTE_TOTAL_CENTS` |
| CT-11 | Each booking line setup, time, and material components must sum to the line total.                                                     | Booking creation freezes priced component fields on each line.                                                                                                                                 | `bookings.test.ts` `assertInvariants` assertion "line components == line total"                                                                                                          |
| CT-12 | Each booking line total must be greater than or equal to zero.                                                                         | Checked money addition rejects negative line amounts.                                                                                                                                          | `bookings.test.ts` assertion "line total non-negative"                                                                                                                                   |
| CT-13 | Booking material rows for one line must sum to the line material cost.                                                                 | Booking writes freeze per-material line costs with the line.                                                                                                                                   | `bookings.test.ts` assertion "line material rows sum == line material cost"                                                                                                              |
| CT-14 | Each booking total must equal the sum of its line totals.                                                                              | Booking creation and line recompute sum frozen line totals.                                                                                                                                    | `bookings.test.ts` assertion "booking total == sum(bookingLines)"                                                                                                                        |
| CT-15 | A booking must never hold allocated stock and consumed stock together.                                                                 | Booking lifecycle clears one flag before setting the other.                                                                                                                                    | `bookings.test.ts` assertion "stockAllocated/stockConsumed exclusive"                                                                                                                    |
| CT-16 | Net booking allocation movements must equal minus booking material quantity when allocated or consumed, else zero.                     | Booking stock sync writes usage or restore movements under a booking-material reference marker.                                                                                                | `bookings.test.ts` assertion "booking allocation matches flags" with marker sum over `referenceId`                                                                                       |
| CT-17 | Cancelled or rejected bookings must hold no allocation, no consumption, and zero net allocation movements.                             | Cancellation and rejection release allocated stock and clear flags.                                                                                                                            | `bookings.test.ts` assertions "cancelled/rejected stockAllocated false", "cancelled/rejected stock not consumed", and "cancelled/rejected net allocation movements 0"                    |
| CT-18 | Two runs with the primary seed must produce identical trace hashes and final snapshots.                                                | Seeded PRNG draws, fake clock, and canonical trace recording remove nondeterminism.                                                                                                            | `eventsCatalog.test.ts` final test assertions "same-seed trace hash" and "same-seed final invariant snapshot"; `bookings.test.ts` same labels; `harness.ts` `TraceRecorder.hash`         |
| CT-19 | Trace hashes must carry 42 entries and eight lowercase hex digits.                                                                     | Trace contains one setup entry, 40 operation entries, and one final entry.                                                                                                                     | `eventsCatalog.test.ts` hash suffix and format assertions; `bookings.test.ts` same assertions against `EXPECTED_TRACE_ENTRIES`                                                           |
| CT-20 | A different seed must produce a different trace hash.                                                                                  | Seeded operation parameters diverge between primary and alternate seeds.                                                                                                                       | `eventsCatalog.test.ts` assertion "different-seed trace hash diverges"; `bookings.test.ts` same assertion                                                                                |
| CT-21 | Each DST run must execute `adjustStock` and `quotePrices` at least once in EventsCatalog, and `adjustStock` at least once in Bookings. | Fixed backbones include stock adjustment and fixed-basket quote operations.                                                                                                                    | `eventsCatalog.test.ts` coverage loop assertions for "adjustStock" and "quotePrices"; `bookings.test.ts` coverage loop assertion for "adjustStock"                                       |

## 3.3 Flow

```mermaid
flowchart TD
    A["Seed PRNG and fake clock"] --> B["Setup org, materials, resource, price book"]
    B --> C["Run fixed backbone operations"]
    C --> D["Run state-aware filler operations"]
    D --> E["Advance clock one hour per operation"]
    C --> F["loadAll after every operation"]
    D --> F
    E --> F
    F --> G["Snapshot materials and stock movements from DB"]
    G --> H["Assert stock safe, non-negative, cache equals ledger sum"]
    F --> I["Re-quote fixed basket in EventsCatalog"]
    I --> J["Assert lines sum, subtotal and total equal 30000"]
    F --> K["Assert booking allocation flags in Bookings"]
    K --> L["Approve allocates, cancel releases, complete consumes"]
    H --> M["Record semantic trace entry"]
    J --> M
    L --> M
    M --> N{"40 operations complete?"}
    N -->|"No"| D
    N -->|"Yes"| O["Second run with primary seed"]
    O --> P{"Hash and final snapshot equal?"}
    P -->|"No"| X1["Fail determinism assertions"]
    P -->|"Yes"| Q["Alternate seed run"]
    Q --> R{"Hash differs from primary?"}
    R -->|"No"| X2["Fail divergence assertion"]
    R -->|"Yes"| S["DST run passes"]
```

DST run flow:

1. Create the seeded PRNG from the fixed scenario seed.
2. Pin the fake clock to Monday 2030-01-07 09:00 UTC.
3. Create the organization and actor fixtures.
4. Create one resource with quantity total 2.
5. Create material0 with 20000 milli initial stock.
6. Create material1 with 12000 milli initial stock.
7. Create one PHP price book.
8. Add flat ticket item `ticket` at 10000 cents.
9. Add time item `workshop` at 1000 cents setup.
10. Set workshop rate to 6000 cents per hour.
11. Record the setup trace entry at clock offset zero.
12. Run the fixed backbone operations in order.
13. Run state-aware filler operations until 40 operations complete.
14. Advance the fake clock by one hour after each operation.
15. Call `loadAll` after setup and after every operation.
16. Record one semantic trace entry per operation.
17. Record one final trace entry after operation 40.

Stock invariant flow:

1. `loadAll` must load each material row from the database.
2. `loadAll` must load movements by material id index.
3. The battery must assert the material organization id.
4. The battery must assert each movement organization id.
5. The battery must assert safe-integer cached stock.
6. The battery must assert cached stock is never negative.
7. The battery must assert each delta is a safe integer.
8. The battery must sum deltas as BigInt values.
9. The battery must compare the sum with cached stock.
10. Any mismatch must throw with the current `where` label.

Stock operation flow:

1. EventsCatalog picks delta magnitude from the seeded PRNG.
2. EventsCatalog flips a negative delta when stock is too low.
3. Bookings flips a negative delta when stock is too low.
4. The operation asserts the delta itself is non-zero.
5. The operation asserts prior stock plus delta stays non-negative.
6. EventsCatalog submits the delta with a unique `sim-adjust` reference.
7. Bookings submits the delta without a caller reference.
8. The operation asserts result stock equals prior stock plus delta.
9. The next `loadAll` run rechecks cache against the full ledger.
10. Positive deltas use reason `adjustment` in both suites.
11. Negative EventsCatalog deltas use reason `usage`.

Quote operation flow:

1. The fixture basket selects `ticket` with quantity 2.
2. The fixture basket selects `workshop` with 90 duration minutes.
3. The owner queries the active price book through Convex `quote`.
4. The basket submits no discount, tax, coupon, or deposit term.
5. The basket submits no material lines.
6. `quoteOp` must sum returned line totals.
7. The summed lines must equal the returned subtotal.
8. The returned total must equal 30000 cents.
9. Every `loadAll` run repeats the same fixed-basket quote.
10. Quote drift after any operation must fail the current `where` label.

Booking allocation flow:

1. Bookings approval must allocate the booking material quantity.
2. Allocated bookings must show negative net allocation movements.
3. Completion must consume the booking material quantity.
4. Consumed bookings must keep negative net allocation movements.
5. Cancellation must release allocated stock to zero net movements.
6. Rejection must release allocated stock to zero net movements.
7. Reactivation must restore the allocation state for later operations.
8. The battery recomputes quantity from booking material rows.
9. The battery sums movements under the booking-material marker.
10. The battery compares marker sums with allocation flags after every operation.

Frozen line money flow:

1. Job creation must freeze setup, time, and material components.
2. Line components must sum to the frozen line total.
3. Material rows for a line must sum to material cost.
4. Booking total must sum all frozen line totals.
5. The battery must recheck these sums after every operation.
6. Catalog price changes are not exercised inside the DST run.

Determinism flow:

1. Run the full scenario once with primary seed 20261225.
2. Run the full scenario again with primary seed 20261225.
3. Compare trace hashes from `TraceRecorder.hash`.
4. Compare final invariant snapshots for deep equality.
5. Assert the hash ends with the 42-entry count suffix.
6. Assert the hash prefix is eight lowercase hex digits.
7. Assert backbone coverage counts are greater than zero.
8. Run the full scenario once with alternate seed 20261226.
9. Assert the alternate hash differs from the primary hash.
10. Assert the alternate hash also ends with 42 entries.

## 3.4 Failure behavior

1. A DST invariant mismatch must throw at the labeled assertion.
2. The thrown label must name the operation step in `where`.
3. A failed DST run must stop as a test failure.
4. Reviewers must record a real bug instead of weakening invariants.
5. Reviewers must not relax an assertion to make a seed pass.
6. DST operation selection must avoid invalid operations by construction.
7. DST stock deltas must flip positive when stock would go negative.
8. DST stock references must stay unique by counter or marker.
9. DST therefore never asserts insufficient-stock rejection.
10. DST therefore never asserts duplicate-reference rejection.
11. DST therefore never asserts zero-delta rejection through production calls.
12. Bookings DST must avoid direct transitions to claimed or paid states.
13. That avoidance is a known residual in the suite header comment.
14. Production rejection behavior for that residual appears in section 3.5.
15. Fixture occurrences start seven days after the fake clock start.
16. Forty hourly advances must never cross an occurrence start.
17. A crossed occurrence start would change eligible operation selection.
18. A same-seed hash mismatch must fail CT-18 directly.
19. A same-snapshot mismatch must fail CT-18 directly.
20. An alternate-seed hash match must fail CT-20 directly.
21. A wrong trace entry count must fail CT-19 directly.
22. Missing backbone coverage must fail CT-21 directly.
23. Convex production errors during an operation must fail the run.
24. No DST assertion may pass on missing snapshot rows silently.
25. Snapshot loaders use `must` helpers for required fixture rows.

## 3.5 Enforced invariants not covered by DST

The rows below are enforced in production code or proofs.
DST suites do not assert these rows.
DST setup calls may exercise happy paths without asserting these rules.
Readers must not cite DST as evidence for this section.

| ID    | Invariant                                                                                              | Enforcement                                                                                                                                               | Verification                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| PX-01 | A price book must hold at most 500 items. Row 501 must reject before insert.                           | `addPriceItem` checks the bounded row count before insert. Row loads fail closed above 500 rows.                                                          | `eventsCatalogAdversarial` cap test; `subsystem-catalog-kernel` bounds test                  |
| PX-02 | `itemId` must be non-empty after trim and at most 200 chars. Currency must be three uppercase letters. | Item and book validators reject bad values before insert or quote. Stored rows revalidate during quote conversion.                                        | `eventsCatalogAdversarial` itemId test; `subsystem-catalog-kernel` price book tests          |
| PX-03 | Variants must follow a base row and share the base kind. Duplicate item-variant pairs must reject.     | Add, batch, update, and delete paths enforce base and kind rules. "Default" is reserved for base rows.                                                    | `subsystem-catalog-kernel` price item guard tests                                            |
| PX-04 | Flat rows must carry only amount cents. Time rows must carry setup, rate, and unit.                    | Field-shape checks run on writes and stored quote conversion. Unknown kinds and units throw without defaults.                                             | `catalog-review` stored-field tests                                                          |
| PX-05 | Discount, deposit, tax, coupon, and material quote terms must be staff-tier only.                      | Convex quote rejects commercial terms from non-staff actors.                                                                                              | `catalog-review` commercial terms test; `phase2` staff-only regression                       |
| PX-06 | Unknown quote variants must reject instead of pricing as base. NOT ENFORCED in pure kernel             | Convex quote pre-checks stored variants and rejects unknowns. Direct kernel pricing falls back to base for unknown variants.                              | `catalog-review` quote variant test covers the Convex path only                              |
| PX-07 | Archived books must reject writes and quotes. Referenced books must reject archive.                    | Archive checks event type references before status patch. Item and quote paths require active books.                                                      | `subsystem-catalog-kernel` archive tests                                                     |
| PX-08 | Resource quantity total must stay at or above peak committed usage.                                    | Create and update require a positive safe integer. Reduction and out-of-service paths check committed windows first.                                      | `catalog-review` committed usage tests                                                       |
| PX-09 | Resource and material deletion must reject live references. Cancelled bookings must not block.         | Delete guards check joins, occurrences, and booking rows. Zero-quantity material snapshots must not block materials. Guard scans fail closed on overflow. | `subsystem-catalog-kernel` deletion tests; `eventsCatalogAdversarial` cancelled-booking test |
| PX-10 | Non-staff lists must show only clean rows and scan past hidden rows.                                   | Keyset batch scans collect visible rows up to 500. Raw scans above 10000 rows fail closed. DTOs strip moderation and internal stock fields for non-staff. | `subsystem-catalog-kernel` moderation and DTO tests                                          |
| PX-11 | Duplicate stock references must reject. Insufficient stock and overflow must reject distinctly.        | `applyStockDelta` validates reference shape and prior movements. Delta zero rejects before any movement write.                                            | `catalog-review` delta bounds test; `subsystem-catalog-kernel` replay test                   |
| PX-12 | Reconciliation must refuse corrupt ledgers and repair cache only.                                      | Repair refuses unsafe, cross-org, over-2000, and negative sums. Fix mode patches cache and audits. Dry runs never patch.                                  | `subsystem-catalog-kernel` reconcile tests; `catalog-review` corrupt ledger test             |
| PX-13 | Money must be safe integers with checked BigInt arithmetic. Basis-point results must stay in bounds.   | Money helpers reject unsafe values and overflow. Verified helpers carry Dafny contracts for basis-point bounds.                                           | `shared/verification.test.ts` properties; Z3 T1, T2, and T5; `verify:lemma` Dafny proofs     |
| PX-14 | Catalog reads and guard scans must be bounded and fail closed.                                         | Lists cap at 500 rows, bulk ids at 500, ledgers at 2000, and delete scans at 1000. Overflow throws instead of truncating silently.                        | `catalogServiceApi` bounds tests; `subsystem-catalog-kernel` overflow tests                  |
| PX-15 | Price book version must increase on every item change. NOT ENFORCED                                    | Creation sets version 1. No production path increments or checks version.                                                                                 | Code inspection of `service/priceBooks.ts`; no version test exists                           |
| PX-16 | Schema must reject negative money and negative stock values. NOT ENFORCED at schema level              | Schema uses unconstrained number fields. Service and kernel validators perform all rejection.                                                             | Boundary routing tests limit table writers; no schema rejection test exists                  |

# 4. Bookings, Payments, and Lifecycle

## 4.1 Purpose

This section states invariants that deterministic simulation suites assert.
Section 4.2 lists only invariants asserted by DST suites.
Section 4.5 lists production invariants that DST suites do not assert.

The primary DST suite is `test/simulation/bookings.test.ts`.
That suite runs one seeded scenario with exactly 40 operations.
A fixed backbone executes 18 milestone operations first.
Seeded filler operations fill the remaining operation slots.
The clock advances exactly one hour before each operation.
Each operation loads a full snapshot and reruns the invariant battery.
The battery lives in `assertInvariants` inside the simulation file.
Inline operation helpers assert replay and stock-adjustment results directly.

A secondary suite is `test/simulation/outbox.test.ts`.
That suite asserts booking cascades through domain event ordering.
It also asserts dead-letter blocking and zero-drift reconciliation.
Shared helpers live in `test/simulation/harness.ts`.
The harness provides seeded randomness, fake clocks, and trace hashing.

DST results provide sampled evidence under fixed seeds only.
The bookings suite uses seeds 20261225 and 20261226.
Same-seed runs must reproduce the trace hash and final snapshot.
Different-seed runs must produce a different trace hash.
No DST invariant statement claims proof for all possible inputs.

Production code remains in `convex/bookings/service/*.ts`.
Domain tables remain bookings, lines, materials, payments, and intents.
Section 4.5 maps those production rules outside DST coverage.
Readers must not cite DST rows as coverage for section 4.5 rules.

## 4.2 Invariant table

| ID    | Invariant                                                                  | Enforcement                                                            | Verification                                                     |
| ----- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| BK-01 | Material, movements, bookings, and occurrence must share one organization. | Org-scoped service loads reject foreign rows in every path.            | Bookings DST `assertInvariants` org labels.                      |
| BK-02 | Material stock cache must be a safe integer and never negative.            | Catalog stock deltas reject insufficient stock movements.              | Bookings DST `assertInvariants` stock labels.                    |
| BK-03 | Stock cache must equal the BigInt sum of movement deltas.                  | Catalog writes cache and movement rows in one transaction.             | Bookings DST `assertInvariants` ledger-total label.              |
| BK-04 | Line components must sum to the frozen line total.                         | Line creation and repricing compute totals from components.            | Bookings DST `assertInvariants` component label.                 |
| BK-05 | Every frozen line total must be non-negative.                              | Money helpers reject negative component and total values.              | Bookings DST `assertInvariants` line-total label.                |
| BK-06 | Material row costs must sum to the line material cost.                     | Material repricing sums per-row round-half-up costs.                   | Bookings DST `assertInvariants` material-cost label.             |
| BK-07 | Booking total must equal the sum of its line totals.                       | Creation sums lines; edits recompute totals atomically.                | Bookings DST `assertInvariants` invoice label and create totals. |
| BK-08 | Every payment amount must be a positive safe integer.                      | Payment recording validates amounts before inserting rows.             | Bookings DST `assertInvariants` payment-amount label.            |
| BK-09 | Refund rows must be recorded and link to same-booking payments.            | Refund service inserts recorded rows with related payment identifiers. | Bookings DST `assertInvariants` refund labels.                   |
| BK-10 | Recorded refunds per payment must not exceed that payment amount.          | Refund guard sums recorded refunds before each insert.                 | Bookings DST `assertInvariants` per-payment refund label.        |
| BK-11 | `totalPaidCents` must equal recorded payments minus recorded refunds.      | Payment mutations recompute cached totals from streamed rows.          | Bookings DST `assertInvariants` recorded-net label.              |
| BK-12 | `totalPaidCents` must stay between zero and booking total inclusive.       | Remaining-balance caps reject payments above the total.                | Bookings DST `assertInvariants` totalPaid bound labels.          |
| BK-13 | Committed net must stay between zero and booking total inclusive.          | Caps count unverified rows and subtract non-void refunds.              | Bookings DST `assertInvariants` committed-net labels.            |
| BK-14 | Paid or claimed bookings must show `totalPaidCents` equal to total.        | System paid transitions require full recorded coverage first.          | Bookings DST `assertInvariants` paid-covered label.              |
| BK-15 | Stock allocated and stock consumed flags must never both hold.             | Completion clears allocated when setting consumed in one patch.        | Bookings DST `assertInvariants` flag-exclusivity label.          |
| BK-16 | Booking allocation movements must match allocated or consumed flags.       | Approve allocates full quantity; complete consumes without restore.    | Bookings DST `assertInvariants` allocation-matches-flags label.  |
| BK-17 | Cancelled or rejected bookings must hold zero net allocation.              | Release transitions restore stock and clear allocated flags.           | Bookings DST `assertInvariants` terminal-allocation labels.      |
| BK-18 | Occurrence registered count must equal live seat-holding registrations.    | Registration writes maintain the occurrence counter atomically.        | Bookings DST `assertInvariants` registered-count label.          |
| BK-19 | Live seats and registered count must never exceed capacity.                | Registration capacity checks run inside the creating transaction.      | Bookings DST `assertInvariants` capacity labels.                 |
| BK-20 | Scheduled future occurrences with spare seats must hold no waitlist.       | Seat assignment promotes waitlist rows before opening spare seats.     | Bookings DST `assertInvariants` waitlist label.                  |
| BK-21 | Stock adjustment results must equal prior stock plus the delta.            | Catalog adjustment returns the post-adjustment cached stock value.     | Bookings DST `adjustStockOp` result-stock assertion.             |
| BK-22 | Exact refund replays must return the original refund row only.             | Keyed lookup precedes amount guards and returns existing rows.         | Bookings DST `refundOp` replay branch assertions.                |
| BK-23 | Same-seed runs must reproduce trace hash and final snapshot.               | Seeded harness owns randomness, clock, and canonical traces.           | Bookings DST determinism test; harness `TraceRecorder.hash`.     |
| BK-24 | Backbone coverage must hit every milestone operation kind.                 | Fixed backbone runs before any seeded filler operation.                | Bookings DST coverage loop over fifteen operation kinds.         |
| BK-25 | Booking effects must process only after dependent state rows succeed.      | Outbox lanes order state rows before effect rows per aggregate.        | Outbox DST `assertOrdering` state-before-effect checks.          |
| BK-26 | Dead-lettered state must block effects, cascades, and notifications.       | Processor leaves dependent effects untouched until state succeeds.     | Outbox DST per-tick dead-letter blocking assertions.             |
| BK-27 | Requeued cascades must cancel the linked booking exactly once.             | Successful state processing triggers the single cascade handler.       | Outbox DST final dead-booking and notification assertions.       |
| BK-28 | Per-tick success sequences and counts must match processor results.        | Processor returns counts for the same consumed snapshot rows.          | Outbox DST monotonic-sequence and count-delta assertions.        |
| BK-29 | Runs must reach quiescence with every event consumed.                      | Retry scheduling eventually consumes or dead-letters every row.        | Outbox DST liveness and final-consumption assertions.            |
| BK-30 | Reconciliation must report zero drift and zero unresolved items.           | Reconciliation repairs drift and reports remaining unresolved counts.  | Outbox DST `expectZeroDrift` fix and rerun assertions.           |
| BK-31 | Pending moderation must retry booking creation events without leaking.     | Effect handlers retry pending rows until moderation clears.            | Outbox DST final pending-attempts and clean-status assertions.   |

Notes on DST assertion scope:

- `assertInvariants` runs after setup, before and after key operations.
- The main loop reruns `assertInvariants` after every operation.
- `paymentTotalsFor` derives recorded and committed nets from rows.
- `bookingMaterialQuantity` derives expected allocation quantities from rows.
- `liveSeatCount` counts registered, confirmed, checked-in, and attended rows.
- Inline create helpers assert fixture totals for jobs and events.
- The bookings DST never requests direct paid or claimed transitions.
- Paid status can arise only through auto-transition after coverage.
- Filler operations run only when the current state permits them.
- Filler amounts never exceed remaining committed balance by construction.
- Filler stock deltas never drive cached stock below zero.
- One material and one capacity-two occurrence bound the seat path.

## 4.3 Flow

Bookings DST operation flow:

```mermaid
flowchart TD
    A[Setup org, material, prices<br/>create job0 and job1] --> B[Approve job0<br/>allocate stock]
    B --> C[Participant payment<br/>unverified row]
    C --> D[Staff payment on job1<br/>recorded row]
    D --> E[Staff confirms payment0]
    E --> F[Partial refund payment1]
    F --> G[Exact refund replay<br/>dedupe check]
    G --> H[Adjust material stock]
    H --> I[Create job2]
    I --> J[Reject, reactivate, approve]
    J --> K[Cancel, reactivate, approve]
    K --> L[Complete job2<br/>consume stock]
    L --> M[Create event booking]
    M --> N[Approve then cancel event]
    N --> O[Seeded filler ops<br/>to 40 total ops]
    O --> P[Assert invariants after op]
    P --> O
```

Numbered backbone steps:

1. Setup inserts one organization, one owner, and three participants.
2. Setup creates one material with 20000 milliunits initial stock.
3. Setup creates job0 and job1 as pending service jobs.
4. Approve job0 and allocate the job material quantity once.
5. Participant zero records an unverified payment on job0.
6. Owner records a staff payment directly on job1.
7. Owner confirms the unverified participant payment row.
8. Owner partially refunds the recorded staff payment row.
9. Owner replays that refund with identical supplied keys.
10. Replay must return the original refund identifier unchanged.
11. Replay must add no new row to the refund ledger.
12. Owner adjusts material stock by one seeded delta value.
13. Participant creates job2 with a seeded material quantity.
14. Owner rejects job2 and reactivates it into pending.
15. Owner approves job2 and then cancels job2 again.
16. Owner reactivates job2, approves job2, and completes job2.
17. Participant two creates an event booking on the occurrence.
18. Owner approves the event booking and cancels it afterward.
19. Seeded filler operations continue until forty operations complete.
20. The battery rechecks stock, invoice, payment, and seat invariants.
21. Same-seed reruns must reproduce hash and final snapshot exactly.
22. Alternate-seed runs must diverge from the primary trace hash.

Refund replay flow:

```mermaid
flowchart LR
    A[Backbone refundPartial] --> B[Store refund id and keys]
    B --> C[Backbone refundReplay]
    C --> D{Keys resolve<br/>to same refund?}
    D -->|yes| E[Return same refund id]
    E --> F[Refund row count unchanged]
    D -->|no| G[Insert new refund row]
```

1. `refundOp` counts refunds for the target payment before calling.
2. The owner call supplies reference and client request keys.
3. The service stores the new refund identifier for replay.
4. The replay operation resubmits identical keys and amount.
5. The helper asserts the returned identifier equals the stored identifier.
6. The helper asserts the refund row count stays unchanged.

Outbox cascade flow:

```mermaid
flowchart LR
    A[Seed dead state row] --> B[Effect stays untouched]
    B --> C[Booking stays uncancelled]
    C --> D[Staff requeues event]
    D --> E[State succeeds first]
    E --> F[Effect runs and cancels booking]
    F --> G[One cancellation notification]
    G --> H[Zero-drift reconciliation]
```

## 4.4 Failure behavior

DST failures must fail tests loudly and precisely.
Assertion labels name the invariant and operation context.
The suite must record real bugs instead of weakening invariants.
Seeded helpers must never weaken checks after a failure.
Filler eligibility avoids known residuals outside the asserted battery.

Known DST residuals and exclusions:

- The suite never requests claimed transitions directly.
- The suite never requests paid transitions directly.
- Filler payments use only currently payable bookings.
- Filler approvals require stock sufficient for the quantity.
- Filler refunds require positive remaining refundable balance.
- Filler stock adjustments keep cached stock non-negative.
- The seat path exercises one participant and one occurrence.
- The seat path uses capacity two and no waitlist competition.
- Payment intents never appear in the bookings DST scenario.
- Line add, update, pricing, and delete operations never run.
- Void, mark-paid, and metadata amendment operations never run.
- Keyless refund calls never run in the bookings DST scenario.
- Foreign-registration adoption cases never run in the bookings scenario.

Outbox DST failure behavior is equally strict:

- Older rows must finish before newer aggregate rows succeed.
- State rows must succeed before dependent effect rows succeed.
- Dead-lettered state must freeze dependent effect rows completely.
- Linked bookings must resist cascade cancellation while state fails.
- Cancellation notifications must stay absent while state fails.
- Final runs must consume every event within the tick bound.
- Final snapshots must retain exactly one archived-org skip.
- Final snapshots must retain one dead-letter run per lane.
- Reconciliation reruns must write zero additional audit rows.

Production failure behavior contrasts with DST exclusions.
Production services throw `ConvexError` from guard clauses.
Convex rolls back the whole mutation transaction after any throw.
Section 4.5 states production-only guards and known gaps.
Readers must not infer production coverage from DST assertions.

## 4.5 Enforced invariants not covered by DST

This section lists production rules without DST battery assertions.
The bookings DST asserts none of the rules in this section.
Outbox DST likewise asserts none of the rules in this section.
Code references name the enforcing production module for each rule.

| ID   | Invariant                                                                   | Enforcement                                                             | DST status                                            |
| ---- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------- |
| P-01 | Booking totals must respect paid, committed, and reserved floors.           | `lines.ts` recompute rejects totals below every floor.                  | Absent from DST; line edits never run.                |
| P-02 | Lifecycle edges must follow per-kind workflow actor rules.                  | `lifecycle.ts` evaluates declarative workflows and guards.              | Absent from DST; only eligible transitions run.       |
| P-03 | Participants must never approve their own bookings.                         | Lifecycle resolves owners to participant actor kind.                    | Absent from DST; owner performs approvals.            |
| P-04 | Service-job approval must satisfy the maker-assignment guard.               | Guard requires distinct assignee or org-admin actor.                    | Absent from DST; setup assigns the owner.             |
| P-05 | Assignees must be active staff-tier non-participants.                       | Assignment rejects participants, suspensions, and inactive memberships. | Absent from DST; no invalid assignment runs.          |
| P-06 | Only system actors may enter paid through lifecycle rules.                  | Workflow rules restrict paid targets to system actors.                  | Absent from DST; no direct paid requests run.         |
| P-07 | Positive totals must show full recorded coverage before paid.               | Paid gate streams recorded net and throws when short.                   | Absent from DST; the gate itself never rejects.       |
| P-08 | Paid entry lacks a direct open-reservation check; NOT ENFORCED directly.    | Payment caps prevent reservations at full coverage indirectly.          | Absent from DST; payment intents never run.           |
| P-09 | Foreign registrations must never transfer between bookings.                 | Seat sync adopts only unlinked legacy registration rows.                | Absent from DST; one participant owns the seat.       |
| P-10 | Payments must respect committed plus reserved remaining balance.            | Shared payment kernel caps records and intent creation.                 | Absent from DST; filler amounts stay within balance.  |
| P-11 | Unverified rows count toward caps but never toward coverage.                | Committed and recorded sums use different status filters.               | Absent from DST; no over-cap attempt runs.            |
| P-12 | Payments require pending, approved, or completed status.                    | Record and confirm services reject every other status.                  | Absent from DST; filler selects payable bookings.     |
| P-13 | Cancelled occurrences must block payment recording and confirmation.        | Payment services throw when the occurrence is cancelled.                | Absent from DST; occurrence remains scheduled.        |
| P-14 | Streaming aggregates must skip poison history in 500-row batches.           | `paymentMath.ts` streams payments and intents by keyset cursor.         | Absent from DST; histories stay far below caps.       |
| P-15 | Listing helpers must fail closed past the 1000-row child cap.               | Bounded listing helpers assert caps before DTO materialization.         | Absent from DST; snapshot loads collect all rows.     |
| P-16 | Payment reference replays must dedupe before status guards.                 | Org-mode-reference lookup precedes balance and status checks.           | Absent from DST; payment references stay unique.      |
| P-17 | Direct submissions must not squat reserved intent references.               | Recording scans provider references before inserting payments.          | Absent from DST; payment intents never run.           |
| P-18 | Confirmation must move only unverified rows into recorded status.           | Confirm service rejects recorded and void rows explicitly.              | Absent from DST; only valid confirmations run.        |
| P-19 | Only unverified payment rows may enter void status.                         | Void service rejects recorded payments and refund rows.                 | Absent from DST; void never runs.                     |
| P-20 | Keyless refund replays cannot dedupe; NOT ENFORCED without keys.            | Keyless refund generation creates a unique reference per call.          | Absent from DST; refunds always carry keys.           |
| P-21 | Refunds uncovering paid bookings must revert paid to completed.             | Refund service transitions paid bookings after recomputation.           | Absent from DST; backbone refunds stay partial.       |
| P-22 | Claimed bookings must reject new refunds and metadata amendments.           | Refund and amendment services throw for claimed bookings.               | Absent from DST; claimed transitions never run.       |
| P-23 | Mark-paid must record remaining balance or amend the latest row.            | Ledger scan selects record, amend, zero-total, or rejection.            | Absent from DST; mark-paid never runs.                |
| P-24 | Intent transitions must follow requiresAction-to-terminal edges only.       | Payment kernel transition table gates every intent operation.           | Absent from DST; payment intents never run.           |
| P-25 | Intent creation must reserve balance for fifteen minutes.                   | Creation caps amounts and stamps the expiry timestamp.                  | Absent from DST; payment intents never run.           |
| P-26 | Expired intents reserve nothing and must never settle.                      | Reservation sums and settlement both check expiry lazily.               | Absent from DST; payment intents never run.           |
| P-27 | Proactive intent expiry transitions are absent; NOT ENFORCED.               | Expired rows remain requiresAction until later operations touch them.   | Absent from DST; no intent rows exist.                |
| P-28 | Settlement must link exactly one matching recorded payment.                 | Settlement validates provenance and patches the link atomically.        | Absent from DST; payment intents never run.           |
| P-29 | Creation cardinality caps must reject before persisting rows.               | Creation checks 1000-row caps before the first insert.                  | Absent from DST; scenarios stay far below caps.       |
| P-30 | Client request keys must replay only within creator scope.                  | Creator-scoped indexes resolve replays and reject foreign reuse.        | Absent from DST; booking creation keys never repeat.  |
| P-31 | Line timestamps must stay within the JavaScript Date range.                 | Window guards cap absolute timestamps and 31-day durations.             | Absent from DST; fixture windows stay near the clock. |
| P-32 | Money math must use safe-integer and BigInt verified helpers.               | Kernel helpers guard sums, products, and round-half-up division.        | Absent from DST; amounts stay small and exact.        |
| P-33 | Deleted materials must break release conservation; NOT ENFORCED on release. | Allocation throws; release skips missing materials silently.            | Absent from DST; the material always exists.          |
| P-34 | Terminal entry must set a twenty-four-hour archival deadline.               | Lifecycle patches deadlines for cancelled, rejected, and claimed.       | Absent from DST; deadline values never asserted.      |
| P-35 | Booking purge at archival deadlines is absent; NOT ENFORCED.                | Outbox schedules linked chat archival only after deadlines.             | Absent from DST; no purge assertion exists.           |
| P-36 | Payment DTOs must strip storage identifiers and flagged proofs.             | DTO builder resolves gateway files and omits flagged refs.              | Absent from DST; snapshot reads bypass DTOs.          |
| P-37 | Preset workflow equivalence is absent; NOT ENFORCED.                        | Lifecycle workflows govern production; presets lack equivalence checks. | Absent from DST; preset graphs never execute.         |

# 5. Outbox, Reconciliation, and Schedules

## 5.1 Purpose

This section states only DST-asserted invariants in Section 5.2.
DST means deterministic seeded simulation tests.
Production-only invariants appear in Section 5.5.
Section 5.2 rows cite one DST assertion each.
Section 5.3 describes DST ticks and operations only.
Section 5.4 describes DST-observed failure behavior only.

The main DST suite runs a seeded outbox scenario.
File `test/simulation/outbox.test.ts` drives public APIs per tick.
Each tick advances a fake clock by 30 seconds.
Each tick runs seeded actions and then flushes scheduled work.
Each tick snapshots all `domainEvents` rows afterward.
Each tick asserts ordering, blocking, counts, and sequence order.
The suite stops at quiescence or at 48 ticks maximum.
Primary seed is 20261225 and alternate seed is 20261226.
Random actions run only during the first 12 ticks.
Processor limit per DST tick is 50 rows.

The simulation is sampled execution, not a proof.
File header states that scope explicitly at lines 1 to 3.
Quint determinism checks add model-level sampled evidence.
File `test/simulation/quintDeterminism.test.ts` runs all specs.
Relevant here is `spec/phase7-protocol.qnt` outbox modeling.
Quint runs use 10 samples and 30 steps maximum.
Quint determinism asserts no violation and trace equality.
Quint assertions do not prove production code properties.

DST scenario backbone:

- Shop creates organization, price book, and event type.
- Bookings and occurrences use public mutation APIs.
- Booking `Bpend` starts with pending moderation status.
- Occurrence `Odead` carries a seeded split cancel pair.
- Seeded state payload carries an invalid actor profile id.
- Archived organization event arrives at a seeded tick.
- Seeded reschedule moves main occurrence at a seeded tick.
- Random approve, update, payment, create, and cancel actions run.

## 5.2 Invariant table

| ID    | Invariant                                                   | Enforcement                                                       | Verification                                               |
| ----- | ----------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------- |
| OB-01 | Effect success must follow older effect terminal state.     | Lane gate defers effects behind older effects.                    | `outbox.test.ts` `assertOrdering` lines 264 to 273         |
| OB-02 | Effect success must follow dependent state success.         | State lane gates effects at or before sequence.                   | `outbox.test.ts` `assertOrdering` lines 274 to 280         |
| OB-03 | State success must follow older state terminal state.       | State lane preserves per-aggregate FIFO order.                    | `outbox.test.ts` `assertOrdering` lines 282 to 291         |
| OB-04 | New successes must increase sequence per aggregate lane.    | Processor emits rows in enforced sequence order.                  | `outbox.test.ts` lines 782 to 791 per tick                 |
| OB-05 | Snapshot successes must equal processor processed count.    | Processor returns processed count per tick run.                   | `outbox.test.ts` lines 774 to 777 per tick                 |
| OB-06 | Snapshot dead-letters must equal processor dead count.      | Processor returns dead-lettered count per tick run.               | `outbox.test.ts` lines 778 to 781 per tick                 |
| OB-07 | Dead state must leave dependent effect attempts at zero.    | Ordering gate blocks effect while state dead-letters.             | `outbox.test.ts` lines 730 to 733 per tick                 |
| OB-08 | Dead state must leave dependent effect unconsumed.          | Ordering gate blocks consumption before state success.            | `outbox.test.ts` lines 734 to 737 per tick                 |
| OB-09 | Dead state must not cascade-cancel linked booking yet.      | State handler runs only after state row succeeds.                 | `outbox.test.ts` lines 750 to 753 per tick                 |
| OB-10 | Dead state must send zero cancel notifications yet.         | Effect handler runs only after state row succeeds.                | `outbox.test.ts` lines 754 to 757 per tick                 |
| OB-11 | Seeded invalid state must dead-letter exactly once.         | Invalid payload fails until attempt limit triggers dead-letter.   | `outbox.test.ts` lines 722 to 724 and line 966             |
| OB-12 | Requeue payload fix must let both lanes succeed once.       | Requeue resets row and ordering gate admits state first.          | `outbox.test.ts` lines 683 to 696 and lines 967 to 968     |
| OB-13 | Scenario must reach quiescence within 48 ticks.             | Processor drains work under repeated 30-second ticks.             | `outbox.test.ts` lines 814 to 831                          |
| OB-14 | Final snapshot must consume every event row.                | Processor plus requeue drain all seeded rows eventually.          | `outbox.test.ts` lines 836 to 839                          |
| OB-15 | Final snapshot must leave no dead-lettered row.             | Requeued state succeeds and clears dead status.                   | `outbox.test.ts` lines 840 to 843                          |
| OB-16 | `Bpend` created row must record at least two attempts.      | Pending moderation gate throws retryable errors until clean.      | `outbox.test.ts` lines 852 to 855                          |
| OB-17 | `Bpend` moderation must end in clean status.                | Seeded tick flips moderation from pending to clean.               | `outbox.test.ts` lines 636 to 645 and lines 870 to 872     |
| OB-18 | Linked `Bdead` booking must end cancelled after requeue.    | State handler cascades after successful requeued state row.       | `outbox.test.ts` lines 873 to 875                          |
| OB-19 | Eve must receive exactly one cancel notification finally.   | Effect handler runs once after state success only.                | `outbox.test.ts` lines 876 to 879                          |
| OB-20 | Archived row must consume as skip with zero attempts.       | Archived check consumes row without handler success path.         | `outbox.test.ts` lines 119 to 125 and line 965             |
| OB-21 | Stock drift and unresolved counts must stay zero.           | Reconciliation compares stock cache with ledger sum.              | `outbox.test.ts` lines 882 and 886, runs at 900 and 907    |
| OB-22 | Seat drift and unresolved counts must stay zero.            | Reconciliation compares registered count with seat-holding total. | `outbox.test.ts` lines 883 and 887, runs at 900 and 907    |
| OB-23 | Paid drift and unresolved counts must stay zero.            | Reconciliation compares paid total with net recorded payments.    | `outbox.test.ts` lines 884 and 888, runs at 900 and 907    |
| OB-24 | Claims drift must stay zero in both runs.                   | Reconciliation checks claims against live entities.               | `outbox.test.ts` line 885, runs at 900 and 907             |
| OB-25 | Errors, truncation, and continuation flags must stay clear. | Bounded org scan completes without truncation in DST scenario.    | `outbox.test.ts` lines 889 to 891, runs at 900 and 907     |
| OB-26 | Idempotent reconciliation rerun must write zero audits.     | Repair helpers skip writes when values already match.             | `outbox.test.ts` line 908                                  |
| OB-27 | Same primary seed must reproduce identical trace hash.      | Seeded RNG and fake clock drive deterministic tick actions.       | `outbox.test.ts` lines 955 to 957                          |
| OB-28 | Same primary seed must reproduce identical final snapshot.  | Fresh instance reruns identical seeded scenario exactly.          | `outbox.test.ts` lines 958 to 960                          |
| OB-29 | Alternate seed must diverge from primary trace hash.        | Different seeded draws change ticks, actions, or timings.         | `outbox.test.ts` lines 970 to 974                          |
| OB-30 | Phase 7 Quint model must report no violation sampled.       | Quint simulator checks model invariants on sampled traces.        | `quintDeterminism.test.ts` lines 195 to 200 and 238 to 242 |
| OB-31 | Same-seed Quint traces and stdout must match exactly.       | Seeded simulator emits deterministic canonical ITF traces.        | `quintDeterminism.test.ts` lines 202 to 205 and 224 to 234 |
| OB-32 | Different-seed Quint traces and hash must diverge.          | Different simulator seed samples different model traces.          | `quintDeterminism.test.ts` lines 243 to 248                |
| OB-33 | Quint capture must yield two multi-state traces per spec.   | Simulator writes two ITF traces with real state sequences.        | `quintDeterminism.test.ts` lines 216 to 223                |

## 5.3 Flow

### DST tick flow

```mermaid
flowchart TD
    A["Seed RNG draws tick parameters"] --> B["Create shop, occurrences, bookings"]
    B --> C["Inject Bpend pending moderation"]
    C --> D["Inject Odead split cancel pair"]
    D --> E["Tick starts: set fake clock"]
    E --> F["Run seeded tick actions"]
    F --> G["Process events with limit 50"]
    G --> H["Flush scheduled functions"]
    H --> I["Snapshot all domainEvents rows"]
    I --> J["Assert ordering OB-01 to OB-04"]
    J --> K["Assert dead blocking OB-07 to OB-10"]
    K --> L["Assert counts and sequences OB-05 OB-06"]
    L --> M["Record semantic trace entry"]
    M --> N{"Quiescent within 48 ticks"}
    N -->|"no"| E
    N -->|"yes"| O["Assert final rows OB-13 to OB-15"]
    O --> P["Assert scenario outcomes OB-16 to OB-20"]
    P --> Q["Reconcile fix run OB-21 to OB-25"]
    Q --> R["Reconcile idempotent rerun OB-26"]
    R --> S["Compare seed traces OB-27 to OB-29"]
```

1. Harness draws pending-flip tick from range 2 to 5.
2. Harness draws archived-event tick from range 3 to 9.
3. Harness draws reschedule tick from range 4 to 8.
4. Harness draws requeue delay from range 1 to 3 ticks.
5. Setup creates main occurrence and dead occurrence handles.
6. Setup creates bookings `B0`, `B1`, `B2`, `Bpend`, and `Bdead`.
7. Setup patches `Bpend` moderation status to pending.
8. Setup registers Eve for dead occurrence.
9. Setup patches dead occurrence status to cancelled.
10. Setup inserts state row with invalid actor payload.
11. Setup inserts effect row with valid actor payload.
12. Tick loop sets fake clock to start plus tick offset.
13. Tick flips `Bpend` to clean at drawn flip tick.
14. Tick inserts archived organization event at drawn tick.
15. Tick reschedules main occurrence at drawn reschedule tick.
16. Tick fixes dead payload and requeues at scheduled tick.
17. Ticks before 12 run one or two random actions.
18. Random actions approve, update, pay, create, or cancel.
19. Processor runs with current tick time and limit 50.
20. Harness flushes scheduled functions after processor run.
21. Harness snapshots rows sorted by creation order.
22. Harness calls `assertOrdering` for current snapshot.
23. Harness checks dead blocking only when state dead-letters.
24. Harness compares snapshot counts against processor counts.
25. Harness checks strictly increasing success sequences per lane.
26. Harness records actions, successes, dead-letters, and skips.
27. Loop breaks only when all quiescence conditions hold.
28. Final assertions check consumption, outcomes, and notifications.
29. Reconciliation runs org-scoped with fix true and limit 100.
30. Second reconciliation rerun must report zero audits written.

### Quint determinism flow

1. Harness parses main module name from each spec file.
2. Harness runs Quint with seed 12345 twice.
3. Each run uses 10 samples and 30 steps maximum.
4. Each run requests two ITF traces per simulation.
5. Harness strips volatile trace metadata fields.
6. Harness canonicalizes traces and computes trace hashes.
7. Harness asserts both runs report no violation found.
8. Harness asserts normalized stdout matches across runs.
9. Harness asserts canonical traces and hashes match.
10. Harness runs Quint again with seed 99999.
11. Harness asserts other-seed traces and hash diverge.
12. Phase 7 spec participates in the same spec loop.

## 5.4 Failure behavior

DST failure behavior starts with seeded fault injection.
Invalid actor payload makes dead state handler fail repeatedly.
Header describes backoff ladder 30, 60, 120, and 240 seconds.
DST code asserts dead-letter outcome, not each backoff value.
Per-tick assertions fail the test on any ordering breach.
Per-tick assertions fail the test on count mismatch.
Per-tick assertions fail the test on sequence regression.
Dead state observation schedules requeue after drawn delay.
While dead-lettered, effect attempts must stay at zero.
While dead-lettered, Eve cancel notifications must stay zero.
While dead-lettered, linked booking must stay not cancelled.
Payload fix plus requeue unblocks state and effect lanes.
Final attempts for both dead rows must equal one.
Final snapshot must contain zero dead-lettered rows.
Pending moderation makes `Bpend` retry before clean flip.
DST asserts at least two attempts, not leak absence per tick.
Archived event consumes as skip with archived error marker.
Archived skip uses zero attempts in DST success accounting.
Random action failures would surface as mutation test failures.
Reconciliation failures would surface as nonzero drift counts.
Reconciliation errors array must stay empty in both runs.
Truncation flag must stay false in both DST reconciliation runs.
Continuation flag must stay false in both DST runs.
Rerun audit count must equal zero after first fix run.
Same-seed hash mismatch fails determinism assertions immediately.
Different-seed hash equality would fail divergence assertion.
Quint violation text absence fails model-level DST assertions.

## 5.5 Enforced invariants not covered by DST

Production invariants below lack direct DST assertion coverage.
Verification cites production code or non-DST unit tests.
Gaps stay marked NOT ENFORCED explicitly in this subsection.

| ID    | Invariant                                                  | Enforcement                                              | Verification                                           |
| ----- | ---------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------ |
| PR-01 | Outbox must own every `domainEvents` access.               | Only outbox service uses direct table access.            | `convex/outbox/service/*`; code search                 |
| PR-02 | Emitter must remain sole production row creator.           | `emitDomainEvent` inserts all new lane rows.             | `emitter.ts`; `outboxLanes.test.ts`                    |
| PR-03 | NOT ENFORCED: dummy seed bypasses emitter directly.        | `admin/dummyData.ts` inserts one row directly.           | Code search; seed path only                            |
| PR-04 | Sequence must increase monotonically per aggregate.        | Emitter reads latest sequence and adds one.              | `emitter.ts`; `outboxLanes.test.ts:164`                |
| PR-05 | Split rows must share one sequence value.                  | Emitter computes sequence once per logical event.        | `emitter.ts`; `outboxLanes.test.ts:164`                |
| PR-06 | Cancel event must split effect and state rows.             | Split set contains only `occurrence.cancelled`.          | `lanes.ts`; `outboxLanes.test.ts:164`                  |
| PR-07 | Split rows must insert effect row first.                   | Lane array order is effect, then state.                  | `lanes.ts`; compatibility readers                      |
| PR-08 | Selection must reserve fair slots per lane.                | Allocator shares slots and redistributes unused quota.   | `outbox.ts`; `outboxLanes.test.ts:884`                 |
| PR-09 | Retry selection must not starve under fresh inflow.        | Separate subgroup queries merge retry-first alternating. | `outbox.ts`; `outboxLanes.test.ts:990`, `:1085`        |
| PR-10 | Legacy undefined lane must normalize to effect.            | `normalizeLane` maps undefined lane to effect.           | `lanes.ts`; `outboxLanes.test.ts:1176`                 |
| PR-11 | Legacy missing sequence must normalize to zero.            | `normalizeSequence` maps undefined sequence to zero.     | `lanes.ts`; `outboxLanes.test.ts:1176`                 |
| PR-12 | Deferral must not consume handler attempts.                | Ordering skip returns before handler execution.          | `outbox.ts`; `outboxLanes.test.ts:232`                 |
| PR-13 | Truncated ordering scans must defer fail-closed.           | Scan cap 500 forces deferral on excess rows.             | `outbox.ts`; `outboxLanes.test.ts:748`                 |
| PR-14 | Handlers must recheck live aggregate state.                | Handlers compare status, window, and payment state.      | `handlers.ts`; phase unit tests                        |
| PR-15 | Flagged moderation must skip content effects.              | Moderation gate returns null for flagged bookings.       | `handlers.ts`; moderation unit tests                   |
| PR-16 | Archived existing org skip must write audit.               | Audit action is `domainEvent.skipped`.                   | `outbox.ts`; audit unit assertions                     |
| PR-17 | NOT ENFORCED: missing org receives no skip audit.          | Audit writes only when organization row exists.          | `outbox.ts:262`; gap review                            |
| PR-18 | NOT ENFORCED: undefined org bypasses archived check.       | Archived check requires defined organization id.         | `outbox.ts:251`; gap review                            |
| PR-19 | Handler writes must commit or roll back together.          | Handler, fanout, and consume share one mutation.         | `outbox.ts:364`; transaction semantics                 |
| PR-20 | Webhook fanout must run only on effect lane.               | State lane resolves `enqueueWebhooks: false`.            | `outbox.ts:215`; effect unit tests                     |
| PR-21 | Retry backoff must follow shared exponential schedule.     | Attempts use `retryBackoffSeconds(attempts - 1)`.        | `outbox.ts:411`; shared unit tests                     |
| PR-22 | Fifth failure must dead-letter with audit.                 | Attempts at least five set dead-letter marker.           | `outbox.ts:402`; `outboxLanes.test.ts:597`             |
| PR-23 | Requeue must require authorized same-org actor.            | Policy gate is `session.manage` per organization.        | `outbox.ts:434`; wrapper tests                         |
| PR-24 | Requeue must reset attempts and write audit.               | Patch clears counters and writes requeued audit.         | `outbox.ts:443`; `outboxLanes.test.ts:331`             |
| PR-25 | Staff list must expose metadata only, never payloads.      | Allowlist DTO excludes payload and snapshot fields.      | `outbox.ts:516`; list tests                            |
| PR-26 | Handler subscans must throw on truncation.                 | Caps are 500 lines, 500 bookings, 1000 registrations.    | `handlers.ts`; handler unit tests                      |
| PR-27 | Reschedule must move flat lines eagerly in transaction.    | `updateOccurrence` moves lines before emitting event.    | `occurrences.ts:1358`; phase 7 unit tests              |
| PR-28 | NOT ENFORCED: schema lacks sequence uniqueness constraint. | Monotonicity relies on emitter transaction logic only.   | `schema.ts:552`; gap review                            |
| PR-29 | NOT ENFORCED: emitter accepts unregistered event types.    | Handler lookup fails only during later processing.       | `emitter.ts`; `outbox.ts:352`; gap review              |
| PR-30 | Reconciliation must honor cursor and budget bounds.        | Page cap 25 and read cap 10000 bound each run.           | `service.ts:62`; `reconciliation.test.ts` cursor tests |
| PR-31 | Dry run must not mutate rows or write audits.              | `fix: false` branches skip repairs and audits.           | `service.ts`; `reconciliation.test.ts:470`             |
| PR-32 | NOT ENFORCED: dry run does not auto-continue cursors.      | Scheduler continuation runs only when fix is true.       | `service.ts:1506`; gap review                          |
| PR-33 | Repairs must write per-organization audit rows.            | Actions use `reconciliation.*Repaired` names.            | `service.ts`; `reconciliation.test.ts` audit tests     |
| PR-34 | Corrupt expected values must stay unpatched.               | Unsafe or negative values become unresolved only.        | `service.ts:538`; `reconciliation.test.ts:660`         |
| PR-35 | NOT ENFORCED: unknown claim liveness keeps claims.         | Unknown cases count liveness unknown and keep claim.     | `service.ts:1003`; claims unit tests                   |
| PR-36 | Daily crons must avoid minute zero schedules.              | Daily minutes are 5, 15, 35, and 45.                     | `crons.ts`; `reconciliation.test.ts:1751`              |
| PR-37 | Cron batches must stay bounded per invocation.             | Outbox default 50; purges use explicit limits.           | `crons.ts`; `outbox.ts:470`                            |
| PR-38 | NOT ENFORCED: pending count caps at 201 rows.              | Due count scan takes at most 201 rows.                   | `outbox.ts:197`; gap review                            |
| PR-39 | NOT ENFORCED: Quint phase 7 omits failure paths.           | Model omits retry, dead-letter, and lane failure paths.  | `phase7-protocol.qnt:86`; spec review                  |

# 6. Files, Moderation, and Content

## 6.1 Purpose

Section 6.2 lists only invariants that DST suites assert.
The primary DST suite is `test/simulation/filesModeration.test.ts`.
The shared harness is `test/simulation/harness.ts`.
Production-only invariants appear separately in Section 6.5.
The DST suite must never claim production coverage beyond executed ops.

The DST scenario builds one organization and seeded file handles.
A fixed backbone runs 24 milestone operations first.
Seeded filler operations fill the scenario to 30 operations.
The fake clock starts at Monday 2026-01-05 09:00 UTC.
Time advances only through explicit deterministic clock steps.
A fake provider answers from markers inside moderation inputs.
Markers select clean, flagged, flaky, or dead outcomes.
Flaky markers fail once and then return clean verdicts.
Dead markers fail three times and then return clean verdicts.
The harness supplies mulberry32 seeded randomness and trace hashing.
The harness pins `Date` only and leaves real timers active.
Trace entries contain semantic fields without raw identifiers.

The DST scenario after every operation reloads full state.
The loader collects records, claims, tasks, blobs, and refs.
The loader also fetches file status rows through the public query.
The invariant battery then checks every loaded record.
Setup, every operation, and final state all receive checks.
The skipped-bypass test also calls the same invariant battery.

The DST MIME corpus is a subset only.
Specs cover nine MIME types from seeded picks.
Image mode covers PNG, JPEG, and WebP specs.
Text mode covers SVG, OBJ, glTF JSON, and STEP specs.
Filename mode covers PDF and MP4 specs.
The production allowlist contains 25 MIME types total.
Section 6.5 records the exhaustive production corpus claim.

## 6.2 Invariant table

Scope rules follow.

- Table rows cite DST files and DST assertion labels.
- Enforcement names the production mechanism behind each assertion.
- Verification names exact assertion messages or test expectations.
- `assertInvariants` in the DST file checks rows FM-01 to FM-18.
- Operation assertions in the DST file check rows FM-19 to FM-29.
- Skipped-bypass assertions check rows FM-30 to FM-32.
- Determinism assertions check rows FM-33 to FM-36.
- Scenario-scoped wording limits claims to states DST reaches.

| ID    | Invariant                                                                    | Enforcement                                                      | Verification                                                                                                                        |
| ----- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| FM-01 | Flagged record status must imply flagged moderation status                   | `applyFileModeration` sets both fields on flagged outcomes       | `simulation/filesModeration.test.ts` `assertInvariants`: `flagged status implies flagged moderation`                                |
| FM-02 | Eligibility must equal clean, or skipped under the explicit bypass           | `expectedEligible` mirrors `isFileEligible` with live flag       | `assertInvariants`: `isFileEligible` equals `expectedEligible`                                                                      |
| FM-03 | `resolveFileRef` must return no ref exactly for flagged records              | Resolver returns null when either status field is flagged        | `assertInvariants`: `ref missing iff flagged`                                                                                       |
| FM-04 | Non-flagged records must expose a URL exactly when eligible                  | Resolver sets URL only for eligible records                      | `assertInvariants`: `servable iff eligible`                                                                                         |
| FM-05 | Status DTO rows must mirror record status, moderation, and eligibility       | `getFileStatuses` projects fields from each loaded record        | `assertInvariants`: `status row present`; `status DTO eligible`; `status DTO status`; `status DTO moderationStatus`                 |
| FM-06 | Each file must hold at most one claim row per claiming entity                | Claim path matches existing entity rows before insert            | `assertInvariants`: `at most one claim row per entity`                                                                              |
| FM-07 | Flagged records hold no claims in states DST reaches                         | Claim path rejects flagged records before any insert             | `assertInvariants`: `flagged holds no claims`                                                                                       |
| FM-08 | Non-flagged claimed status must hold exactly with at least one claim         | `syncRecordToClaims` projects status from live claim rows        | `assertInvariants`: `claimed iff >=1 claim`                                                                                         |
| FM-09 | Legacy owner fields must equal the oldest remaining claim                    | Projection picks oldest claim by claim ordering fields           | `assertInvariants`: `legacy type == oldest claim`; `legacy id == oldest claim`                                                      |
| FM-10 | Unclaimed records must clear both legacy owner fields                        | Projection clears owner fields at zero live claims               | `assertInvariants`: `unclaimed legacy type cleared`; `unclaimed legacy id cleared`                                                  |
| FM-11 | Every claim row must reference an existing file record                       | Scenario claim inserts reference loaded record ids               | `assertInvariants`: `claim row file exists`                                                                                         |
| FM-12 | Each file must hold at most one pending moderation task                      | Enqueue and retry supersede competing pending tasks              | `assertInvariants`: `at most one pending task`                                                                                      |
| FM-13 | Snapshot tasks for records must have fileRecord target type                  | Snapshot filters tasks; file enqueue creates fileRecord tasks    | `assertInvariants`: `task target type`                                                                                              |
| FM-14 | Non-pending tasks must clear lease and texts                                 | Queue writers patch terminal tasks without lease or texts        | `assertInvariants`: `terminal task lease cleared`; `terminal task texts cleared`                                                    |
| FM-15 | Set pointers must reference an existing non-superseded task for the record   | Enqueue, retry, abandon, and purge maintain record pointers      | `assertInvariants`: `pointer task exists`; `pointer task target`; `pointer task not superseded`                                     |
| FM-16 | Pending pointer tasks must match pending records and sole pending tasks      | Enqueue sets pending status with the pointer task together       | `assertInvariants`: `pending task => pending record`; `pending task is the pointer`; `cleared pointer => no pending task`           |
| FM-17 | Terminal pointer task status must mirror record moderation status            | Queue result writers patch record and task to one status         | `assertInvariants`: `terminal task mirrors record`                                                                                  |
| FM-18 | Missing blobs must belong only to records flagged on both fields             | Flagged sole-owner apply deletes the bound blob                  | `assertInvariants`: `blob deleted only for flagged record`                                                                          |
| FM-19 | Keyed uploads must track pending records with pointers and spec MIME         | `trackUpload` inserts pending record and enqueues file task      | `uploadOp`: `tracked pending with provider key`; `durable task pointer set`; `mime`                                                 |
| FM-20 | Due unleased workers call provider once; blocked workers call never          | Lease claim gates processing on due time and lease expiry        | `runWorkerOp`: `processed worker calls provider once`; `unclaimed worker makes no provider call`                                    |
| FM-21 | Blocked workers must leave record moderation and task attempts unchanged     | Unclaimed tasks return before provider or outcome writes         | `runWorkerOp`: `unclaimed worker leaves record`; `unclaimed worker leaves attempts`                                                 |
| FM-22 | Lease claims must return a deadline exactly 60 seconds after now             | `claimModerationTask` applies `MODERATION_LEASE_MS`              | `leaseOp`: `lease deadline`; backbone lease-then-worker steps                                                                       |
| FM-23 | Clean and flagged markers must mirror verdicts on record and task            | Provider marker selects verdict; queue applies through pointer   | `runWorkerOp`: `clean`; `task clean`; `flagged`; `task flagged`                                                                     |
| FM-24 | Flagged marker processing must delete the sole-owner blob                    | Flagged apply deletes blob without live sibling records          | `runWorkerOp`: `flagged blob deleted`; final snapshot flagged blob check                                                            |
| FM-25 | Flaky first failure must stay pending with bounded first backoff             | Failure writer schedules retry after the first delay             | `runWorkerOp`: `flaky first attempt pending`; `flaky backoff`; `flaky backoff bounded`; `flaky retry clean`                         |
| FM-26 | Dead failures must back off, then fail terminally at attempt three           | Failure writer increments attempts and exhausts at three         | `runWorkerOp`: `dead attempt pending`; `dead attempts`; `dead backoff`; `dead task failed`; `dead attempts 3`; `dead record failed` |
| FM-27 | Staff retry must reopen failed records and supersede the old task            | `retryFileModeration` enqueues a fresh pending task              | `retryFailedOp`: `retry scheduled`; `retry reopens pending`; `retry repoints task`; `old task superseded`                           |
| FM-28 | Purge must delete exactly terminal tasks older than the DST cutoff           | `purgeModerationTasks` deletes terminal rows and clears pointers | `purgeOp`: `purge deleted count`; post-purge `assertInvariants` pointer rows                                                        |
| FM-29 | Operations must return exact claim and release outcomes for expected cases   | Claim and release services return counts or classified errors    | `claimOp` and `releaseOp`: `claim returns the file`; `unexpected claim error`; `rejection kind`; `released count`                   |
| FM-30 | Skipped uploads without bypass must stay hidden, unservable, and unclaimable | Missing key settles skipped; eligibility stays fail-closed       | Skipped test: `skipped`; no pointer; `isFileEligible` false; URL rejects; claim rejects `skipped`                                   |
| FM-31 | Skipped records must become servable and claimable only under exact bypass   | `ALLOW_UNMODERATED_FILES=true` gates skipped eligibility         | Skipped test bypass stage: eligible true; URL resolves; claim succeeds; bypass-off ineligible again                                 |
| FM-32 | Queued tasks without a key must settle skipped without provider calls        | File worker applies `skipped` through the durable task           | Skipped test queued stage: provider not called; task `skipped`; pointer retained                                                    |

Determinism rows follow.

| ID    | Invariant                                                               | Enforcement                                              | Verification                                                                                                                                        |
| ----- | ----------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| FM-33 | Same seed must reproduce trace hash and final snapshot exactly          | Seeded RNG, fake clock, and canonical trace recorder     | Determinism test: `same-seed trace hash`; `same-seed final invariant snapshot`                                                                      |
| FM-34 | Different seed must diverge in trace hash with 32 trace entries         | Alternate seed drives different filler and MIME choices  | Determinism test: `different-seed trace hash diverges`; hash suffix `:32`                                                                           |
| FM-35 | Backbone coverage must include eight operation kinds and four markers   | Backbone fixes milestone operations before seeded filler | Determinism test: `coverage for upload`, `runWorker`, `claim`, `claimRejected`, `release`, `leaseModeration`, `retryFailed`, `purgeModerationTasks` |
| FM-36 | Final files must number five to ten with live and deleted blobs present | Scenario uploads five backbone files plus bounded filler | Determinism test: file-count bounds; `live blobs survive`; `flagged sole-owner blob deleted`                                                        |

## 6.3 Flow

```mermaid
flowchart TD
  A["Seed scenario and fake clock"] --> B["Upload clean, flagged, flaky, dead"]
  B --> C["Track pending record with task pointer"]
  C --> D["Run worker operation"]
  D --> E{"Task due and unleased?"}
  E -- "No" --> F["No provider call, no state change"]
  E -- "Yes" --> G{"Marker outcome"}
  G -- "Clean" --> H["Record and task clean"]
  G -- "Flagged" --> I["Record and task flagged, blob deleted"]
  G -- "Flaky or dead transient" --> J["Pending with backoff"]
  J --> D
  G -- "Dead third failure" --> K["Task and record failed"]
  K --> L["Staff retry repoints pending task"]
  L --> D
  H --> M["Claim or release operation"]
  I --> M
  F --> M
  M --> N["Lease block and expiry reclaim"]
  N --> O["Purge terminal moderation tasks"]
  O --> P["Assert invariants after every operation"]
  P --> Q["Compare same-seed and alternate-seed traces"]
```

Numbered DST steps follow.

1. Setup creates one organization and three claim entities.
2. Setup loads state and runs the invariant battery.
3. The backbone uploads clean file0 through `trackUpload`.
4. The backbone uploads flagged file1 through `trackUpload`.
5. The backbone uploads flaky file2 through `trackUpload`.
6. The backbone uploads clean lease subject file3.
7. The backbone uploads dead file4 through `trackUpload`.
8. Each upload asserts pending status, pointer, and MIME.
9. The worker processes file0 and asserts clean outcomes.
10. The worker processes file1 and asserts flagged outcomes.
11. The worker processes file2; first attempt stays pending.
12. The clock advances past backoff and retries file2.
13. Entity0 claims file0 and the claim returns one file.
14. Entity1 claim on file0 rejects as already-claimed.
15. Entity0 claims cleaned file2 after the retry.
16. The worker runs file4 three times with advancing clock.
17. Attempt timings assert bounded delays from the delay schedule.
18. The third dead failure asserts failed task and record.
19. Staff retry asserts scheduled, pending, repointed, and superseded.
20. The worker processes retried file4 and asserts clean outcomes.
21. A lease operation claims file3 task for 60 seconds.
22. The leased worker asserts zero provider calls and unchanged attempts.
23. The clock advances past lease expiry and worker succeeds.
24. Entity0 releases file0 and the release count equals one.
25. Entity1 claims released file0 successfully afterward.
26. Purge deletes terminal tasks and asserts the exact count.
27. Entity0 claim on flagged file1 rejects as flagged.
28. Seeded filler picks eligible uploads, workers, claims, and releases.
29. Every operation reloads state and reruns invariant assertions.
30. Final state records one trace entry per operation plus setup.
31. The same seed reruns and compares hash and final snapshot.
32. The alternate seed reruns and asserts a different hash.
33. The skipped test checks direct skipped and queued skipped paths.

## 6.4 Failure behavior

Provider failures follow.

- Flaky first calls throw transient errors from the fake provider.
- Flaky records stay pending after the first provider failure.
- First backoff assertions allow the first delay plus one-second skew.
- Dead calls throw transient errors on attempts one through three.
- Dead attempt one and two stay pending with growing delays.
- Dead attempt three marks task failed with attempts equal three.
- Dead attempt three also marks the record moderation failed.
- Staff retry after dead-letter creates a new pending pointer.
- The fourth dead-marker call returns clean after staff retry.
- Processed worker calls must increase provider counts by exactly one.
- Blocked worker calls must keep provider counts exactly unchanged.

Lease failures follow.

- Lease operations assert deadline equality at now plus 60 seconds.
- Active leases block worker processing without provider calls.
- Blocked workers leave record moderation status unchanged.
- Blocked workers leave task attempts unchanged.
- Clock advances past stored due times before retry workers.
- Clock advances past lease expiry before reclaim workers.
- The invariant battery still checks pointer integrity during blocks.

Claim failures follow.

- Second-entity claims on claimed files reject as already-claimed.
- Flagged-file claims reject with the flagged error kind.
- Unexpected claim errors fail the DST operation immediately.
- Expected claim rejections must match the classified error kind.
- Successful claims must return exactly one claimed file.
- Held-claim releases in DST operations must return count one.
- The battery asserts refcounts after every claim operation.

Purge failures follow.

- Purge operations use max age zero and limit 100.
- Expected deletions count terminal tasks created before now.
- Purge assertions compare the returned deleted count exactly.
- Post-purge invariant checks require live pointer targets.
- Post-purge invariant checks forbid pending tasks without pointers.
- The DST purge does not exercise file or intent purge.

Coverage gaps in DST follow.

- Shared-blob sibling deletion is NOT ENFORCED by this DST suite.
- Tampered claim projection refusal is NOT ENFORCED by this DST suite.
- Secondary-holder release preservation is NOT ENFORCED by this DST suite.
- Rejected-upload deletion and stale intents are NOT ENFORCED here.
- Cross-organization claim rejection is NOT ENFORCED by this DST suite.
- Generic text queue and chat tasks are NOT ENFORCED here.
- Exhaustive MIME survival is NOT ENFORCED beyond nine DST specs.

## 6.5 Enforced invariants not covered by DST

Section 6.5 lists production enforcement outside DST reach.
Rows use PF identifiers to avoid DST table confusion.
Each row cites production tests or code paths honestly.
NOT ENFORCED rows name known production scope limits.

| ID    | Invariant                                                                    | Enforcement                                                               | Verification                                                          |
| ----- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| PF-01 | Server metadata must govern upload size and MIME type                        | `resolveUploadMetadata` plus `validateUploadMetadata` fail closed         | `subsystem-files-moderation.test.ts` metadata cases                   |
| PF-02 | New uploads must create at most one record per blob                          | `insertTrackedUpload` dedupes only same-uploader pending retries          | `subsystem-files-moderation.test.ts`; `rejectedUploadCleanup.test.ts` |
| PF-03 | Rejected blobs must face durable action deletion and intent resolution       | Two-phase `trackUploadAction` commits intent before validation            | `rejectedUploadCleanup.test.ts` rejected and stale-intent cases       |
| PF-04 | Stale pending intents must expire without deleting tracked blobs             | `purgeOrphanedFiles` sweeps intents older than the grace cutoff           | `rejectedUploadCleanup.test.ts` stale sweep case                      |
| PF-05 | Every allowed MIME must survive sniff plus planner without permanent failure | Planner covers all 25 allowlist types across sniff outcomes               | `fileMimeComposition.test.ts` exhaustive corpus                       |
| PF-06 | Shared blobs must survive while any live sibling record references them      | `blobHasLiveOwnerElsewhere` guards flagged deletion and purge deletion    | `fileMimeComposition.test.ts` shared-blob cases                       |
| PF-07 | Tampered claim projections must refuse release                               | `releaseMatchedClaim` checks projection against live claim rows           | `fileClaimsRefcount.test.ts` tamper refusal case                      |
| PF-08 | Secondary-holder release must preserve remaining claims                      | Release deletes matching rows only and resyncs the oldest projection      | `fileClaimsRefcount.test.ts` secondary-holder cases                   |
| PF-09 | Reconciliation must repair duplicate, orphaned, dead, and stale claims       | `reconcileFileClaims` runs bounded paginated structural repairs           | `fileClaimsRefcount.test.ts` reconciliation cases                     |
| PF-10 | Adapter transitions must reopen terminal outcomes only through pending       | Strict adapter matrices gate queue target writes                          | `moderationReviewFixes.test.ts` transition cases                      |
| PF-11 | Adapter organization checks must reject or no-op foreign target writes       | Adapter load and write guards compare organization identifiers            | `moderationIntegrityAdversarial.test.ts` organization cases           |
| PF-12 | Generic text queue must reject fileRecord targets                            | File adapter disables generic queue and throws on text gathering          | `moderationUnification.test.ts` fileRecord rejection case             |
| PF-13 | File tasks must use the dedicated magic-byte pipeline                        | Worker sniffs bounded samples and sends filename plus content items       | `moderationDurableIntegration.test.ts` dispatch case                  |
| PF-14 | Chat messages must use durable commsMessage moderation tasks                 | Send path enqueues pending messages through `enqueueTargetModeration`     | `moderationDurableIntegration.test.ts` chat cases                     |
| PF-15 | File purge must respect grace, flagged retention, and batch bounds           | Pending grace defaults 24 hours; flagged retention is 30 days             | `subsystem-files-moderation.test.ts` purge cases                      |
| PF-16 | Task purge must respect age validation and bounded batch limits              | Age must be non-negative; limit range is one through 1,000                | `subsystem-files-moderation.test.ts` purge cases                      |
| PF-17 | Client DTOs must exclude storage ids and hide non-staff moderation data      | Allowlist DTOs plus `stripModerationMetadata` for non-staff readers       | `dtoAllowlistBoundary.test.ts`; `subsystem-files-moderation.test.ts`  |
| PF-18 | Staff file lists must enforce organization and uploader visibility           | `canStaffSeeRecord` checks org tags, suspension, and default organization | `subsystem-files-moderation.test.ts` admin queue cases                |
| PF-19 | Direct helper transitions remain permissive and NOT ENFORCED strictly        | Direct matrices allow every non-self transition for internal helpers      | `convex/lib/moderationState.ts` matrix review                         |
| PF-20 | Legacy direct file mode remains NOT ENFORCED as a durable task               | Legacy mode guards task-managed rows but retries by scheduler attempt     | `convex/filesGateway/service/files.ts` legacy-path review             |
| PF-21 | Omitted-organization probe reads remain NOT ENFORCED for legacy callers      | Unscoped adapter loads probe active organizations by design               | `convex/content/service/moderationTargets.ts` probe-path review       |

# 7. Comms, Notify, Webhooks, and Providers

## 7.1 Purpose

This section lists invariants that DST suites actually assert.
DST means deterministic seeded simulation suites under `test/simulation/`.
Section 7.2 cites only DST operations and DST assertions.
Section 7.5 lists production invariants outside DST coverage.
Section 7.5 rows must not read as DST-proved claims.
Sampled simulation proves sampled traces only, never all inputs.
The suites label stateful models as sampled, fixed-seed checks.
No row below claims formal proof from simulation alone.

DST coverage for this subsystem comes from three suites.
Suite `identityComms.test.ts` drives identity and comms together.
Suite `outbox.test.ts` drives outbox ordering and effects.
Suite `quintDeterminism.test.ts` drives Quint seeded traces.
Phase 4 and phase 6 Quint specs run inside that suite.
For Quint, DST asserts no-violation plus determinism only.
DST does not assert named Quint model invariants separately.
DST does not promote Quint model internals to handler invariants.
Handler rows below need a direct simulation assertion each.

Scope includes Convex chat under `convex/comms/**`.
Scope includes notification code under `convex/notify/**`.
Scope includes webhook code under `convex/webhooks/**`.
Scope includes HTTP routing in `convex/http.ts`.
Scope includes worker schedules in `convex/crons.ts`.
Scope includes typed configuration in `convex/lib/config.ts`.
Scope includes provider adapters in `convex/lib/providers/**`.
Owned tables include conversations, members, threads, and messages.
Owned tables include reads, presence, notifications, and deliveries.
Owned tables include webhook endpoints and webhook deliveries.

## 7.2 Invariant table

Rows CN-01 to CN-19 state DST-asserted invariants only.
Enforcement names the DST operation or probe that exercises code.
Verification names the DST file and the exact assertion.
A probe that runs without a count floor stays labelled as such.
Section 7.5 holds every other production invariant.

| ID    | Invariant                                                             | Enforcement                                                                                     | Verification                                                                                                                                                   |
| ----- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CN-01 | Tombstoned actors must be rejected from comms queries.                | DST drives `listConversations` as tombstoned user `u7` after every operation.                   | `identityComms.test.ts` `assertInvariants` rejects `/Account deleted/`; final test asserts `tombstoneRejected > 0`.                                            |
| CN-02 | Suspended memberships must be rejected from comms queries.            | DST drives `listConversations` for each suspended non-banned membership after every operation.  | `identityComms.test.ts` `assertInvariants` rejects `/Account suspended/`; counter bumps, with no final `> 0` floor asserted.                                   |
| CN-03 | Unexpired timed bans must be rejected from comms queries.             | DST drives `listConversations` for each currently banned user after every operation.            | `identityComms.test.ts` `assertInvariants` rejects `/Account suspended/`; final test asserts model `banLifted > 0` only.                                       |
| CN-04 | Removed org members must lose comms organization access.              | DST probes the last removed member, then sweeps every removed pair at the end.                  | `identityComms.test.ts` rejects `/Not a member of this organization/` in probe and final sweep; no final `> 0` floor asserted.                                 |
| CN-05 | Cross-org actors must not list or read another org room.              | DST drives B-only sentinel `u5` against org A list and org A thread reads.                      | `identityComms.test.ts` rejects member and room errors; final test asserts `crossOrgRejected > 0`.                                                             |
| CN-06 | Non-clean and flagged message content must stay hidden in DTOs.       | DST lists messages after flagging via `applyMessageModeration`; final sweep lists every thread. | `identityComms.test.ts` `assertModerationHidden` asserts empty content, zero files, null fileUrl; flagged text absent; final test asserts `flaggedHidden > 0`. |
| CN-07 | System messages must deduplicate by org-scoped idempotency key.       | DST posts twice to the booking thread with same key and different second content.               | `identityComms.test.ts` `opSystemMessage` asserts first `deduplicated: false`, second same `messageId` with `deduplicated: true`.                              |
| CN-08 | Identity and comms simulation must reproduce per seed.                | DST runs seeds 1234 twice and seed 9876 once on fresh instances.                                | `identityComms.test.ts` asserts equal repeated hash and trace, diverged other hash, `opsRun >= 50`, required kinds succeed, trace lacks raw emails.            |
| CN-09 | Outbox effects must respect per-aggregate lane and sequence order.    | DST snapshots `domainEvents` after each 30s `processDomainEvents` tick.                         | `outbox.test.ts` `assertOrdering` plus strict sequence increase; snapshot success and dead counts equal processor counts each tick.                            |
| CN-10 | A dead-lettered state row must block dependent effect work.           | DST checks the split cancelled pair while the state row stays dead-lettered.                    | `outbox.test.ts` asserts effect `attempts` 0 and `consumedAt` 0, linked booking not cancelled, Eve cancelled notifications 0.                                  |
| CN-11 | Pending-moderation booking effects must retry until clean.            | DST flips booking `Bpend` from pending to clean at a seeded tick.                               | `outbox.test.ts` final asserts `booking.created` attempts at least 2 and moderation status `clean`.                                                            |
| CN-12 | Requeued dead-letter lanes must succeed and emit one notification.    | DST repairs payload, requeues the state row, then runs ticks to quiescence.                     | `outbox.test.ts` final asserts linked booking cancelled and exactly 1 Eve `occurrence.cancelled` notification.                                                 |
| CN-13 | Archived-org events must consume as skips without handler attempts.   | DST injects one archived-org effect event at a seeded tick.                                     | `outbox.test.ts` classifies consumed rows with `attempts` 0 and archived error; final snapshot asserts `archivedSkips` 1.                                      |
| CN-14 | Outbox scenarios must reach quiescence with no dead-letter rows left. | DST runs at most 48 ticks of 30s with seeded random actions.                                    | `outbox.test.ts` asserts quiescent true, final every row consumed, final no row dead-lettered.                                                                 |
| CN-15 | Reconciliation must report zero drift and idle on rerun.              | DST runs `runReconciliation` with `fix: true` twice at final clock.                             | `outbox.test.ts` asserts zero drift, unresolved, and errors twice; rerun asserts `auditsWritten` 0.                                                            |
| CN-16 | Outbox simulation must reproduce per seed.                            | DST runs seed 20261225 twice and seed 20261226 once on fresh instances.                         | `outbox.test.ts` asserts equal repeated hash and final snapshot, diverged alt hash, dead-letter run counts 1.                                                  |
| CN-17 | Phase 4 Quint runs must report no violation.                          | DST runs `spec/phase4-protocol.qnt` at seeds 12345 and 99999.                                   | `quintDeterminism.test.ts` asserts exit 0 and output contains `No violation found` for both runs.                                                              |
| CN-18 | Phase 6 Quint runs must report no violation.                          | DST runs `spec/phase6-protocol.qnt` at seeds 12345 and 99999.                                   | `quintDeterminism.test.ts` asserts exit 0 and output contains `No violation found` for both runs.                                                              |
| CN-19 | Quint traces must reproduce per seed and diverge across seeds.        | DST runs each spec twice at seed 12345 and once at seed 99999.                                  | `quintDeterminism.test.ts` asserts identical normalized stdout, traces, and hash per seed; diverged other-seed traces and hash.                                |

Notes on assertion strength follow.
CN-02, CN-03, and CN-04 probes lack final count floors.
The probes still assert rejection whenever the state exists.
CN-03 lift counts come from the simulation clock model.
DST does not directly assert restored access after ban expiry.
CN-06 messages run with test text bypass enabled.
DST flags messages by direct moderation application only.
DST never calls the OpenAI moderation provider path.
CN-07 covers system messages only, not user sends.
CN-11 asserts retry count and final clean status only.
DST asserts no direct Bpend notification absence check.
CN-17 and CN-18 assert the no-violation string only.
DST lists no named phase 4 or phase 6 invariant separately.
DST promotes no Quint model internal to a handler invariant.

## 7.3 Flow

### 7.3.1 Flow diagram

Solid nodes mark DST-simulated paths.
Dashed production nodes lack DST simulation coverage.
Provider delivery and webhook dispatch stay dashed.
Egress, revision, and aging stages stay dashed too.

```mermaid
flowchart TD
  A[Invite accept suspend ban ops] --> B[Conversation and message ops]
  B --> C[System-message and flag ops]
  C --> D[Post-op invariant probes]
  D --> E{Probe rejects or hides?}
  E -->|yes| F[Continue seeded op loop]
  E -->|no| G[Fail simulation test]
  H[Booking and occurrence ops] --> I[Domain events committed]
  I --> J[30s tick processDomainEvents]
  J --> K[Snapshot ordering asserts]
  K --> L{Dead state blocks effect?}
  L -->|yes| M[Assert zero effect attempts]
  L -->|no| N[Continue to quiescence]
  N --> O[Reconcile zero drift twice]
  P[Seeded quint run] --> Q{No violation found?}
  Q -->|yes| R[Compare traces per seed]
  Q -->|no| G
  S[Notify queue delivery] -.-> T[Resend provider send]
  T -.-> U[Provider status reconcile]
  V[Webhook fanout enqueue] -.-> W[Lease claim authorize]
  W -.-> X[Egress resolved-IP gate]
  X -.-> Y[Signed webhook POST]
```

### 7.3.2 DST comms flow steps

1. Setup creates two orgs and seeded pool users.
2. Setup accepts initial members in both orgs.
3. Setup tombstones dedicated user `u7` by auth delete.
4. Setup creates private rooms and one booking room.
5. Setup posts booking link through entity helpers.
6. Each run advances the fake clock by seeded minutes.
7. The deck shuffles invite, accept, and message ops.
8. The deck also shuffles suspend, ban, and removal ops.
9. The deck includes system-message and flag-message ops.
10. Successful ops create conversations, threads, or messages.
11. `opSystemMessage` posts twice with one idempotency key.
12. `opFlagMessage` flags one tracked clean message.
13. `opExpireInvite` asserts expired invites reject early.
14. After every op, `assertInvariants` runs all probes.
15. Probes reject tombstoned, suspended, and banned actors.
16. Probes reject removed members and cross-org sentinel.
17. Probes hide non-clean DTO content and flagged text.
18. Mop-up runs any required kind without a success.
19. Final sweep checks removed pairs and every thread.
20. Seed 1234 repeats and must match hash and trace.
21. Seed 9876 must diverge and meet count floors.

### 7.3.3 DST outbox and Quint flow steps

1. Setup creates shop, occurrences, and bookings.
2. Setup patches `Bpend` to moderation `pending`.
3. Setup seeds the split dead-letter cancelled pair.
4. Seeded ticks flip, archive, and reschedule at fixed points.
5. Early ticks run seeded approve and payment actions.
6. Each tick advances 30 seconds on the fake clock.
7. Each tick calls `processDomainEvents` with limit 50.
8. Each tick flushes scheduled functions after processing.
9. Each tick snapshots all `domainEvents` rows.
10. `assertOrdering` checks lane and sequence rules.
11. Tick checks compare snapshot counts to run counts.
12. Dead-state ticks assert blocked effect attempts stay 0.
13. Dead-state ticks assert no Eve cancelled notification.
14. A seeded delay later repairs and requeues state.
15. Later ticks must cascade-cancel the linked booking.
16. Later ticks must emit exactly one Eve notification.
17. The loop ends only at full consumption quiescence.
18. Reconciliation with fix must report zero drift twice.
19. Seed 20261225 repeats with identical hash and snapshot.
20. Seed 20261226 must diverge from the primary hash.
21. Quint runs phase 4 and phase 6 at fixed seeds.
22. Quint asserts exit 0 and `No violation found` only.
23. Quint compares normalized stdout, traces, and hashes.

### 7.3.4 Production-only flow steps: not DST-simulated

1. Production outbox handlers post system messages.
2. Production handlers enqueue notifications by org key.
3. The notify cron delivers due pending notifications.
4. Delivery rechecks quiet hours, membership, and opt-out.
5. The Resend adapter sends through the provider component.
6. Provider events patch monotonic delivery status rows.
7. Daily reconciliation polls due provider statuses.
8. Aging counters park stale reconciliation rows as done.
9. Webhook fanout inserts revision-capturing delivery rows.
10. Webhook claim leases due pending and failed rows.
11. Authorize rechecks revision, snapshot, and lease token.
12. Egress resolves hostnames and validates public addresses.
13. Dispatch signs the envelope and posts without redirects.
14. Recording applies backoff or dead-letter by attempt.

Steps 3 to 14 above lack DST simulation coverage.
Steps 1 and 2 run inside outbox DST tick processing.
DST asserts ordering and counts for those handlers only.
No DST suite drives provider send or status polling.
No DST suite drives webhook claim, egress, or POST.
No DST suite drives notify quiet-hour deferral paths.
No DST suite drives endpoint revision or cleanup paths.

## 7.4 Failure behavior

DST-observed failures stay inside CN-01 to CN-19.
Tombstoned actors fail every probed comms query.
Suspended and banned actors fail probed comms queries.
Removed members fail probed org comms queries.
Cross-org sentinel access fails list and thread reads.
Flagged content disappears from every listed DTO.
Duplicate system keys return the first message row.
Pending booking effects retry instead of succeeding early.
Dead-lettered state blocks effects, cascades, and notices.
Requeue repairs the lane and emits one notice.
Archived-org events consume without handler attempts.
Outbox runs end consumed, reconciled, and drift-free.
Quint failures would surface as missing success text.
Quint divergence would surface as trace or hash mismatch.

Production-only failures follow section 7.5 controls.
Provider, egress, revision, and aging failures lack DST probes.
Notify delivery, quiet hours, and templates lack DST probes.
Webhook claim, lease, cleanup, and POST paths lack DST probes.
Readers must not cite DST as evidence for PE rows.

### 7.4.1 Residual risk: DNS rebinding re-resolution

DNS rebinding protection is **NOT ENFORCED** end to end.
Validation resolves hostnames before each webhook post.
Validation rejects every non-public resolved address.
DoH answers must match strict name and type rules.
Node DNS answers must still pass the same IP gate.
Default fetch then resolves the hostname again.
The second resolution can return a different address.
An attacker host can answer public first, private second.
Pinned fetch exists only as an injected option.
Production dispatch does not pin validated addresses.
Deployments must add platform egress controls externally.
Platform controls must block private and metadata routes.
Platform controls must cover redirects and proxy hops.
Until then, PE-24 remains an accepted residual risk.

## 7.5 Enforced invariants not covered by DST

Section 7.5 lists production-enforced invariants only.
DST asserts none of the rows in this section.
Verification cites production suites, never DST suites.
Rows use PE ids to keep DST rows clean.
**NOT ENFORCED** marks known production gaps inline.

| ID    | Invariant                                                                                                                                    | Enforcement                                                                                                                                                                          | Verification                                                                            |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| PE-01 | Members and org-visible actors must pass conversation gates. Private rooms must hide non-members. Staff tier remains the explicit exception. | `requireConversationForActor` awaits access; management and writable checks gate mutations; linked rooms force `private`.                                                            | `subsystem-comms-notify-webhooks.test.ts`                                               |
| PE-02 | User sends must deduplicate when `clientRequestId` is present. Attachments must claim atomically.                                            | Key binds actor, conversation, thread, and request id; gateway claims run in the send transaction. Absent key means no dedup.                                                        | `subsystem-comms-notify-webhooks.test.ts`                                               |
| PE-03 | Read cursors must never regress and must clamp to thread count.                                                                              | Mark-read takes max of current and clamped target; sender cursor takes max after send.                                                                                               | `subsystem-comms-notify-webhooks.test.ts`                                               |
| PE-04 | Pending, failed, and legacy messages must stay hidden. Flagged messages must never downgrade.                                                | DTO gate allows `clean` only; direct moderation helper blocks flagged and failed downgrades.                                                                                         | `subsystem-comms-notify-webhooks.test.ts`; `foundationConfigModerationAdapters.test.ts` |
| PE-05 | Booking content effects must skip flagged bookings and defer pending ones.                                                                   | Outbox gate passes `clean`, skips flagged or failed, throws retryable for pending or legacy rows.                                                                                    | `commsModerationCapsAdversarial.test.ts`                                                |
| PE-06 | Notification enqueue must deduplicate per org and apply quiet hours.                                                                         | Lookup uses `by_org_idempotency`; zoned quiet deferral sets `fireAt` and `nextAttemptAt`.                                                                                            | `subsystem-comms-notify-webhooks.test.ts`                                               |
| PE-07 | Templates must escape values, strip header controls, and reject bad recipients.                                                              | Body escapes HTML; subject strips C0/C1 controls; recipient parser rejects spaces and controls.                                                                                      | `subsystem-comms-notify-webhooks.test.ts`; `notifyReviewFixes.test.ts`                  |
| PE-08 | Delivery must recheck org state, recipient state, membership, and opt-out.                                                                   | Worker cancels ineligible rows before send and audits org and opt-out cancellations.                                                                                                 | `subsystem-comms-notify-webhooks.test.ts`                                               |
| PE-09 | Notification and webhook retries must back off, then dead-letter. Permanent errors must end at once.                                         | Both workers cap at five attempts; permanent notify errors dead-letter immediately.                                                                                                  | `subsystem-comms-notify-webhooks.test.ts`; `foundationConfigModerationAdapters.test.ts` |
| PE-10 | Provider idempotency keys must be tenant-namespaced and retry-stable.                                                                        | Provider key hashes org id, notification id, and raw key before provider send.                                                                                                       | `notifyTenantAdversarial.test.ts`                                                       |
| PE-11 | Provider status must move monotonically; cancelled stays terminal; unknown fails closed.                                                     | Rank table gates advancement; email events fail closed on cross-org message collisions.                                                                                              | `subsystem-comms-notify-webhooks.test.ts`; `notifyTenantAdversarial.test.ts`            |
| PE-12 | Provider reconciliation must stop after three misses or 90 days.                                                                             | Miss backoff runs 1d, 7d, 30d; advancing rows reset misses; terminal rows park done.                                                                                                 | `providerReconciliationAging.test.ts`                                                   |
| PE-13 | Webhook URLs must be https-only with public hosts and addresses.                                                                             | Validator rejects credentials, local suffixes, and special-use literals; IPv6 must use global unicast.                                                                               | `shared/webhook.test.ts`; `providerSecurityAdversarial.test.ts`                         |
| PE-14 | Every resolved webhook address must pass strict public-IP validation.                                                                        | Egress gate resolves with timeout, validates all addresses, and uses Node DNS or DoH without env shortcuts.                                                                          | `egressResolverGating.test.ts`; `webhooksDeliveryContract.test.ts`                      |
| PE-15 | Webhook posts must carry signed envelopes with fresh timestamps.                                                                             | Sender signs timestamp plus body; headers carry signature and ids; receivers verify within 300 seconds.                                                                              | `webhooksDeliveryContract.test.ts`; `shared/webhook.test.ts`                            |
| PE-16 | Stale endpoint revisions must never claim, authorize, or send.                                                                               | Enqueue captures revision; updates and rotations bump it; claim and authorize cancel mismatches.                                                                                     | `webhookRevisionAdversarial.test.ts`                                                    |
| PE-17 | Webhook claims must lease rows and must scan past leased backlogs.                                                                           | Bounded scan skips active leases, applies fair quotas, and records results by lease token.                                                                                           | `webhookClaimLiveness.test.ts`                                                          |
| PE-18 | Endpoint cleanup must stay bounded and continue by schedule.                                                                                 | Batches scan 100 rows with revision cutoffs; continuation follows full removed batches only.                                                                                         | `webhookEndpointCleanupBounds.test.ts`                                                  |
| PE-19 | Production code must read env only through typed config getters.                                                                             | `config.ts` reads env at call time; feature code uses getters, never raw env reads.                                                                                                  | `foundationConfigModerationAdapters.test.ts`; `envInventory.test.ts`                    |
| PE-20 | Errors must stay redacted and bounded at every sink.                                                                                         | Sanitizers strip secrets and PII; persisted errors cap at 500 chars; HTTP replies stay generic. Webhook `lastError` gets bounds only. Dedicated sanitizer there is **NOT ENFORCED**. | `providerSecurityAdversarial.test.ts`; `notifyTenantAdversarial.test.ts`                |
| PE-21 | Daily crons must avoid minute zero; workers must use short intervals.                                                                        | Daily jobs sit at minutes 5, 15, 35, and 45; notify and webhook workers run every minute.                                                                                            | `subsystem-comms-notify-webhooks.test.ts` cron test                                     |
| PE-22 | The Resend HTTP webhook must cap bodies and verify signatures.                                                                               | Missing secret returns 404; streamed bodies cap at 262,144 bytes; verification errors return generic 400.                                                                            | `subsystem-comms-notify-webhooks.test.ts` HTTP cases                                    |
| PE-23 | Reads must stay indexed, bounded, and allowlist projected.                                                                                   | Queries pair indexes with `take` or pagination; DTOs omit secrets, payloads, and idempotency keys.                                                                                   | `subsystem-comms-notify-webhooks.test.ts`; `contextBoundaries.test.ts`                  |
| PE-24 | Validated DNS answers must match connected addresses. **NOT ENFORCED.**                                                                      | Default fetch re-resolves after validation; production dispatch never pins validated addresses.                                                                                      | `egress.ts` and `doh.ts` residual-risk comments                                         |

# 8. Read Models and Shared Kernels

## 8.1 Purpose

This section states actual DST invariants for read models and shared kernels.

DST means deterministic seeded simulation tests under `test/simulation/`.

The main table in §8.2 lists only assertions inside DST suites.

Production-only enforcement receives separate treatment in §8.5.

Discovery cross-checks run in `test/simulation/eventsCatalog.test.ts`.

Quote and stock invariants run in `test/simulation/bookings.test.ts`.

Harness determinism runs in `test/simulation/harness.test.ts`.

Quint determinism runs in `test/simulation/quintDeterminism.test.ts`.

The events simulation runs forty seeded operations per scenario.

The bookings simulation runs forty seeded operations per scenario.

Each operation advances the fake clock by one hour.

Each operation then reloads a full database snapshot.

Each operation then re-runs the complete invariant battery.

Events catalog operations also re-quote and cross-check discovery.

Quint determinism runs sampled simulations for seven specifications.

Quint DST asserts model determinism and sampled no-violation only.

Quint DST does not assert production handler semantics.

## 8.2 Invariant table

| ID    | Invariant                                                                                  | Enforcement                                                              | Verification                                                                |
| ----- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| RM-01 | Public types must list the clean public fixture only.                                      | `assertQuoteAndDiscovery` after every operation.                         | `eventsCatalog.test.ts`: slugs `toEqual([EVENT_TYPE_SLUG])`                 |
| RM-02 | Public type rows must all carry `public` visibility.                                       | `assertQuoteAndDiscovery` after every operation.                         | `eventsCatalog.test.ts`: `every(visibility === "public")`                   |
| RM-03 | Public occurrences must equal scheduled future snapshot rows.                              | Snapshot filter uses `scheduled` and `startsAt >= Date.now()`.           | `eventsCatalog.test.ts`: occurrence identifiers `toEqual(expectedUpcoming)` |
| RM-04 | Public occurrence rows must reference the fixture event type.                              | Cross-check runs inside `loadAll` after every operation.                 | `eventsCatalog.test.ts`: `row.eventTypeId` equals fixture identifier        |
| RM-05 | Public occurrence rows must carry `scheduled` status.                                      | Cross-check filters snapshot rows before comparison.                     | `eventsCatalog.test.ts`: `row.status` equals `"scheduled"`                  |
| RM-06 | Remaining capacity must equal `max(0, capacity - registeredCount)`.                        | Cross-check recomputes capacity from snapshot row values.                | `eventsCatalog.test.ts`: `remainingCapacity` formula assertion              |
| RM-07 | Public occurrences must report `truncated` false in simulations.                           | Cross-check runs with limit 50 and six occurrences.                      | `eventsCatalog.test.ts`: `row.truncated` equals `false`                     |
| RM-08 | Fixed-basket quote lines must sum to the subtotal.                                         | `assertQuoteAndDiscovery` re-quotes after every operation.               | `eventsCatalog.test.ts`: line sum equals `subtotalCents`                    |
| RM-09 | Fixed-basket subtotal must equal the expected basket total.                                | Basket uses two tickets and one ninety-minute workshop.                  | `eventsCatalog.test.ts`: subtotal equals `EXPECTED_QUOTE_TOTAL_CENTS`       |
| RM-10 | Fixed-basket quote total must equal the subtotal.                                          | Re-quote runs at setup and after every operation.                        | `eventsCatalog.test.ts`: `totalCents` equals `subtotalCents`                |
| RM-11 | Registration outcome must match seat availability at registration.                         | `registerOp` derives expected status before mutation.                    | `eventsCatalog.test.ts`: `registered` or `waitlisted` assertion             |
| RM-12 | Seat-holder cancellation must promote the expected waitlisted registration.                | `cancelRegistrationOp` predicts promotion from snapshot state.           | `eventsCatalog.test.ts`: `promotedRegistrationId` equality assertion        |
| RM-13 | Transfer must preserve status and move participant ownership.                              | `transferOp` checks mutation result and stored document.                 | `eventsCatalog.test.ts`: status and participant equality assertions         |
| RM-14 | `registeredCount` must equal seat-holding registration count.                              | `assertSyncInvariants` and `assertInvariants` run per operation.         | `eventsCatalog.test.ts`; `bookings.test.ts`: count equality assertions      |
| RM-15 | Live seats and `registeredCount` must not exceed capacity.                                 | Batteries recompute live seats from registration statuses.               | `eventsCatalog.test.ts`; `bookings.test.ts`: capacity assertions            |
| RM-16 | Open scheduled occurrences must have no waitlist with open seats.                          | Batteries check future scheduled occurrences below capacity.             | `eventsCatalog.test.ts`; `bookings.test.ts`: waitlist assertions            |
| RM-17 | One participant must hold at most one active registration per occurrence.                  | `assertSyncInvariants` tracks non-cancelled occurrence-participant keys. | `eventsCatalog.test.ts`: active key uniqueness assertion                    |
| RM-18 | Occurrence `startsAt` values must be unique in snapshot.                                   | `assertSyncInvariants` tracks every observed start timestamp.            | `eventsCatalog.test.ts`: `startsAt` uniqueness assertion                    |
| RM-19 | Stock must stay a safe integer and must stay nonnegative.                                  | Batteries check material rows after every operation.                     | `eventsCatalog.test.ts`; `bookings.test.ts`: safe-integer assertions        |
| RM-20 | Stock cache must equal the BigInt sum of movement deltas.                                  | Batteries sum all `stockMovements` deltas per material.                  | `eventsCatalog.test.ts`; `bookings.test.ts`: ledger sum assertions          |
| RM-21 | Booking lines must satisfy component and material-cost sums.                               | `assertInvariants` recomputes line components after every operation.     | `bookings.test.ts`: line-total and material-sum assertions                  |
| RM-22 | Booking total must equal the sum of line totals.                                           | Battery accumulates line totals per booking identifier.                  | `bookings.test.ts`: invoice total equality assertion                        |
| RM-23 | Created job totals must match time charge plus material charge.                            | `createJob` asserts total from quantity and unit price.                  | `bookings.test.ts`: `30_000 + quantityMilli * 200 / 1_000`                  |
| RM-24 | Created event booking total must equal the flat ticket price.                              | `createEventBookingOp` asserts the created total directly.               | `bookings.test.ts`: total equals `12_000`                                   |
| RM-25 | Payment amounts must be positive safe integers.                                            | Battery validates every payment row after every operation.               | `bookings.test.ts`: positive safe-integer assertion                         |
| RM-26 | Refunds must be recorded and reference a same-booking payment.                             | Battery resolves `relatedPaymentId` against payment rows.                | `bookings.test.ts`: refund status and booking assertions                    |
| RM-27 | Refunds against one payment must not exceed that payment.                                  | Battery sums recorded refunds per original payment.                      | `bookings.test.ts`: refunded amount `toBeLessThanOrEqual` assertion         |
| RM-28 | `totalPaidCents` must equal recorded payments minus recorded refunds.                      | Battery recomputes signed recorded totals per booking.                   | `bookings.test.ts`: recorded-net equality assertion                         |
| RM-29 | `totalPaidCents` must stay between zero and booking total.                                 | Battery checks lower and upper bounds per booking.                       | `bookings.test.ts`: nonnegative and not-overpaid assertions                 |
| RM-30 | Committed net must stay between zero and booking total.                                    | Battery sums all non-void signed payment rows.                           | `bookings.test.ts`: committed-net bound assertions                          |
| RM-31 | Paid or claimed bookings must have `totalPaidCents` equal total.                           | Battery applies a conditional assertion per booking status.              | `bookings.test.ts`: fully-covered assertion                                 |
| RM-32 | Stock allocation and consumption flags must never both hold.                               | Battery evaluates the combined flag expression per booking.              | `bookings.test.ts`: exclusive-flags assertion                               |
| RM-33 | Net allocation movements must match allocated or consumed flags.                           | Battery sums movements by booking-material reference marker.             | `bookings.test.ts`: expected `-qty` or zero assertion                       |
| RM-34 | Cancelled or rejected bookings must hold no net allocation.                                | Battery checks flags and net movements for terminal bookings.            | `bookings.test.ts`: release-state assertions                                |
| RM-35 | Stock adjustment result must equal prior stock plus delta.                                 | `adjustStockOp` checks mutation result against snapshot stock.           | `eventsCatalog.test.ts`; `bookings.test.ts`: result equality assertions     |
| RM-36 | Exact refund replay must return same refund and add no row.                                | `refundOp` captures refund-row count before and after replay.            | `bookings.test.ts`: same identifier and count assertions                    |
| RM-37 | Same seed must reproduce simulation hash and final snapshot.                               | Each scenario runs twice on fresh convex-test instances.                 | `eventsCatalog.test.ts`; `bookings.test.ts`: hash and snapshot equality     |
| RM-38 | Different seed must diverge while preserving trace entry count.                            | Complete scenario reruns with alternate seed 20261226.                   | `eventsCatalog.test.ts`; `bookings.test.ts`: hash inequality assertions     |
| RM-39 | Simulation hashes must carry forty-two trace entries.                                      | Trace records setup, forty operations, and final entry.                  | `eventsCatalog.test.ts`; `bookings.test.ts`: `:42` suffix assertions        |
| RM-40 | Events backbone coverage and milestone counters must be positive.                          | Test aggregates operation coverage and scenario counters.                | `eventsCatalog.test.ts`: coverage and counter assertions                    |
| RM-41 | Bookings backbone coverage kinds must all occur.                                           | Test aggregates coverage across backbone and filler operations.          | `bookings.test.ts`: fifteen-kind coverage assertions                        |
| RM-42 | Seeded RNG must reproduce draws and stay within `[0, 1)`.                                  | Harness tests compare twenty draws and sample 1000 draws.                | `harness.test.ts`: seeded RNG equality and bounds assertions                |
| RM-43 | Seeded RNG must match mulberry32 vectors and coercion rules.                               | Tests use seeds 0, 1, 42, -1, and fractional seeds.                      | `harness.test.ts`: known vectors and `ToUint32` assertions                  |
| RM-44 | Seeded RNG must reject non-finite and non-number seeds.                                    | Tests pass NaN, Infinity, and string seeds directly.                     | `harness.test.ts`: `RangeError` and `TypeError` assertions                  |
| RM-45 | `randInt` must stay within inclusive integer bounds deterministically.                     | Tests sample 1000 draws and stub both endpoint draws.                    | `harness.test.ts`: bounds, determinism, and endpoint assertions             |
| RM-46 | `randInt` bound validation must throw without consuming a draw.                            | Counting stub RNG records draws across failing calls.                    | `harness.test.ts`: draw count remains zero after throws                     |
| RM-47 | `pick` must select endpoints, stay deterministic, and reject empty input.                  | Stub RNGs exercise first, last, clamp, and singleton cases.              | `harness.test.ts`: pick endpoint and throw assertions                       |
| RM-48 | `chance` must honor strict boundaries and validate inputs.                                 | Stub RNGs test zero, one, and draw-equals-probability cases.             | `harness.test.ts`: chance boundary and validation assertions                |
| RM-49 | Virtual clocks must move through advance and set independently.                            | Tests create two clocks and mutate only one instance.                    | `harness.test.ts`: now, advance, set, independence assertions               |
| RM-50 | Virtual clock rejection must never mutate clock state.                                     | Tests attempt invalid start, advance, and set operations.                | `harness.test.ts`: throw plus unchanged `now()` assertions                  |
| RM-51 | Fake clock wrapper must pin time and return callback result.                               | `withFakeClock` installs Vitest fake timers around callback.             | `harness.test.ts`: pinned `Date.now()` and result assertions                |
| RM-52 | Fake clock wrapper must restore real timers on success and throw.                          | `afterEach` also restores timers after throw-specific test.              | `harness.test.ts`: `vi.isFakeTimers()` false assertions                     |
| RM-53 | Fake clock wrapper must validate inputs before installing timers.                          | Tests pass NaN start and null callback to wrapper.                       | `harness.test.ts`: rejection assertions and timer-state checks              |
| RM-54 | Fake clock must compose with convex-test scheduled flushing.                               | Test helper uses real `setTimeout(0)` under pinned date.                 | `harness.test.ts`: flush completion and pinned-time assertions              |
| RM-55 | Canonicalization must sort keys recursively regardless of insertion order.                 | Tests compare differently ordered nested objects and arrays.             | `harness.test.ts`: recursive key-sort assertions                            |
| RM-56 | Canonicalization must preserve array order and sort object keys inside.                    | Tests compare reversed arrays and array-contained objects.               | `harness.test.ts`: array-order assertions                                   |
| RM-57 | Canonicalization must encode undefined, null, scalars, dates, and shared references.       | Tests cover dropped fields, null arrays, NaN, Infinity, Date.            | `harness.test.ts`: canonical string equality assertions                     |
| RM-58 | Canonicalization must reject bigint and circular structures.                               | Tests pass `10n` and a self-referencing object directly.                 | `harness.test.ts`: `TypeError` assertions                                   |
| RM-59 | Trace hash must match vectors and format `hex:count` deterministically.                    | Tests hash empty, single, and two-entry event arrays.                    | `harness.test.ts`: FNV vector and format assertions                         |
| RM-60 | Trace hash must react to content, order, segmentation, and duplication.                    | Tests permute, mutate, merge, and duplicate event strings.               | `harness.test.ts`: hash inequality assertions                               |
| RM-61 | Trace recorder must store canonical label-data events stably.                              | Tests record omitted data and reordered object keys.                     | `harness.test.ts`: events, string, and hash assertions                      |
| RM-62 | Trace recorder must reject non-string labels without recording.                            | Test passes numeric label and then reads recorder events.                | `harness.test.ts`: `TypeError` and empty-events assertions                  |
| RM-63 | All seven Quint models must report no violation at seed 12345.                             | `quintDeterminism.test.ts` loops over every `SPECS` path twice.          | `quintDeterminism.test.ts`: exit 0 and `No violation found` assertions      |
| RM-64 | All seven Quint models must reproduce normalized stdout per seed.                          | Normalization strips timing text and temporary directory paths.          | `quintDeterminism.test.ts`: normalized-output equality assertions           |
| RM-65 | When ITF traces emit, all seven Quint models must reproduce two canonical traces per seed. | Test strips volatile `#meta` fields, canonicalizes, and hashes.          | `quintDeterminism.test.ts`: trace, state-count, and hash assertions         |
| RM-66 | All seven Quint models must diverge at seed 99999 without violation.                       | Test reruns each specification with the alternate seed.                  | `quintDeterminism.test.ts`: trace and hash inequality assertions            |

Quint rows RM-63 to RM-66 assert sampled model behavior only.

Quint DST does not assert production handler semantics.

Quint samples use ten samples and thirty steps maximum.

Quint model-checking exhaustiveness claims remain outside DST scope.

## 8.3 Flow

```mermaid
flowchart TD
  A[Create seeded RNG and fake clock] --> B[Run setup operation]
  B --> C[Load full DB snapshot]
  C --> D[Assert sync invariants]
  D --> E[Re-quote fixed basket]
  E --> F[Cross-check public discovery]
  F --> G[Record canonical trace entry]
  G --> H{40 operations complete?}
  H -->|no| I[Advance clock one hour]
  I --> J[Run next backbone or filler op]
  J --> C
  H -->|yes| K[Record final snapshot entry]
  K --> L[Rerun scenario with same seed]
  L --> M{Hash and snapshot equal?}
  M -->|yes| N[Run alternate seed]
  M -->|no| O[Fail determinism assertion]
  N --> P{Hash diverges?}
  P -->|yes| Q[Pass DST determinism check]
  P -->|no| O
```

1. The harness must seed the RNG before scenario setup.
2. The harness must pin `Date.now()` before setup operations.
3. The scenario must record one setup trace entry.
4. Each operation must advance the clock by one hour.
5. Each operation must execute through production Convex handlers.
6. Each operation must reload the full relevant DB snapshot.
7. Events operations must re-run `assertSyncInvariants` next.
8. Bookings operations must re-run `assertInvariants` next.
9. Events operations must re-quote the fixed price basket.
10. Events operations must cross-check both discovery queries.
11. Discovery expectations must derive from the DB snapshot.
12. Each operation must record semantic trace data only.
13. Trace data must exclude raw identifiers and timestamps.
14. Step forty must end the seeded operation loop.
15. The scenario must record one final snapshot entry.
16. The test must rerun the scenario with the same seed.
17. The test must compare trace hashes and final snapshots.
18. The test must rerun the scenario with alternate seed.
19. The test must require alternate-seed hash divergence.
20. Quint runs must normalize stdout before equality comparison.
21. Quint runs must strip volatile ITF metadata before hashing.
22. Quint runs must canonicalize ITF traces before comparison.

Bookings snapshot checks cover stock, lines, payments, and seats.

Events snapshot checks cover seats, stock, quote, and discovery.

Harness checks cover RNG, clocks, canonicalization, and hashing.

## 8.4 Failure behavior and known limits

Assertion failures carry the current operation label.

Events labels use the form `op-<step>-<kind>`.

Bookings labels use the same operation-label pattern.

A failed assertion stops the scenario through Vitest.

The harness never swallows invariant assertion failures.

Same-seed mismatch proves nondeterminism or state leakage.

Alternate-seed equality would suggest a vacuous trace.

Hash format checks require eight hex digits and count.

Events fixture enables unmoderated benign text explicitly.

Moderation gating receives coverage in separate stateful suites.

Events fixture contains one clean public event type only.

Discovery cross-checks never test hidden fixture rows.

Discovery cross-checks never test pending moderation rows.

Bookings header avoids direct claimed and paid transitions.

Paid coverage assertion still guards any paid bookings encountered.

Filler operations choose only currently eligible options.

Filler eligibility limits reachable state exploration by design.

Primary seeds stay fixed at 20261225 for simulations.

Alternate seeds stay fixed at 20261226 for simulations.

Quint seeds stay fixed at 12345 and 99999.

Each simulation scenario executes exactly forty operations.

Each Quint run uses max-samples ten and max-steps thirty.

Quint DST asserts sampled no-violation, not exhaustive checking.

Quint DST asserts determinism, not handler semantics equivalence.

Volatile ITF timestamp, description, and source fields are stripped.

Normalized stdout removes duration, rate, and temporary paths.

Absent ITF traces skip other-seed hash divergence explicitly.

Current Quint traces exist for every listed specification.

**Known limit.** Public query rate limiting remains **NOT ENFORCED**.

`publicQuery` exposes no client IP or request headers.

Bounded scans provide the current anonymous cost mitigation.

## 8.5 Enforced invariants not covered by DST

Production-only invariants remain enforced outside DST suites.

| ID    | Invariant                                                     | Enforcement                                                    | Verification                                   |
| ----- | ------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------- |
| EX-01 | Read models must own no tables and perform no writes.         | Services use provider domain service APIs only.                | Service headers and read-model tests           |
| EX-02 | DTOs must be strict allowlists without raw spreads.           | Builders copy named fields explicitly per row.                 | `test/dtoAllowlistBoundary.test.ts`            |
| EX-03 | DTOs must exclude `payload`, `snapshot`, and raw storage ids. | Builders resolve files and omit opaque stored fields.          | `test/dtoAllowlistBoundary.test.ts`            |
| EX-04 | Scans must stay bounded with honest `truncated` flags.        | Services define named caps and overflow probes.                | `test/readModelTruncation.test.ts`             |
| EX-05 | Discovery must filter before slicing and keep look-ahead.     | Public scans fetch 501 rows and filter clean rows first.       | `test/readModelAdversarial.test.ts`            |
| EX-06 | Public surfaces must show moderation-clean rows only.         | `isModerationVisible` accepts `clean` status only.             | `test/readModelAdversarial.test.ts`            |
| EX-07 | iCal must exclude cancelled rows and bound feeds.             | Service uses scheduled rows, ninety days, and caps.            | `shared/ical.test.ts`; discovery service       |
| EX-08 | iCal text must satisfy RFC 5545 escaping and folding.         | Kernel escapes text and folds at seventy-five octets.          | `shared/ical.test.ts`                          |
| EX-09 | Calendar output caps must fail closed on overflow.            | Item builders throw beyond 1000 output items.                  | `test/readModelAdversarial.test.ts`            |
| EX-10 | Non-owner resource slots must receive redacted projection.    | Synthetic identifiers hide service, client, and booking data.  | `test/readModelAdversarial.test.ts`            |
| EX-11 | Display role must never authorize access decisions.           | Staff tier comes from policy-derived viewer state.             | `convex/lib/displayRole.ts`                    |
| EX-12 | Reporting money must use checked safe-integer arithmetic.     | `safeAddMoney` throws instead of returning rounded sums.       | `test/readModelAdversarial.test.ts`            |
| EX-13 | CSV export must resist formula injection and cap rows.        | Kernel prefixes triggers and exports throw beyond 5000.        | `shared/csv.test.ts`                           |
| EX-14 | Admin inbox must trust provider truncation semantics.         | Provider look-ahead flags drive section truncation values.     | `test/readModelAdversarial.test.ts`            |
| EX-15 | Shared kernels must avoid DB, React, I/O, and clocks.         | Modules accept plain data and explicit timestamps only.        | `shared/index.ts`; kernel tests                |
| EX-16 | Verified money helpers must respect Dafny proof bounds.       | LemmaScript contracts guard basis-point helper results.        | `shared/verified/`; `test/conformance.test.ts` |
| EX-17 | Z3 T1-T5 scope must remain specification-level only.          | Script proves encoded arithmetic theorems with vacuity guards. | `verification/z3-proofs.mjs`                   |
| EX-18 | Public queries must receive rate limiting. **NOT ENFORCED.**  | `publicQuery` applies plain Convex query behavior.             | `test/readModelAdversarial.test.ts` header     |

# 9. User-visible surprises and ill-defined invariants

This section is a register, not a new invariant table.
Section 9.1 lists invariants whose correct behavior looks like a bug to users.
Section 9.2 lists invariants whose current definition is vague, scoped incorrectly, or stronger than the DST assertion.
Each item gives a precise remedy or a precise replacement wording.
An item in this section does not change the invariant in Sections 1 to 8.
Change the invariant text and the DST assertion together when you apply a remedy.

## 9.1 Invariants that look like bugs to end users

| ID    | Invariant                         | What the user sees                                                                                                                                                                                                                                                        | Remedy                                                                                                                                                                                               |
| ----- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UX-01 | ID-02, ID-03, ID-05, ID-06, ID-07 | One generic "Account suspended" panel covers timed bans, permanent bans, and org suspension. One "Not a member" message covers removal, never-member, and wrong-org access. No message names the org, the reason, the expiry, or the next step.                           | Split messages by layer. Name the org, the reason, and the expiry where safe. Show ban expiry in the suspended panel.                                                                                |
| UX-02 | CN-06                             | Pending, failed, and legacy messages render as empty ghost bubbles with sender and time but no body. Only flagged messages get an explanation. The sender sees the same empty bubble for a just-sent message.                                                             | Render per-status placeholders: "Waiting for review", "Could not be checked — withheld", and the existing flagged notice.                                                                            |
| UX-03 | FM-30, FM-31                      | A skipped file cannot be claimed, and no surface names the server flag or the responsible operator. Flipping the flag later retroactively exposes old skipped files; flipping it off hides claimed files again.                                                           | Name `ALLOW_UNMODERATED_FILES=true` (server env, read time, retroactive) in the invariant and in a deployment-status banner. Snapshot the decision at upload, or document retroactivity as intended. |
| UX-04 | FM-02, FM-04                      | One message, "File is not available yet (moderation incomplete)", covers pending, failed, skipped, and legacy files. Pending self-heals. Failed needs staff retry. Skipped never heals without a key.                                                                     | Use one message per state with one next action. Define "clean" for users: the provider returned no flagged categories for the sampled inputs.                                                        |
| UX-05 | BK-11, BK-13, P-14, P-15          | A booking with more than 1000 payments or lines fails to load at all, while totals, recording, and refunds still work through streaming aggregates. The error says to narrow the request or archive old records. No user can do either for one booking.                   | Return the booking summary with paginated or truncated sections and counts. Reserve fail-closed throws for aggregates that would misstate money.                                                     |
| UX-06 | P-15, P-29, BK-16                 | Write failures leak internal scan language: "Too many booked lines for the requested day", "lifecycle stock sync", "Too many linked registrations". Staff toasts show the raw text.                                                                                       | Map each cap to a stable user message with one action (choose another day, split the booking, contact support with the booking reference). Keep counts in logs, not in messages.                     |
| UX-07 | BK-18, BK-19, BK-20, P-09         | "Booking does not hold a seat" covers waitlisted, pending-approval, missing, and foreign-owned registrations. Reserve against a foreign seat fails without naming the owning booking. Cancelling a booking whose seat was taken by another booking silently does nothing. | Name the state and the owning booking. State the remedy: wait for promotion, or cancel or transfer the owning booking. Surface the release outcome.                                                  |
| UX-08 | BK-22, P-20                       | A keyed refund retry returns the original refund with no deduplicated marker. It looks identical to a new refund. A keyless retry either refunds twice or fails with a raw cent interval such as `(0, 5000]`.                                                             | Return `deduplicated: true` and the amount, mirroring payment replay. Require a client request key for refunds, or refuse keyless refunds. Format amounts as money.                                  |
| UX-09 | BK-31, OB-16, OB-17               | A created booking produces no message, email, or reminder while moderation is pending. Effects then arrive in a burst, or dead-letter after five attempts if review takes longer.                                                                                         | Show a "being reviewed — confirmation to follow" state. Do not burn dead-letter attempts while moderation is pending. State the attempt bound in BK-31.                                              |
| UX-10 | BK-26, OB-07 to OB-10             | An occurrence shows cancelled, linked bookings stay active, and no cancellation notice arrives, for as long as the state row is pending or dead-lettered. No participant-visible explanation exists.                                                                      | Drive the cancelled banner from occurrence status, not from the effect lane. Alert staff on dead-letter age. Scope the invariant to the same aggregate and sequence.                                 |
| UX-11 | BK-27, OB-12                      | No staff requeue action exists in the product. The booking timeline filters the newest 100 org events by booking, so occurrence dead letters never appear. The dead-letter badge predicate does not match production rows. Requeue without payload repair fails again.    | Query per aggregate. Expose the dead-letter marker and a fix-then-requeue workflow. Reword OB-12 to the DST scenario (out-of-band patch, then requeue).                                              |
| UX-12 | PE-06                             | Quiet-hours deferral is invisible: no reason and no intended time in the recipient DTO. A reminder deferred to its reference time is silently cancelled.                                                                                                                  | Expose deferral reason and intended time. Warn in settings that quiet hours can cancel reminders. State the org-timezone basis and the maximum deferral.                                             |
| UX-13 | PE-06 (reminder offsets)          | "1440 minutes (1 day)" fires at 08:00 or 10:00 wall time across a DST transition. Past fire times are silently dropped.                                                                                                                                                   | Label offsets as elapsed minutes, not wall-clock time. Preview the computed local fire time per offset. Surface dropped past offsets.                                                                |
| UX-14 | PE-16                             | Rotating a webhook secret or editing a URL deletes queued deliveries. The staff list shows nothing; only an audit row remains.                                                                                                                                            | Keep a cancelled tombstone row with reason and prior revision in the staff list, or state deletion explicitly in PE-16.                                                                              |
| UX-15 | PE-11, PE-12                      | After reconciliation aging, a delivery status freezes forever with a stale timestamp. Staff cannot distinguish "provider confirmed" from "polling stopped". A later bounce can never land.                                                                                | Expose misses, done state, and next-check time in the DTO. Add a staff reset. State the frozen-status consequence in PE-12.                                                                          |
| UX-16 | EX-09                             | One generic "Calendar range has too many items" message covers nine caps, including the 31-day lookback. A quiet day fails because the prior month was busy. Retry deterministically fails again.                                                                         | Name the exceeded cap and the observed count in each message. Instruct the user to narrow the range. Prefer a truncated envelope over a throw.                                                       |
| UX-17 | EX-04, RM-07                      | `truncated` has no cursor and no rendered remedy. Discovery sets it per row. The calendar frame sets it at exactly 500 resources with no overflow probe. No caller renders it.                                                                                            | Use one envelope field with a reason: limit, scan cap, or hydration cap. State the caller action. Treat exact-cap without a probe as unknown, not truncated.                                         |
| UX-18 | EV-16, EV-17, EX-08               | Private, pending, failed, and archived types vanish from public lists without a reason. `publicEventTypeCount` is a scan-window lower bound named as a total. iCal strips control characters silently, so titles change between web and feed and can become empty.        | State the hiding rule and the count semantics in the invariant. Display "501+" or omit the count. Throw on empty-after-stripping summary or calendar name, or surface a stripped-count field.        |
| UX-19 | CT-05, CT-07, CT-08               | Stock errors leak field names (`deltaMilli`, `currentStockMilli`) and a 2000-movement scan cap fails even tiny adjustments.                                                                                                                                               | Use human messages with available and attempted amounts. State the 2000-movement bound in CT-08, or paginate the reference check. Route catalogue errors through the shared message cleaner.         |
| UX-20 | EV-06, EV-08, EV-09               | Approval-mode registration returns `pendingApproval` where EV-08 promises `registered`. Ineligible waitlisted rows are silently cancelled. Past 5000 scanned waitlist rows, cancelling a seat fails the whole transaction.                                                | State approval mode, the notification duty, and the 500/5000 bounds inside EV-08 and EV-09. Return all promoted ids.                                                                                 |

## 9.2 Ill-defined invariants

| ID     | Invariant                                                                                             | Definition gap                                                                                                                                                                                                                                                                                                                                                                                | Precise remedy                                                                                                                                                                                                                                      |
| ------ | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DEF-01 | ID-02, ID-03, ID-04, ID-05                                                                            | Ban lift is undefined at the equality instant. DST probes run at +5 minutes and count a model counter, not restored access. Suspended/banned/removed probes have no final `> 0` floors and can fire zero times.                                                                                                                                                                               | State: admitted at `now >= banExpiresAt`, rejected at `banExpiresAt - 1ms`. Add DST probes at −1ms, 0, +1ms for a named actor. Add `> 0` floors for every probe counter.                                                                            |
| DEF-02 | ID-08                                                                                                 | "Expired" is time-derived; status stays `pending` after a failed accept. DST deletes the invite from its model, the opposite of production state.                                                                                                                                                                                                                                             | Either transition to `expired` on failed accept, or state the derived-badge rule. Add an equality probe and assert the production status after rejection.                                                                                           |
| DEF-03 | ID-09, CN-06                                                                                          | "Non-clean" is undefined in the row. DST forces the text bypass, flags only by direct apply, sends no attachments, and omits the final-sweep `fileUrl` check.                                                                                                                                                                                                                                 | List every hidden status in the row: pending, flagged, failed, skipped, undefined. Scope CN-06 to the bypass-mode DST path, or add pending/failed/attachment stages.                                                                                |
| DEF-04 | EV-03                                                                                                 | "StartsAt unique" has no key scope. DST asserts one global set in a one-series fixture. Production reschedule can duplicate a start within a series.                                                                                                                                                                                                                                          | State the key explicitly (series, statuses included or excluded), or drop uniqueness and state the dedupe rule only. Add a reschedule-onto-existing-start probe.                                                                                    |
| DEF-05 | EV-04, EV-08, RM-14, BK-18                                                                            | Restatements drop definitions: seat-holding statuses, the approval-mode exclusion, and row order appear in one row and vanish in its copies.                                                                                                                                                                                                                                                  | Define seat-holding statuses once (EV-04) and cite it. Replace RM/BK restatements with cross-references to the canonical row.                                                                                                                       |
| DEF-06 | EV-13, EV-15, EV-19                                                                                   | EV-15 describes one seeded shift, not a system rule. EV-19 omits the paid/claimed-booking cancel guard. Materialize `skipped` conflates exists and conflict.                                                                                                                                                                                                                                  | State EV-15 universally (`changed` iff a field differs). Add the EV-19 precondition. Split materialize results into existing vs conflicts with names.                                                                                               |
| DEF-07 | EV-16, EV-17, EV-18, RM-01, RM-03, RM-04, RM-07, RM-09, RM-23, RM-24, RM-39                           | Fixture constants are stated as system invariants: one type, six occurrences, limit 50, basket 30000, flat 12000, forty-two trace entries. "Future" includes `startsAt == now` in discovery and excludes it in registration.                                                                                                                                                                  | Prefix each row with its scenario scope, or move fixture facts to scenario preconditions. Define future as `startsAt > now` everywhere, or state the boundary per surface.                                                                          |
| DEF-08 | BK-14, BK-16, BK-17                                                                                   | BK-14 can be vacuous (no paidSeen floor). BK-16/BK-17 are computed for one fixture material; production release silently skips deleted materials, so BK-17 as written is false on that path.                                                                                                                                                                                                  | Add a `paidSeen > 0` floor or move BK-14 to production-only. Scope BK-16/BK-17 to the scenario material and state the deleted-material exception, or fix release to surface the skip.                                                               |
| DEF-09 | BK-22, BK-26, BK-27, BK-29, BK-30, BK-31                                                              | Universal text rests on one seeded aggregate, one material, one org, and a scripted payload patch plus requeue. "Exact replay", "quiescence", and "zero drift" lack keys, tick bounds, and field lists (`claimsLivenessUnknown` and `truncatedScans` are unasserted).                                                                                                                         | Scope each row to its scenario, or add the missing assertions: per-tick leak checks, invocation counters, the two unasserted report fields, and a paidSeen floor.                                                                                   |
| DEF-10 | BK-25, BK-28, OB-01 to OB-06, OB-11 to OB-17                                                          | "Terminal" and "dependent" are undefined in the text. Dead-lettered older effects do not block newer successes. Only `occurrence.cancelled` has a state row, so BK-25 is vacuous for other events. "Consumed" includes dead-lettered and archived skips.                                                                                                                                      | Define terminal, dependent (same aggregate, state sequence at most effect sequence), and legacy sequence 0 in the section preamble. State that dead history survives only in audits.                                                                |
| DEF-11 | OB-20                                                                                                 | One row covers three behaviors: archived org (skip + audit), missing org (skip, no audit), undefined org (check bypassed).                                                                                                                                                                                                                                                                    | Split into three rows with the exact predicate for each case.                                                                                                                                                                                       |
| DEF-12 | FM-05, FM-13, FM-25, FM-26, FM-29                                                                     | FM-13 is tautological (loader filters, then the row asserts the filter). FM-05 claims a full DTO mirror but checks 3 of 7 fields. FM-25/FM-26 say "bounded backoff" with no number. FM-29's "expected" is substring classification.                                                                                                                                                           | Rename FM-13 as a loader sanity check. Narrow FM-05 or assert the remaining fields. Put delay numbers and the classified error-kind list in the rows.                                                                                               |
| DEF-13 | CN-02, CN-03, CN-04, CN-11                                                                            | Probes can pass vacuously: no count floors, ban lift asserts a model counter, and CN-11's "retry until clean" has no termination condition (production dead-letters at five attempts).                                                                                                                                                                                                        | Add floors or scope each row to "whenever the state exists." Reword CN-11 with the five-attempt bound and a no-leak assertion while pending.                                                                                                        |
| DEF-14 | PE-04, PE-20, PF-19                                                                                   | PE-04 ("flagged must never downgrade") contradicts PF-19 (direct helpers accept flagged to clean). PE-20 claims redaction at every sink and carves out webhook `lastError` in its own text.                                                                                                                                                                                                   | Qualify PE-04 to queue adapters with the PF-19 exemption. Split PE-20 into enforced sinks and the named exception.                                                                                                                                  |
| DEF-15 | EX-04, EX-06, RM-03, PR-37, PF-09, PE-23, Section 1.5, Section 2.5                                    | "Bounded", "honest", "live", "clean", and "eventually" appear without numbers or definitions. Counts differ per surface (500/1000/2000/10000) and are not in the rows.                                                                                                                                                                                                                        | Put the cap value and constant name in each invariant sentence. Define clean as `status === "clean"` only. Replace "eventually" with tick counts (48 × 30s).                                                                                        |
| DEF-16 | DST-01 to DST-07, ID-10 to ID-12, EV-20 to EV-22, CT-18 to CT-21, BK-23, CN-08, CN-16, RM-37 to RM-62 | Harness properties are counted as system invariants and restated per section, inflating the 241 total. Coverage rows hide numeric floors. DST-04 (no raw ids/emails in traces) is checked on one trace for one substring. DST-07 says "byte-identical" but the test strips volatile `#meta` fields and canonicalizes. RM-65/RM-66 are conditional on ITF emission and restate CN-17 to CN-19. | Move harness rows to an appendix outside product counts. State floors and seed/hash formats in each row. Reword DST-04 to the scan actually performed, or scan every trace line. Reword DST-07 to canonical-trace identity after `#meta` stripping. |
| DEF-17 | RM-01 to RM-41                                                                                        | Section 8 restates EV/CT/BK rows (sometimes bundled, sometimes lossy) instead of citing them. Drift has already occurred (approval-mode exclusion, row order, seat-status definitions, the 30000 value).                                                                                                                                                                                      | Replace restatements with cross-references to canonical IDs. Split bundled rows (RM-13, RM-19, RM-21, RM-26, RM-36) or delete them.                                                                                                                 |
| DEF-18 | Section 8 (missing)                                                                                   | No row states the zoned-time envelope: minute-aligned offsets only, modern dates, tzdata floats with the runner, and the quiet-loosening exception for enqueue-created rows. DST-02 reproducibility across machines depends on tzdata that CI does not pin.                                                                                                                                   | Add EX rows for the supported zone/date envelope and the loosening exception, or list them as known limits in Section 8.4 next to the public rate-limit residual.                                                                                   |

## 9.3 Priority order

1. Fix UX-08 first. It is the only item that can move money twice.
2. Fix UX-02, UX-05, and UX-09 next. Each reads to users as lost messages, a broken booking page, or missing confirmations.
3. Fix UX-01 and UX-07 copy. Each blocks a legitimate user action with no stated remedy.
4. Apply DEF-01, DEF-09, and DEF-13. Each closes a vacuous DST pass.
5. Apply DEF-15, DEF-16, and DEF-17 as a documentation pass. Each removes a false universal or a duplicate count.
