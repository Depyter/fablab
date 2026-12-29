import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  // --------------------------------------------------------
  // PHASE 1: TENANCY, IDENTITY, AUTHZ (generic)
  // --------------------------------------------------------
  organizations: defineTable({
    name: v.string(),
    slug: v.string(),
    timeZone: v.string(),
    currency: v.string(),
    status: v.union(v.literal("active"), v.literal("archived")),
    description: v.optional(v.string()),
    websiteUrl: v.optional(v.string()),
    autoJoinRole: v.optional(v.literal("member")),
  })
    .index("by_slug", ["slug"])
    .index("by_status", ["status"]),

  memberships: defineTable({
    organizationId: v.id("organizations"),
    userProfileId: v.id("userProfile"),
    role: v.union(
      v.literal("owner"),
      v.literal("admin"),
      v.literal("staff"),
      v.literal("member"),
    ),
    status: v.union(v.literal("active"), v.literal("suspended")),
  })
    .index("by_org_user", ["organizationId", "userProfileId"])
    .index("by_user", ["userProfileId"])
    .index("by_org_role", ["organizationId", "role"]),

  invitations: defineTable({
    organizationId: v.id("organizations"),
    email: v.string(),
    role: v.union(v.literal("admin"), v.literal("staff"), v.literal("member")),
    invitedBy: v.id("userProfile"),
    status: v.union(
      v.literal("pending"),
      v.literal("accepted"),
      v.literal("revoked"),
      v.literal("expired"),
    ),
    expiresAt: v.number(),
    acceptedBy: v.optional(v.id("userProfile")),
  })
    .index("by_org_email", ["organizationId", "email"])
    .index("by_org_status", ["organizationId", "status"]),

  auditEvents: defineTable({
    organizationId: v.optional(v.id("organizations")),
    actorProfileId: v.optional(v.id("userProfile")),
    action: v.string(),
    targetType: v.string(),
    targetId: v.string(),
    details: v.optional(v.string()),
  }).index("by_org", ["organizationId"]),

  // --------------------------------------------------------
  // PHASE 2: GENERIC DOMAIN SERVICES (events, catalog, files)
  // --------------------------------------------------------
  eventTypes: defineTable({
    organizationId: v.id("organizations"),
    name: v.string(),
    slug: v.string(),
    description: v.string(),
    timeZone: v.string(),
    durationMinutes: v.number(),
    capacity: v.number(),
    recurrenceFreq: v.optional(
      v.union(
        v.literal("daily"),
        v.literal("weekly"),
        v.literal("monthly"),
        v.literal("yearly"),
      ),
    ),
    recurrenceInterval: v.optional(v.number()),
    byWeekday: v.optional(v.array(v.number())),
    byMonthDay: v.optional(v.array(v.number())),
    recurrenceCount: v.optional(v.number()),
    recurrenceUntil: v.optional(v.number()),
    priceBookId: v.optional(v.id("priceBooks")),
    visibility: v.union(
      v.literal("public"),
      v.literal("unlisted"),
      v.literal("private"),
    ),
    category: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    registrationMode: v.optional(
      v.union(v.literal("open"), v.literal("approval")),
    ),
    status: v.union(v.literal("active"), v.literal("archived")),
    imagesStorageIds: v.optional(v.array(v.id("_storage"))),
    sampleStorageIds: v.optional(v.array(v.id("_storage"))),
    requirements: v.optional(v.array(v.string())),
    fileTypes: v.optional(v.array(v.string())),
    availableDays: v.optional(v.array(v.number())),
    availability: v.optional(
      v.union(v.literal("available"), v.literal("unavailable")),
    ),
    moderationStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("clean"),
        v.literal("flagged"),
        v.literal("failed"),
      ),
    ),
    moderationCategory: v.optional(v.string()),
    moderationTaskId: v.optional(v.id("moderationTasks")),
    formFields: v.optional(
      v.array(
        v.object({
          key: v.string(),
          label: v.string(),
          type: v.union(
            v.literal("text"),
            v.literal("integer"),
            v.literal("boolean"),
            v.literal("select"),
            v.literal("multiSelect"),
            v.literal("date"),
            v.literal("email"),
            v.literal("phone"),
            v.literal("textList"),
          ),
          required: v.optional(v.boolean()),
          options: v.optional(v.array(v.string())),
          min: v.optional(v.number()),
          max: v.optional(v.number()),
          minLength: v.optional(v.number()),
          maxLength: v.optional(v.number()),
          when: v.optional(
            v.object({
              field: v.string(),
              equals: v.union(v.string(), v.number(), v.boolean()),
            }),
          ),
        }),
      ),
    ),
  })
    .index("by_org_slug", ["organizationId", "slug"])
    // Needed for status-only scans ordered by creation time (catalog/calendar
    // listings); by_org_status_visibility serves publishing/discovery queries,
    // and by_org_status_visibility_moderation serves indexed non-staff clean
    // listings without scanning hidden rows.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_org_status", ["organizationId", "status"])
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_org_status_visibility", [
      "organizationId",
      "status",
      "visibility",
    ])
    .index("by_org_status_visibility_moderation", [
      "organizationId",
      "status",
      "visibility",
      "moderationStatus",
    ]),

  eventSeries: defineTable({
    organizationId: v.id("organizations"),
    eventTypeId: v.id("eventTypes"),
    firstStartTime: v.number(),
    firstEndTime: v.number(),
    mode: v.optional(v.union(v.literal("recurring"), v.literal("single"))),
    status: v.union(
      v.literal("active"),
      v.literal("completed"),
      v.literal("cancelled"),
    ),
  })
    .index("by_type", ["eventTypeId"])
    .index("by_org_status", ["organizationId", "status"]),

  occurrences: defineTable({
    organizationId: v.id("organizations"),
    eventSeriesId: v.id("eventSeries"),
    eventTypeId: v.id("eventTypes"),
    startsAt: v.number(),
    endsAt: v.number(),
    capacity: v.number(),
    registeredCount: v.number(),
    status: v.union(
      v.literal("scheduled"),
      v.literal("cancelled"),
      v.literal("completed"),
    ),
    resourceIds: v.array(v.id("catalogResources")),
    materialIds: v.array(v.id("catalogMaterials")),
    /** Original recurrence slot before rescheduling (materialize dedupe). */
    originalStartsAt: v.optional(v.number()),
  })
    .index("by_series_start", ["eventSeriesId", "startsAt"])
    .index("by_org_start", ["organizationId", "startsAt"])
    .index("by_org_status_start", ["organizationId", "status", "startsAt"])
    .index("by_type_start", ["eventTypeId", "startsAt"])
    .index("by_type_status_start", ["eventTypeId", "status", "startsAt"]),

  registrations: defineTable({
    organizationId: v.id("organizations"),
    occurrenceId: v.id("occurrences"),
    eventTypeId: v.id("eventTypes"),
    participantProfileId: v.id("userProfile"),
    status: v.union(
      v.literal("registered"),
      v.literal("waitlisted"),
      v.literal("confirmed"),
      v.literal("checkedIn"),
      v.literal("attended"),
      v.literal("cancelled"),
      v.literal("noShow"),
      v.literal("pendingApproval"),
    ),
    bookingId: v.optional(v.id("bookings")),
    formResponses: v.optional(v.string()),
    checkInCode: v.optional(v.string()),
  })
    .index("by_occurrence_status", ["occurrenceId", "status"])
    .index("by_occurrence_participant", [
      "occurrenceId",
      "participantProfileId",
    ])
    .index("by_participant", ["participantProfileId"])
    .index("by_org_status", ["organizationId", "status"])
    .index("by_org_code", ["organizationId", "checkInCode"])
    .index("by_booking", ["bookingId"]),

  eventFeedback: defineTable({
    organizationId: v.id("organizations"),
    occurrenceId: v.id("occurrences"),
    registrationId: v.id("registrations"),
    participantProfileId: v.id("userProfile"),
    rating: v.number(),
    comment: v.string(),
  })
    // Needed for occurrence-wide creation-time ordering; the compound index
    // below sorts by participantProfileId instead.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_occurrence", ["occurrenceId"])
    .index("by_occurrence_participant", [
      "occurrenceId",
      "participantProfileId",
    ])
    .index("by_org", ["organizationId"]),

  eventTypeResources: defineTable({
    eventTypeId: v.id("eventTypes"),
    resourceId: v.id("catalogResources"),
  })
    .index("by_type", ["eventTypeId"])
    .index("by_resource", ["resourceId"]),

  eventTypeMaterials: defineTable({
    eventTypeId: v.id("eventTypes"),
    materialId: v.id("catalogMaterials"),
  })
    .index("by_type", ["eventTypeId"])
    .index("by_material", ["materialId"]),

  catalogResources: defineTable({
    organizationId: v.id("organizations"),
    name: v.string(),
    category: v.string(),
    type: v.string(),
    description: v.string(),
    status: v.union(
      v.literal("available"),
      v.literal("unavailable"),
      v.literal("maintenance"),
    ),
    quantityTotal: v.number(),
    imageFileIds: v.array(v.id("_storage")),
    moderationStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("clean"),
        v.literal("flagged"),
        v.literal("failed"),
      ),
    ),
    moderationCategory: v.optional(v.string()),
    moderationTaskId: v.optional(v.id("moderationTasks")),
  })
    .index("by_org_status", ["organizationId", "status"])
    .index("by_org_moderation_status", [
      "organizationId",
      "moderationStatus",
      "status",
    ]),

  catalogMaterials: defineTable({
    organizationId: v.id("organizations"),
    name: v.string(),
    category: v.string(),
    unit: v.string(),
    currentStockMilli: v.number(),
    reorderThresholdMilli: v.optional(v.number()),
    unitPriceCents: v.optional(v.number()),
    costPerUnitCents: v.optional(v.number()),
    color: v.optional(v.string()),
    imageFileId: v.optional(v.id("_storage")),
    moderationStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("clean"),
        v.literal("flagged"),
        v.literal("failed"),
      ),
    ),
    moderationCategory: v.optional(v.string()),
    moderationTaskId: v.optional(v.id("moderationTasks")),
  })
    .index("by_org_category", ["organizationId", "category"])
    .index("by_org_moderation_category", [
      "organizationId",
      "moderationStatus",
      "category",
    ]),

  stockMovements: defineTable({
    organizationId: v.id("organizations"),
    materialId: v.id("catalogMaterials"),
    deltaMilli: v.number(),
    reason: v.union(
      v.literal("initial"),
      v.literal("usage"),
      v.literal("restore"),
      v.literal("adjustment"),
    ),
    actorProfileId: v.optional(v.id("userProfile")),
    referenceId: v.optional(v.string()),
  })
    // Needed for chronological material ledger scans; by_material_reference
    // serves O(1) idempotency lookups by (materialId, referenceId).
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_material", ["materialId"])
    .index("by_material_reference", ["materialId", "referenceId"])
    .index("by_org", ["organizationId"]),

  priceBooks: defineTable({
    organizationId: v.id("organizations"),
    name: v.string(),
    currency: v.string(),
    version: v.number(),
    status: v.union(v.literal("active"), v.literal("archived")),
  }).index("by_org_status", ["organizationId", "status"]),

  priceItems: defineTable({
    priceBookId: v.id("priceBooks"),
    itemId: v.string(),
    variantName: v.optional(v.string()),
    kind: v.union(v.literal("flat"), v.literal("time")),
    amountCents: v.optional(v.number()),
    setupFeeCents: v.optional(v.number()),
    timeRateCents: v.optional(v.number()),
    unitName: v.optional(
      v.union(v.literal("minute"), v.literal("hour"), v.literal("day")),
    ),
  }).index("by_book", ["priceBookId"]),

  fileRecords: defineTable({
    organizationId: v.optional(v.id("organizations")),
    storageId: v.id("_storage"),
    originalName: v.string(),
    mimeType: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("claimed"),
      v.literal("flagged"),
    ),
    moderationStatus: v.union(
      v.literal("pending"),
      v.literal("clean"),
      v.literal("flagged"),
      v.literal("failed"),
      v.literal("skipped"),
    ),
    moderationCategories: v.optional(v.string()),
    moderationTaskId: v.optional(v.id("moderationTasks")),
    moderatedAt: v.optional(v.number()),
    uploadedBy: v.id("userProfile"),
    claimedByType: v.optional(v.string()),
    claimedById: v.optional(v.string()),
  })
    .index("by_storage", ["storageId"])
    .index("by_status", ["status"])
    // Needed for org-wide creation-time ordering (all-status listings);
    // by_org_status serves status-filtered moderation/reconciliation reads.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_org", ["organizationId"])
    .index("by_org_status", ["organizationId", "status"])
    .index("by_claimed_entity", ["claimedByType", "claimedById"]),

  // Two-phase upload intents: phase 1 of trackUpload (an action) records the
  // untracked storage blob here in its own committed mutation, so phase 2 can
  // durably delete rejected blobs from the action (a throwing mutation would
  // roll its storage delete back) and the daily purge can sweep intents that
  // never resolved. Idempotent per (storageId, uploadedBy); `rejected` and
  // `expired` are terminal, `tracked` records the inserted fileRecord.
  uploadIntents: defineTable({
    storageId: v.id("_storage"),
    uploadedBy: v.id("userProfile"),
    organizationId: v.optional(v.id("organizations")),
    originalName: v.string(),
    clientType: v.optional(v.string()),
    clientSize: v.optional(v.number()),
    status: v.union(
      v.literal("pending"),
      v.literal("tracked"),
      v.literal("rejected"),
      v.literal("expired"),
    ),
    fileId: v.optional(v.id("fileRecords")),
    failureReason: v.optional(v.string()),
    createdAt: v.number(),
    resolvedAt: v.optional(v.number()),
  })
    .index("by_storage_uploader", ["storageId", "uploadedBy"])
    .index("by_status_createdAt", ["status", "createdAt"]),

  // Ref-counted entity claims over gateway fileRecords. A file may be claimed
  // by multiple entities; release deletes the matching claim row only.
  fileClaims: defineTable({
    fileId: v.id("fileRecords"),
    organizationId: v.optional(v.id("organizations")),
    claimedByType: v.string(),
    claimedById: v.string(),
    createdAt: v.number(),
  })
    // Needed for release/ref-count scans across all claims for one file;
    // by_file_entity is the narrower idempotency lookup below.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_file", ["fileId"])
    .index("by_entity", ["claimedByType", "claimedById"])
    .index("by_file_entity", ["fileId", "claimedByType", "claimedById"])
    .index("by_org", ["organizationId"]),

  // --------------------------------------------------------
  // PHASE 3: BOOKINGS CORE (generic)
  // --------------------------------------------------------
  bookings: defineTable({
    organizationId: v.id("organizations"),
    kind: v.union(
      v.literal("event"),
      v.literal("service_job"),
      v.literal("resource_booking"),
    ),
    eventTypeId: v.optional(v.id("eventTypes")),
    occurrenceId: v.optional(v.id("occurrences")),
    participantProfileId: v.id("userProfile"),
    assignedStaffProfileId: v.optional(v.id("userProfile")),
    createdByProfileId: v.optional(v.id("userProfile")),
    title: v.string(),
    description: v.string(),
    notes: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("rejected"),
      v.literal("completed"),
      v.literal("cancelled"),
      v.literal("paid"),
      v.literal("claimed"),
    ),
    formResponses: v.optional(v.string()),
    clientRequestId: v.optional(v.string()),
    totalCents: v.number(),
    totalPaidCents: v.number(),
    stockAllocated: v.boolean(),
    stockConsumed: v.optional(v.boolean()),
    fulfillmentMode: v.optional(
      v.union(v.literal("self-service"), v.literal("full-service")),
    ),
    materialMode: v.optional(
      v.union(v.literal("provide-own"), v.literal("buy-from-lab")),
    ),
    pricingVariant: v.optional(v.string()),
    attachmentFileIds: v.optional(v.array(v.id("fileRecords"))),
    archivalDeadline: v.optional(v.number()),
    createdAt: v.optional(v.number()),
    moderationStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("clean"),
        v.literal("flagged"),
        v.literal("failed"),
      ),
    ),
    moderationCategory: v.optional(v.string()),
    moderationTaskId: v.optional(v.id("moderationTasks")),
  })
    .index("by_org_status", ["organizationId", "status"])
    .index("by_occurrence", ["occurrenceId"])
    .index("by_org_participant", ["organizationId", "participantProfileId"])
    .index("by_org_client_request", ["organizationId", "clientRequestId"])
    .index("by_org_creator_client_request", [
      "organizationId",
      "createdByProfileId",
      "clientRequestId",
    ])
    .index("by_assigned_staff", ["organizationId", "assignedStaffProfileId"]),

  bookingLines: defineTable({
    organizationId: v.id("organizations"),
    bookingId: v.id("bookings"),
    itemId: v.string(),
    variantName: v.optional(v.string()),
    kind: v.optional(v.union(v.literal("flat"), v.literal("time"))),
    description: v.string(),
    startsAt: v.number(),
    endsAt: v.number(),
    resourceId: v.optional(v.id("catalogResources")),
    quantity: v.number(),
    setupFeeCents: v.number(),
    timeCostCents: v.number(),
    materialCostCents: v.number(),
    lineTotalCents: v.number(),
    rateCents: v.number(),
    unitName: v.string(),
    durationMinutes: v.number(),
    // Internal zero-priced occupancy rows for secondary event-type resources
    // point to the priced source line they mirror; absent on ordinary lines.
    occupancySourceLineId: v.optional(v.id("bookingLines")),
  })
    .index("by_booking", ["bookingId"])
    .index("by_occupancy_source", ["occupancySourceLineId"])
    .index("by_resource_start", ["resourceId", "startsAt"])
    .index("by_org_start", ["organizationId", "startsAt"]),

  bookingMaterials: defineTable({
    organizationId: v.id("organizations"),
    bookingLineId: v.id("bookingLines"),
    materialId: v.id("catalogMaterials"),
    quantityMilli: v.number(),
    unitPriceCents: v.number(),
    costPerUnitCents: v.optional(v.number()),
    lineCostCents: v.number(),
  })
    .index("by_line", ["bookingLineId"])
    .index("by_org_material", ["organizationId", "materialId"]),

  payments: defineTable({
    organizationId: v.id("organizations"),
    bookingId: v.id("bookings"),
    paymentIntentId: v.optional(v.id("paymentIntents")),
    kind: v.union(v.literal("payment"), v.literal("refund")),
    relatedPaymentId: v.optional(v.id("payments")),
    amountCents: v.number(),
    mode: v.union(
      v.literal("cash"),
      v.literal("gcash"),
      v.literal("card"),
      v.literal("bank"),
      v.literal("other"),
    ),
    reference: v.string(),
    status: v.union(
      v.literal("recorded"),
      v.literal("unverified"),
      v.literal("void"),
    ),
    proofFileIds: v.array(v.id("_storage")),
    proofNote: v.optional(v.string()),
    recordedBy: v.id("userProfile"),
  })
    .index("by_booking", ["bookingId"])
    // Needed for org-wide creation-time ordering (exports/staff listing).
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_org", ["organizationId"])
    .index("by_org_mode_reference", ["organizationId", "mode", "reference"])
    .index("by_org_status_kind", ["organizationId", "status", "kind"])
    .index("by_payment_intent", ["paymentIntentId"]),

  domainEvents: defineTable({
    organizationId: v.optional(v.id("organizations")),
    aggregateType: v.string(),
    aggregateId: v.string(),
    eventType: v.string(),
    payload: v.string(),
    /** Immutable event-time metadata for trust-sensitive consumers (never user-patchable). */
    snapshot: v.optional(v.string()),
    consumedAt: v.number(),
    attempts: v.number(),
    /** Per-aggregate delivery ordering sequence (optional for legacy rows). */
    sequence: v.optional(v.number()),
    /** Dispatcher lane separating state projection from side-effect dispatch. */
    lane: v.optional(v.union(v.literal("state"), v.literal("effect"))),
    /** Earliest time this event may be retried after a failure (0 = now). */
    nextAttemptAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    /** Set when the event exhausted retries and was permanently dead-lettered. */
    deadLetteredAt: v.optional(v.number()),
  })
    .index("by_due", ["consumedAt", "nextAttemptAt"])
    .index("by_org", ["organizationId"])
    // Needed for aggregate-wide scans that do not order by sequence;
    // by_aggregate_sequence orders events within the aggregate.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_aggregate", ["aggregateType", "aggregateId"])
    .index("by_aggregate_sequence", [
      "aggregateType",
      "aggregateId",
      "sequence",
    ])
    // Per-aggregate ordering queries pending rows without scanning past
    // already-consumed history, and dead-lettered state rows directly.
    .index("by_aggregate_lane_consumed_sequence", [
      "aggregateType",
      "aggregateId",
      "lane",
      "consumedAt",
      "sequence",
    ])
    .index("by_aggregate_lane_deadletter_sequence", [
      "aggregateType",
      "aggregateId",
      "lane",
      "deadLetteredAt",
      "sequence",
    ])
    .index("by_lane_due", ["lane", "consumedAt", "nextAttemptAt"]),

  userProfile: defineTable({
    userId: v.string(),
    profilePic: v.optional(v.id("_storage")),
    name: v.string(),
    email: v.string(),
    // Platform privileges (generic-first tenancy): e.g. "org.create".
    privileges: v.optional(
      v.array(v.union(v.literal("platform.admin"), v.literal("org.create"))),
    ),
    // Derived denormalization of `privileges.includes("platform.admin")`,
    // maintained on every production write to `privileges` so the last-admin
    // guard can query the indexed `by_platformAdmin` index without scanning
    // the whole table. Optional for legacy rows: missing/false never counts
    // as an effective platform admin (fail-closed); auth sync paths heal the
    // flag whenever an existing profile is re-synced.
    platformAdmin: v.optional(v.boolean()),
    // Mirrored suspension state (source of truth: Better Auth ban fields,
    // synced via triggers; also set directly by platform-admin actions).
    accountStatus: v.optional(
      v.union(v.literal("active"), v.literal("suspended")),
    ),
    banReason: v.optional(v.string()),
    banExpiresAt: v.optional(v.number()),
    /** Explicit tombstone set only when the auth user is deleted. */
    accountDeletedAt: v.optional(v.number()),
  })
    .index("by_userId", ["userId"])
    .index("by_platformAdmin", ["platformAdmin"])
    .searchIndex("search_email", {
      searchField: "email",
    }),

  // --------------------------------------------------------
  // PHASE 4 — COMMS + NOTIFY (generic)
  // --------------------------------------------------------
  commsConversations: defineTable({
    organizationId: v.id("organizations"),
    title: v.string(),
    kind: v.union(
      v.literal("linked"),
      v.literal("channel"),
      v.literal("direct"),
    ),
    visibility: v.union(v.literal("private"), v.literal("org")),
    linkedType: v.optional(v.string()),
    linkedId: v.optional(v.string()),
    createdBy: v.optional(v.id("userProfile")),
    archived: v.boolean(),
    lastMessageAt: v.optional(v.number()),
  })
    .index("by_org_linked", ["organizationId", "linkedType", "linkedId"])
    .index("by_org_activity", ["organizationId", "lastMessageAt"])
    .index("by_org_visibility", ["organizationId", "visibility"]),

  commsMembers: defineTable({
    organizationId: v.id("organizations"),
    conversationId: v.id("commsConversations"),
    userProfileId: v.id("userProfile"),
  })
    .index("by_conversation_user", ["conversationId", "userProfileId"])
    .index("by_org_user", ["organizationId", "userProfileId"]),

  commsThreads: defineTable({
    organizationId: v.id("organizations"),
    conversationId: v.id("commsConversations"),
    title: v.string(),
    createdBy: v.optional(v.id("userProfile")),
    archived: v.boolean(),
    lastMessageAt: v.optional(v.number()),
    messageCount: v.number(),
  }).index("by_conversation", ["conversationId"]),

  commsMessages: defineTable({
    organizationId: v.id("organizations"),
    conversationId: v.id("commsConversations"),
    threadId: v.id("commsThreads"),
    senderKind: v.union(v.literal("user"), v.literal("system")),
    senderProfileId: v.optional(v.id("userProfile")),
    content: v.string(),
    idempotencyKey: v.optional(v.string()),
    attachmentFileIds: v.optional(v.array(v.id("fileRecords"))),
    moderationStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("clean"),
        v.literal("flagged"),
        v.literal("failed"),
      ),
    ),
    moderationCategory: v.optional(v.string()),
    moderationTaskId: v.optional(v.id("moderationTasks")),
    createdAt: v.optional(v.number()),
  })
    // Keep both: by_thread sorts matching rows by _creationTime, while
    // by_thread_created preserves migrated createdAt ordering for pagination.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_thread", ["threadId"])
    .index("by_thread_created", ["threadId", "createdAt"])
    .index("by_org_idempotency", ["organizationId", "idempotencyKey"]),

  commsReads: defineTable({
    organizationId: v.id("organizations"),
    threadId: v.id("commsThreads"),
    userProfileId: v.id("userProfile"),
    lastReadMessageCount: v.number(),
    lastReadAt: v.number(),
  }).index("by_thread_user", ["threadId", "userProfileId"]),

  commsPresence: defineTable({
    organizationId: v.id("organizations"),
    conversationId: v.id("commsConversations"),
    userProfileId: v.id("userProfile"),
    lastSeenAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_conversation_user", ["conversationId", "userProfileId"])
    .index("by_conversation_expiresAt", ["conversationId", "expiresAt"])
    .index("by_expiresAt", ["expiresAt"]),

  notificationTemplates: defineTable({
    organizationId: v.id("organizations"),
    key: v.string(),
    channel: v.union(v.literal("email"), v.literal("inApp")),
    subjectTemplate: v.string(),
    bodyTemplate: v.string(),
    status: v.union(v.literal("active"), v.literal("archived")),
    updatedBy: v.optional(v.id("userProfile")),
  })
    .index("by_org_key_channel", ["organizationId", "key", "channel"])
    // Needed for org-wide creation-time ordering (not key ordering).
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_org_created", ["organizationId"]),

  notificationSettings: defineTable({
    organizationId: v.id("organizations"),
    quietHoursEnabled: v.boolean(),
    quietHoursStartMinute: v.number(),
    quietHoursEndMinute: v.number(),
    reminderOffsetsMinutes: v.array(v.number()),
    // Bumped on quiet-hours changes so older scheduled recompute continuation
    // chains become stale and exit instead of overlapping newer scans.
    quietRecomputeGeneration: v.optional(v.number()),
    updatedBy: v.optional(v.id("userProfile")),
  }).index("by_org", ["organizationId"]),

  notifications: defineTable({
    organizationId: v.id("organizations"),
    recipientProfileId: v.id("userProfile"),
    channel: v.union(v.literal("email"), v.literal("inApp")),
    templateKey: v.string(),
    eventType: v.string(),
    aggregateType: v.optional(v.string()),
    aggregateId: v.optional(v.string()),
    subject: v.string(),
    body: v.string(),
    payload: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("sent"),
      v.literal("deadLetter"),
      v.literal("cancelled"),
    ),
    idempotencyKey: v.string(),
    fireAt: v.number(),
    // Original requested schedule time when quiet hours deferred `fireAt`, so
    // later settings changes can pull the row earlier; absent means `fireAt`.
    requestedFireAt: v.optional(v.number()),
    nextAttemptAt: v.number(),
    attempts: v.number(),
    lastError: v.optional(v.string()),
    sentAt: v.optional(v.number()),
  })
    .index("by_org_idempotency", ["organizationId", "idempotencyKey"])
    .index("by_status_next", ["status", "nextAttemptAt"])
    .index("by_org_status", ["organizationId", "status"])
    // Needed for org-wide newest-first pagination across all statuses.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_org_created", ["organizationId"])
    .index("by_org_aggregate", [
      "organizationId",
      "aggregateType",
      "aggregateId",
    ])
    .index("by_org_recipient", ["organizationId", "recipientProfileId"]),

  notificationDeliveries: defineTable({
    organizationId: v.id("organizations"),
    notificationId: v.id("notifications"),
    attempt: v.number(),
    provider: v.string(),
    status: v.union(v.literal("sent"), v.literal("failed")),
    error: v.optional(v.string()),
    providerMessageId: v.optional(v.string()),
    providerStatus: v.optional(v.string()),
    providerStatusUpdatedAt: v.optional(v.number()),
    // Provider-status reconciliation aging (additive): legacy rows with all
    // three undefined are treated as due/never-reconciled. The sweep stamps
    // `nextProviderReconcileAt`/`providerReconcileMisses` on non-advancing
    // outcomes and `providerReconcileDone` once misses/age exhaust polling.
    nextProviderReconcileAt: v.optional(v.number()),
    providerReconcileMisses: v.optional(v.number()),
    providerReconcileDone: v.optional(v.boolean()),
  })
    .index("by_notification", ["notificationId"])
    .index("by_provider_message", ["providerMessageId"])
    .index("by_next_provider_reconcile", ["nextProviderReconcileAt"]),

  reminders: defineTable({
    organizationId: v.id("organizations"),
    recipientProfileId: v.id("userProfile"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reminderKey: v.string(),
    referenceTime: v.number(),
    offsetMinutesBefore: v.number(),
    fireAt: v.number(),
    channel: v.union(v.literal("email"), v.literal("inApp")),
    status: v.union(
      v.literal("scheduled"),
      v.literal("dispatched"),
      v.literal("cancelled"),
      v.literal("failed"),
    ),
    idempotencyKey: v.string(),
    context: v.string(),
    attempts: v.optional(v.number()),
    lastError: v.optional(v.string()),
    dispatchedAt: v.optional(v.number()),
    /** Earliest time a failed reminder may retry (backoff). */
    nextAttemptAt: v.optional(v.number()),
  })
    .index("by_org_idempotency", ["organizationId", "idempotencyKey"])
    // Covers numeric nextAttemptAt due scans and explicit missing-nextAttemptAt
    // legacy rows filtered by fireAt due time.
    .index("by_status_next_fire", ["status", "nextAttemptAt", "fireAt"])
    // Needed for org-wide newest-first reminder listing.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_org_created", ["organizationId"])
    .index("by_aggregate", ["organizationId", "aggregateType", "aggregateId"]),

  // --------------------------------------------------------
  // PHASE 6 — COMMS PRODUCT + MONEY/PLATFORM SURFACES
  // --------------------------------------------------------
  commsAnnouncements: defineTable({
    organizationId: v.id("organizations"),
    occurrenceId: v.id("occurrences"),
    sentBy: v.id("userProfile"),
    title: v.string(),
    message: v.string(),
  }),

  notificationPreferences: defineTable({
    organizationId: v.id("organizations"),
    userProfileId: v.id("userProfile"),
    remindersOptOut: v.boolean(),
    announcementsOptOut: v.boolean(),
  }).index("by_org_user", ["organizationId", "userProfileId"]),

  webhookEndpoints: defineTable({
    organizationId: v.id("organizations"),
    url: v.string(),
    description: v.optional(v.string()),
    secret: v.string(),
    active: v.boolean(),
    events: v.array(v.string()),
    // Delivery-affecting configuration revision (URL/events/active/secret).
    // Incremented on every such update; queued deliveries capture the
    // revision at enqueue and are stale once it moves. Optional additively:
    // undefined on legacy rows is treated as revision 0.
    revision: v.optional(v.number()),
  }).index("by_org", ["organizationId"]),

  webhookDeliveries: defineTable({
    organizationId: v.id("organizations"),
    endpointId: v.id("webhookEndpoints"),
    eventId: v.string(),
    eventType: v.string(),
    payload: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("delivered"),
      v.literal("failed"),
      v.literal("deadLetter"),
    ),
    attempts: v.number(),
    lastError: v.optional(v.string()),
    nextAttemptAt: v.number(),
    leaseUntil: v.optional(v.number()),
    // Endpoint revision captured at enqueue. Optional additively: undefined
    // on legacy rows is treated as revision 0, so legacy rows become stale
    // after the endpoint's first revision bump.
    revision: v.optional(v.number()),
  })
    .index("by_status_next", ["status", "nextAttemptAt"])
    .index("by_org", ["organizationId"])
    .index("by_endpoint", ["endpointId"])
    .index("by_status_endpoint", ["status", "endpointId"])
    .index("by_event_endpoint", ["eventId", "endpointId"]),

  moderationTasks: defineTable({
    // Optional because pre-claim file uploads may be untagged (fileRecords
    // organizationId is optional); all content targets require an org and set
    // it. Relaxed from required to optional additively.
    organizationId: v.optional(v.id("organizations")),
    targetType: v.union(
      v.literal("eventType"),
      v.literal("catalogResource"),
      v.literal("catalogMaterial"),
      v.literal("booking"),
      v.literal("commsMessage"),
      v.literal("fileRecord"),
    ),
    targetId: v.string(),
    texts: v.array(v.string()),
    status: v.union(
      v.literal("pending"),
      v.literal("clean"),
      v.literal("flagged"),
      v.literal("failed"),
      v.literal("skipped"),
      v.literal("superseded"),
    ),
    attempts: v.number(),
    nextAttemptAt: v.number(),
    leaseUntil: v.optional(v.number()),
    categories: v.optional(v.string()),
    lastError: v.optional(v.string()),
  })
    .index("by_status_next", ["status", "nextAttemptAt"])
    .index("by_target_status", ["targetType", "targetId", "status"])
    // Needed for retention purge ordered by creation time rather than nextAttemptAt.
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_status", ["status"]),

  paymentIntents: defineTable({
    organizationId: v.id("organizations"),
    bookingId: v.id("bookings"),
    provider: v.union(v.literal("manual"), v.literal("stub")),
    amountCents: v.number(),
    status: v.union(
      v.literal("requiresAction"),
      v.literal("succeeded"),
      v.literal("failed"),
      v.literal("cancelled"),
    ),
    externalRef: v.optional(v.string()),
    createdBy: v.id("userProfile"),
    expiresAt: v.number(),
    settledPaymentId: v.optional(v.id("payments")),
    lastError: v.optional(v.string()),
  })
    .index("by_booking", ["bookingId"])
    .index("by_org_status", ["organizationId", "status"]),
});
