import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

function readReportingExportsService(): string {
  return readFileSync(
    path.resolve("convex/reporting/service/exports.ts"),
    "utf8",
  );
}

describe("reporting service boundary routing", () => {
  test("exports service performs no direct table access", () => {
    const source = readReportingExportsService();
    expect(source).not.toMatch(/ctx\.db\b/);
    expect(source).not.toMatch(
      /\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(/,
    );
    for (const table of [
      "bookings",
      "payments",
      "paymentIntents",
      "occurrences",
      "registrations",
      "eventFeedback",
      "notifications",
      "userProfile",
    ]) {
      expect(source).not.toMatch(
        new RegExp(`\\.(?:query|get)\\(\\s*"${table}"`),
      );
    }
  });

  test("exports service routes reads through provider context service barrels", () => {
    const source = readReportingExportsService();
    expect(source).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(source).toMatch(/from "\.\.\/\.\.\/events\/service"/);
    expect(source).toMatch(/from "\.\.\/\.\.\/notify\/service"/);
    expect(source).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    for (const helper of [
      "listBookingDocsByOrg",
      "listPaymentDocsByOrg",
      "listOpenPaymentIntentsForOrg",
      "summarizeFeedbackForOrg",
      "countScheduledFutureOccurrencesForOrg",
      "listRegistrationDocsByOrgStatus",
      "getNotificationStatusCountsForOrg",
      "getProfileDisplayName",
    ]) {
      expect(source).toContain(helper);
    }
  });

  test("exports service does not import provider endpoint handlers or authz", () => {
    const source = readReportingExportsService();
    expect(source).not.toMatch(
      /from "\.\.\/\.\.\/bookings\/(?:bookings|payments|paymentIntents|queries|bookingsManage)"/,
    );
    expect(source).not.toMatch(
      /from "\.\.\/\.\.\/events\/(?:occurrences|registrations|feedback)"/,
    );
    expect(source).not.toMatch(
      /from "\.\.\/\.\.\/notify\/(?:queue|reminders)"/,
    );
    expect(source).not.toMatch(/from "\.\.\/\.\.\/identity\/profiles"/);
    expect(source).not.toMatch(/from "\.\.\/\.\.\/lib\/authz"/);
  });
});
