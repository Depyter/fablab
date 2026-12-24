import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), "utf8");
}

function directDomainTableWritesAndReads(source: string): string[] {
  return [
    ...source.matchAll(
      /\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(\s*"([^"]+)"/g,
    ),
  ].map((match) => match[1] ?? "");
}

const CROSS_DOMAIN_TABLES = new Set([
  "organizations",
  "memberships",
  "userProfile",
  "occurrences",
  "registrations",
  "bookings",
  "bookingLines",
]);

describe("notify service boundary routing", () => {
  test("queue service accesses only notification tables and routes identity through identity service", () => {
    const source = readSource("convex/notify/service/queue.ts");
    const tables = directDomainTableWritesAndReads(source);
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) {
      expect(
        ["notifications", "notificationDeliveries"].includes(table),
        table,
      ).toBe(true);
    }
    expect(source).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    for (const helper of [
      "getOrganizationById",
      "getProfileById",
      "hasActiveOrgMembership",
      "isProfileSuspendedProfile",
    ]) {
      expect(source).toContain(helper);
    }
  });

  test("reminders service routes identity, events, and bookings reads through domain services", () => {
    const source = readSource("convex/notify/service/reminders.ts");
    const tables = directDomainTableWritesAndReads(source);
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) {
      expect(table).toBe("reminders");
    }
    expect(source).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(source).toMatch(/from "\.\.\/\.\.\/events\/service"/);
    expect(source).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    for (const helper of [
      "getBookingById",
      "listBookingLinesByBooking",
      "getOccurrenceById",
      "getMembershipForOrgUser",
      "getOrganizationById",
      "getProfileById",
      "isProfileSuspendedProfile",
    ]) {
      expect(source).toContain(helper);
    }
  });

  test("announcements service routes events and identity reads through domain services", () => {
    const source = readSource("convex/notify/service/announcements.ts");
    const tables = directDomainTableWritesAndReads(source);
    expect(tables).toEqual(["commsAnnouncements"]);
    expect(source).toMatch(/from "\.\.\/\.\.\/events\/service"/);
    expect(source).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    expect(source).not.toMatch(/from "\.\.\/\.\.\/lib\/authz"/);
    for (const helper of [
      "getOccurrenceById",
      "listRegistrationDocsByOccurrence",
      "getMembershipForOrgUser",
      "getProfileById",
      "isActiveOrgMembership",
      "isProfileSuspendedProfile",
    ]) {
      expect(source).toContain(helper);
    }
  });

  test("owned notify services contain no direct cross-domain table access", () => {
    for (const file of ["queue.ts", "reminders.ts", "announcements.ts"]) {
      const source = readSource(`convex/notify/service/${file}`);
      const tables = directDomainTableWritesAndReads(source);
      for (const table of tables) {
        expect(
          CROSS_DOMAIN_TABLES.has(table),
          `${file} accesses ${table}`,
        ).toBe(false);
      }
    }
  });
});
