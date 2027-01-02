import { describe, expect, test, vi } from "vitest";

const resendMock = vi.hoisted(() => ({
  constructorArgs: [] as Array<Record<string, unknown>>,
}));
vi.mock("@convex-dev/resend", () => ({
  Resend: class MockResend {
    constructor(_component: unknown, options: Record<string, unknown>) {
      resendMock.constructorArgs.push(options);
    }
  },
}));

import { createResendClient } from "../convex/notify/resend";
import { withEnv } from "./testEnv";

describe("notify Resend client configuration", () => {
  test("passes trimmed configured apiKey in non-test mode", async () => {
    await withEnv(
      { RESEND_TEST_MODE: "false", RESEND_API_KEY: "  re_trimmed_key  " },
      () => {
        resendMock.constructorArgs.length = 0;
        createResendClient();
        expect(resendMock.constructorArgs).toEqual([
          expect.objectContaining({
            testMode: false,
            apiKey: "re_trimmed_key",
          }),
        ]);
      },
    );
  });

  test("passes explicit empty key when non-test mode has no configured key", async () => {
    await withEnv(
      { RESEND_TEST_MODE: "false", RESEND_API_KEY: undefined },
      () => {
        resendMock.constructorArgs.length = 0;
        createResendClient();
        expect(resendMock.constructorArgs).toEqual([
          expect.objectContaining({ testMode: false, apiKey: "" }),
        ]);
      },
    );
  });

  test("keeps test-mode fallback apiKey", async () => {
    await withEnv(
      { RESEND_TEST_MODE: "true", RESEND_API_KEY: undefined },
      () => {
        resendMock.constructorArgs.length = 0;
        createResendClient();
        expect(resendMock.constructorArgs).toEqual([
          expect.objectContaining({
            testMode: true,
            apiKey: "test-api-key",
          }),
        ]);
      },
    );
  });
});
