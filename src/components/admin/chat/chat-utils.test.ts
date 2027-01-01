import { describe, expect, it } from "vitest";
import { formatLegacyRole, kindLabel, threadStatusLabel } from "./chat-utils";

describe("chat label helpers", () => {
  it("returns fallback labels for prototype member names", () => {
    expect(kindLabel("constructor")).toBe("constructor");
    expect(kindLabel("__proto__")).toBe("__proto__");
    expect(formatLegacyRole("constructor")).toBe("Member");
    expect(formatLegacyRole("__proto__")).toBe("Member");
    expect(threadStatusLabel("constructor")).toBe("Constructor");
    expect(threadStatusLabel("__proto__")).toBe("__proto__");
  });

  it("keeps normal label mappings", () => {
    expect(kindLabel("channel")).toBe("Channel");
    expect(formatLegacyRole("admin")).toBe("Admin");
    expect(formatLegacyRole(null)).toBe("Member");
    expect(threadStatusLabel("claimed")).toBe("Claimed");
    expect(threadStatusLabel("other")).toBe("Other");
  });
});
