import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), "utf8");
}

const COMMS_TABLES = new Set([
  "commsConversations",
  "commsThreads",
  "commsMembers",
  "commsMessages",
  "commsReads",
  "commsPresence",
]);

describe("comms boundary routing", () => {
  test("comms service modules only directly access comms tables", () => {
    const serviceDir = path.resolve("convex/comms/service");
    const tableAccess =
      /ctx\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(\s*"([^"]+)"/g;
    for (const file of [
      "access.ts",
      "chatCore.ts",
      "chatMessages.ts",
      "chatSystem.ts",
      "presence.ts",
    ]) {
      const source = readFileSync(path.join(serviceDir, file), "utf8");
      const matches = [...source.matchAll(tableAccess)];
      expect(
        matches.length,
        `${file}: expected direct comms table access`,
      ).toBeGreaterThan(0);
      for (const match of matches) {
        const table = match[1] ?? "";
        expect(COMMS_TABLES.has(table), `${file}: direct ${table} access`).toBe(
          true,
        );
      }
    }
  });

  test("access service routes identity and booking reads through provider services", () => {
    const source = readSource("convex/comms/service/access.ts");
    expect(source).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    expect(source).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(source).toContain("getProfileById");
    expect(source).toContain("getMembershipForOrgUser");
    expect(source).toContain("isActiveOrgMembership");
    expect(source).toContain("getBookingById");
    expect(source).not.toMatch(
      /ctx\.db\s*\.\s*(?:get|query|insert|patch|replace|delete)\(\s*"(?:userProfile|memberships|organizations|bookings)"/,
    );
  });

  test("chat core and messages services route identity reads through identity service", () => {
    const coreSource = readSource("convex/comms/service/chatCore.ts");
    expect(coreSource).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    expect(coreSource).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(coreSource).toContain("getProfileById");
    expect(coreSource).toContain("listOrgMembershipsByRole");
    expect(coreSource).toContain("getBookingById");
    expect(coreSource).not.toMatch(
      /ctx\.db\s*\.\s*(?:get|query|insert|patch|replace|delete)\(\s*"(?:userProfile|memberships|organizations|bookings)"/,
    );

    const messagesSource = readSource("convex/comms/service/chatMessages.ts");
    expect(messagesSource).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    expect(messagesSource).toMatch(/from "\.\.\/\.\.\/filesGateway\/service"/);
    expect(messagesSource).toContain("getProfileById");
    expect(messagesSource).toContain("getMembershipForOrgUser");
    expect(messagesSource).not.toMatch(
      /ctx\.db\s*\.\s*(?:get|query|insert|patch|replace|delete)\(\s*"(?:userProfile|memberships|organizations|bookings)"/,
    );
  });

  test("chat system service routes booking reads through bookings service", () => {
    const source = readSource("convex/comms/service/chatSystem.ts");
    expect(source).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(source).toContain("getBookingById");
    expect(source).not.toMatch(
      /ctx\.db\s*\.\s*(?:get|query|insert|patch|replace|delete)\(\s*"(?:userProfile|memberships|organizations|bookings)"/,
    );
  });

  test("presence service reads identity profiles through comms access helpers", () => {
    const source = readSource("convex/comms/service/presence.ts");
    expect(source).toMatch(/from "\.\/access"/);
    expect(source).toContain("isActiveOrgMemberProfile");
    expect(source).not.toMatch(
      /ctx\.db\s*\.\s*(?:get|query|insert|patch|replace|delete)\(\s*"(?:userProfile|memberships|organizations|bookings)"/,
    );
  });
});
