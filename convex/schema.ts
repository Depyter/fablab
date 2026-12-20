import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  FileStatus,
  MaterialStatus,
  PaymentMode,
  ProjectMaterial,
  ProjectStatus,
  ResourceCategory,
  ResourceStatus,
  ResourceUnit,
  ServiceStatus,
} from "./constants";

export default defineSchema({
  // --------------------------------------------------------
  // EXISTING: Files
  // --------------------------------------------------------
  files: defineTable({
    originalName: v.string(),
    storageId: v.id("_storage"),
    type: v.string(),
    status: v.union(
      v.literal(FileStatus.CLAIMED),
      v.literal(FileStatus.ORPHANED),
      v.literal(FileStatus.FLAGGED),
    ),
    uploadedBy: v.optional(v.id("userProfile")),
    /** Comma-separated list of violated moderation categories (e.g. "harassment,violence"). */
    moderationCategory: v.optional(v.string()),
    /** Timestamp (ms) when moderation completed. */
    moderatedAt: v.optional(v.number()),
  })
    .index("by_storageId", ["storageId"])
    .index("status", ["status"]),

  // --------------------------------------------------------
  // 1. SERVICES: Defines the offering and pricing rules
  // --------------------------------------------------------
  services: defineTable({
    name: v.string(),
    slug: v.string(),
    images: v.array(v.id("_storage")),
    samples: v.array(v.id("_storage")),
    description: v.string(),
    requirements: v.array(v.string()),
    fileTypes: v.array(v.string()),
    resources: v.optional(v.array(v.id("resources"))),

    status: v.union(
      v.literal(ServiceStatus.UNAVAILABLE),
      v.literal(ServiceStatus.AVAILABLE),
    ),
    serviceCategory: v.union(
      v.object({
        type: v.literal("WORKSHOP"),
        amount: v.number(),
        variants: v.optional(
          v.array(v.object({ name: v.string(), amount: v.number() })),
        ),
      }),
      v.object({
        type: v.literal("FABRICATION"),
        availableDays: v.optional(v.array(v.number())),
        materials: v.optional(v.array(v.id("materials"))),
        // Pricing: variable time-based cost
        setupFee: v.number(),
        unitName: v.union(
          v.literal(ResourceUnit.MINUTE),
          v.literal(ResourceUnit.HOUR),
          v.literal(ResourceUnit.DAY),
        ),
        timeRate: v.number(),
        variants: v.optional(
          v.array(
            v.object({
              name: v.string(),
              setupFee: v.number(),
              timeRate: v.number(),
            }),
          ),
        ),
      }),
    ),
  }).index("by_slug", ["slug"]),

  // --------------------------------------------------------
  // 2. RESOURCES: Non-consumable, bookable assets (Time-based)
  // --------------------------------------------------------
  resources: defineTable({
    name: v.string(),
    category: v.union(
      v.literal(ResourceCategory.ROOM),
      v.literal(ResourceCategory.MACHINE),
      v.literal(ResourceCategory.TOOL),
      v.literal(ResourceCategory.MISC),
    ),
    type: v.string(),
    images: v.array(v.id("_storage")),
    description: v.string(),
    status: v.union(
      v.literal(ResourceStatus.UNAVAILABLE),
      v.literal(ResourceStatus.AVAILABLE),
      v.literal(ResourceStatus.UNDER_MAINTENANCE),
    ),
  }).index("by_category", ["category"]),

  // --------------------------------------------------------
  // 3. MATERIALS: Consumable inventory (Quantity-based)
  // --------------------------------------------------------
  materials: defineTable({
    name: v.string(),
    category: v.string(), // e.g., "Filament", "Wood", "Kits"
    unit: v.string(), // e.g., "grams", "sheets", "pcs"
    currentStock: v.number(),
    costPerUnit: v.optional(v.number()),
    pricePerUnit: v.optional(v.number()),
    reorderThreshold: v.optional(v.number()),
    color: v.optional(v.string()),
    status: v.union(
      v.literal(MaterialStatus.IN_STOCK),
      v.literal(MaterialStatus.LOW_STOCK),
      v.literal(MaterialStatus.OUT_OF_STOCK),
    ),
    image: v.optional(v.id("_storage")),
  })
    .index("by_category", ["category"])
    .index("by_status", ["status"]),

  // --------------------------------------------------------
  // 4. RESOURCE USAGE: Atomic session records
  // --------------------------------------------------------
  resourceUsage: defineTable({
    projectId: v.id("projects"),
    resource: v.optional(v.id("resources")),
    service: v.id("services"),

    startTime: v.number(),
    endTime: v.number(),

    // Snapshot of cost and naming at time of session — drives historical records
    snapshot: v.object({
      name: v.string(),
      costAtTime: v.number(),
      unit: v.string(),
    }),
    pricingSnapshot: v.optional(
      v.object({
        duration: v.number(),
        rate: v.number(),
        timeCost: v.number(),
        materialCost: v.number(),
        setupFeePortion: v.number(),
        subtotal: v.number(),
        unitName: v.string(),
        pricingVariant: v.optional(v.string()),
      }),
    ),

    // Inventory deductions mapped to this specific session
    materialsUsed: v.optional(
      v.array(
        v.object({
          materialId: v.id("materials"),
          amountUsed: v.number(),
          snapshot: v.optional(
            v.object({
              name: v.string(),
              unit: v.string(),
              pricePerUnit: v.optional(v.number()),
              costPerUnit: v.optional(v.number()),
            }),
          ),
        }),
      ),
    ),
  })
    .index("by_project", ["projectId"])
    .index("by_service", ["service"])
    .index("by_startTime", ["startTime"])
    .index("by_endTime", ["endTime"])
    .index("by_resource_startTime", ["resource", "startTime"]),

  // --------------------------------------------------------
  // 5. PROJECTS: Parent container — ledger of sessions
  // --------------------------------------------------------
  projects: defineTable({
    name: v.string(),
    description: v.string(),

    // Structural type: determines session logic
    type: v.union(v.literal("WORKSHOP"), v.literal("FABRICATION")),

    // How the session is fulfilled
    fulfillmentMode: v.union(
      v.literal("self-service"),
      v.literal("full-service"),
    ),

    material: v.union(
      v.literal(ProjectMaterial.PROVIDE_OWN),
      v.literal(ProjectMaterial.BUY_FROM_LAB),
    ),

    userId: v.id("userProfile"),
    assignedMaker: v.optional(v.id("userProfile")),
    service: v.id("services"),
    bookingStartTime: v.optional(v.number()),
    bookingEndTime: v.optional(v.number()),

    // Aggregate invoice derived from resourceUsage sessions
    totalInvoice: v.optional(
      v.object({
        subtotal: v.number(),
        tax: v.number(),
        total: v.number(),
      }),
    ),
    pricingSnapshot: v.optional(
      v.object({
        setupFee: v.number(),
        timeCost: v.number(),
        materialCost: v.number(),
        total: v.number(),
        duration: v.number(),
        rate: v.number(),
        unitName: v.string(),
      }),
    ),

    pricing: v.string(), // Chosen variant name (e.g., "Default", "UP", "KID")

    status: v.union(
      v.literal(ProjectStatus.PENDING),
      v.literal(ProjectStatus.APPROVED),
      v.literal(ProjectStatus.REJECTED),
      v.literal(ProjectStatus.COMPLETED),
      v.literal(ProjectStatus.CANCELLED),
      v.literal(ProjectStatus.PAID),
      v.literal(ProjectStatus.CLAIMED),
    ),
    receipt: v.optional(v.id("receipts")),
    files: v.optional(v.array(v.string())),
    notes: v.string(),
    searchText: v.string(),
    archivalDeadline: v.optional(v.number()),
    /** Comma-separated list of violated moderation categories. */
    moderationCategory: v.optional(v.string()),
    /** Timestamp (ms) when moderation completed. */
    moderatedAt: v.optional(v.number()),
  })
    .index("by_userProfile", ["userId"])
    .index("by_status", ["status"])
    .index("by_bookingStartTime", ["bookingStartTime"])
    .index("by_type_bookingStartTime", ["type", "bookingStartTime"])
    .index("by_assignedMaker", ["assignedMaker"])
    .searchIndex("search_body", {
      searchField: "searchText",
      filterFields: ["status"],
    }),

  // --------------------------------------------------------
  // 6. WORKSHOP SESSIONS: Individual scheduled occurrences of a workshop service
  // --------------------------------------------------------
  workshopSessions: defineTable({
    serviceId: v.id("services"),
    date: v.number(),
    startTime: v.number(),
    endTime: v.number(),
    maxSlots: v.number(),
    usedUpSlots: v.number(),
    resources: v.optional(v.array(v.id("resources"))),
    availableMaterials: v.optional(v.array(v.id("materials"))),
    status: v.union(
      v.literal("active"),
      v.literal("cancelled"),
      v.literal("completed"),
    ),
  })
    .index("by_startTime", ["startTime"])
    .index("by_serviceId_startTime", ["serviceId", "startTime"])
    .index("by_status", ["status"]),

  receipts: defineTable({
    receiptString: v.string(),
    paymentMode: v.union(
      v.literal(PaymentMode.CASH),
      v.literal(PaymentMode.GCASH),
      v.literal(PaymentMode.BANK_TRANSFER),
      v.literal(PaymentMode.OTHERS),
    ),
    proof: v.string(),
    files: v.optional(v.array(v.id("_storage"))),
  }),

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
    .index("by_email", ["email"])
    .index("by_org_status", ["organizationId", "status"]),

  auditEvents: defineTable({
    organizationId: v.optional(v.id("organizations")),
    actorProfileId: v.optional(v.id("userProfile")),
    action: v.string(),
    targetType: v.string(),
    targetId: v.string(),
    details: v.optional(v.string()),
  })
    .index("by_org", ["organizationId"])
    .index("by_actor", ["actorProfileId"]),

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
        }),
      ),
    ),
  })
    .index("by_org_slug", ["organizationId", "slug"])
    .index("by_org_status", ["organizationId", "status"]),

  eventSeries: defineTable({
    organizationId: v.id("organizations"),
    eventTypeId: v.id("eventTypes"),
    firstStartTime: v.number(),
    firstEndTime: v.number(),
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
  })
    .index("by_series_start", ["eventSeriesId", "startsAt"])
    .index("by_org_start", ["organizationId", "startsAt"])
    .index("by_type_start", ["eventTypeId", "startsAt"]),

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
    .index("by_org_code", ["organizationId", "checkInCode"]),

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
  }).index("by_type", ["eventTypeId"]),

  eventTypeMaterials: defineTable({
    eventTypeId: v.id("eventTypes"),
    materialId: v.id("catalogMaterials"),
  }).index("by_type", ["eventTypeId"]),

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
  })
    .index("by_org_status", ["organizationId", "status"])
    .index("by_org_category", ["organizationId", "category"]),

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
  }).index("by_org_category", ["organizationId", "category"]),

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
    .index("by_material", ["materialId"])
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
      v.literal("skipped"),
    ),
    moderationCategories: v.optional(v.string()),
    moderatedAt: v.optional(v.number()),
    uploadedBy: v.id("userProfile"),
    claimedByType: v.optional(v.string()),
    claimedById: v.optional(v.string()),
  })
    .index("by_storage", ["storageId"])
    .index("by_owner", ["uploadedBy"])
    .index("by_status", ["status"])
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
  })
    .index("by_org_status", ["organizationId", "status"])
    .index("by_participant", ["participantProfileId"])
    .index("by_occurrence", ["occurrenceId"])
    .index("by_org_participant", ["organizationId", "participantProfileId"])
    .index("by_org_client_request", ["organizationId", "clientRequestId"]),

  bookingLines: defineTable({
    organizationId: v.id("organizations"),
    bookingId: v.id("bookings"),
    itemId: v.string(),
    variantName: v.optional(v.string()),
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
  })
    .index("by_booking", ["bookingId"])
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
  }).index("by_line", ["bookingLineId"]),

  payments: defineTable({
    organizationId: v.id("organizations"),
    bookingId: v.id("bookings"),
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
    recordedBy: v.id("userProfile"),
  })
    .index("by_booking", ["bookingId"])
    // Needed for org-wide creation-time ordering (exports/staff listing).
    // eslint-disable-next-line @convex-dev/no-duplicate-indexes
    .index("by_org", ["organizationId"])
    .index("by_org_mode_reference", ["organizationId", "mode", "reference"]),

  domainEvents: defineTable({
    organizationId: v.optional(v.id("organizations")),
    aggregateType: v.string(),
    aggregateId: v.string(),
    eventType: v.string(),
    payload: v.string(),
    consumedAt: v.number(),
    attempts: v.number(),
    /** Earliest time this event may be retried after a failure (0 = now). */
    nextAttemptAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  })
    .index("by_due", ["consumedAt", "nextAttemptAt"])
    .index("by_org", ["organizationId"])
    .index("by_event_type", ["eventType"])
    .index("by_aggregate", ["aggregateType", "aggregateId"]),

  rooms: defineTable({
    name: v.string(),
    color: v.string(),
    lastMessageText: v.optional(v.string()),
    lastMessageAt: v.optional(v.number()),
    unreadCount: v.optional(v.number()),
    createdVia: v.union(v.literal("Project"), v.literal("Admin/Maker")),
    creator: v.id("userProfile"),
  }).index("by_creator", ["creator"]),

  roomMembers: defineTable({
    roomId: v.id("rooms"),
    participantId: v.id("userProfile"),
  })
    .index("by_participantId", ["participantId"])
    .index("by_roomId_participantId", ["roomId", "participantId"]),

  threads: defineTable({
    roomId: v.id("rooms"),
    projectId: v.optional(v.id("projects")),
    title: v.string(),
    createdBy: v.optional(v.id("userProfile")),
    lastMessageText: v.optional(v.string()),
    lastMessageAt: v.optional(v.number()),
    unreadCount: v.optional(v.number()),
    archived: v.union(v.literal("Archived"), v.literal("Active")),
    messageCount: v.optional(v.number()),
  })
    .index("by_roomId", ["roomId"])
    .index("projectId", ["projectId"]),

  threadReads: defineTable({
    threadId: v.id("threads"),
    userId: v.id("userProfile"),
    lastReadMessageCount: v.number(),
  }).index("by_userId_threadId", ["userId", "threadId"]),

  messages: defineTable({
    content: v.string(),
    file: v.optional(v.array(v.id("_storage"))),
    sender: v.union(v.string(), v.id("userProfile")),
    room: v.id("rooms"),
    threadId: v.id("threads"),
    moderationStatus: v.optional(
      v.union(v.literal("clean"), v.literal("flagged")),
    ),
    moderationCategory: v.optional(v.string()),
  })
    .index("by_room_and_thread", ["room", "threadId"])
    .searchIndex("search_content", {
      searchField: "content",
      filterFields: ["room", "threadId", "sender"],
      staged: false,
    }),

  userProfile: defineTable({
    userId: v.string(),
    profilePic: v.optional(v.id("_storage")),
    name: v.string(),
    email: v.string(),
    // Platform privileges (generic-first tenancy): e.g. "org.create".
    privileges: v.optional(
      v.array(v.union(v.literal("platform.admin"), v.literal("org.create"))),
    ),
    // Mirrored suspension state (source of truth: Better Auth ban fields,
    // synced via triggers; also set directly by platform-admin actions).
    accountStatus: v.optional(
      v.union(v.literal("active"), v.literal("suspended")),
    ),
    banReason: v.optional(v.string()),
    banExpiresAt: v.optional(v.number()),
  })
    .index("by_userId", ["userId"])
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
  })
    .index("by_thread", ["threadId"])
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
  }).index("by_conversation_user", ["conversationId", "userProfileId"]),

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
  }).index("by_notification", ["notificationId"]),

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
  })
    .index("by_org_idempotency", ["organizationId", "idempotencyKey"])
    .index("by_status_fire", ["status", "fireAt"])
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
  })
    .index("by_status_next", ["status", "nextAttemptAt"])
    .index("by_org", ["organizationId"])
    .index("by_endpoint", ["endpointId"])
    .index("by_event_endpoint", ["eventId", "endpointId"]),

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
