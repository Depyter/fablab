import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), "utf8");
}

describe("identity boundary routing", () => {
  test("memberships service delegates comms offboarding cleanup to comms service", () => {
    const source = readSource("convex/identity/service/memberships.ts");
    expect(source).toMatch(
      /import \{[^}]*removeOrgMemberCommsAccess[^}]*\} from "\.\.\/\.\.\/comms\/service"/,
    );
    expect(source).not.toContain("commsMembers");
  });

  test("profiles service routes file-record access through files gateway service", () => {
    const source = readSource("convex/identity/service/profiles.ts");
    expect(source).toMatch(/from "\.\.\/\.\.\/filesGateway\/service"/);
    expect(source).toContain("getFileRecordById");
    expect(source).toContain("getFileRecordByStorageId");
    expect(source).toContain("claimGatewayFileIds");
    expect(source).toContain("releaseGatewayFileClaimsByStorageIds");
    expect(source).not.toMatch(
      /\.db\.(?:get|query|insert|patch|delete|replace)\(\s*"fileRecords"/,
    );
    expect(source).not.toMatch(/\.query\("fileRecords"\)/);
  });

  test("authz has no direct database access and delegates actor resolution to identity service", () => {
    const source = readSource("convex/lib/authz.ts");
    expect(source).not.toMatch(/ctx\.db|\.db\./);
    expect(source).toMatch(/from "\.\.\/identity\/service"/);
    for (const helper of [
      "getProfileByUserId",
      "getMembershipForOrgUser",
      "getOrganizationById",
      "isProfileSuspendedProfile",
      "resolveDefaultOrganizationMembershipForProfile",
      "countEffectiveMembersWithRole",
      "countMembersWithRole",
    ]) {
      expect(source).toContain(helper);
    }
  });
});
