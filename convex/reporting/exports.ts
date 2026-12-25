// Phase 6 reporting: org-scoped staff-only analytics summary + deterministic
// formula-safe CSV exports built on the shared RFC 4180 CSV kernel.
// Thin endpoints: args validators + authz/staff-tier gates via lib/authz
// policy helpers; read-model projections, bounded scans/caps, DTO allowlists,
// and table access live in service/exports.ts.
import {
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  exportBookingsCsvForOrg,
  exportPaymentsCsvForOrg,
  getOrgAnalyticsSummaryForOrg,
} from "./service/exports";

export type {
  BookingCsvRow,
  CsvExportResult,
  OrgAnalyticsSummary,
  PaymentCsvRow,
} from "./service/exports";

export const getOrgAnalyticsSummary = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await getOrgAnalyticsSummaryForOrg(ctx, {
      organizationId: org._id,
      now: Date.now(),
    });
  },
});

export const exportBookingsCsv = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    requireStaffTier(ctx.actor);
    return await exportBookingsCsvForOrg(ctx, {
      organizationId: org._id,
    });
  },
});

export const exportPaymentsCsv = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    requireStaffTier(ctx.actor);
    return await exportPaymentsCsvForOrg(ctx, {
      organizationId: org._id,
    });
  },
});
