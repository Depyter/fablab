// Security regression coverage for P2: NODE_ENV=test / VITEST=true must never
// make the production webhook egress resolver return a fixed public address
// for every hostname. The default resolver is always Node DNS or DoH; tests
// install a deterministic resolver explicitly through test/helper.ts.
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  assertEgressAllowed,
  createDefaultEgressResolver,
  fetchWithEgressPolicy,
} from "../convex/lib/providers/egress";
import {
  isPermanentProviderError,
  PermanentProviderError,
} from "../convex/lib/providers/errors";
import {
  dispatchDueWebhookDeliveries,
  setWebhookDeliveryEgressForTests,
} from "../convex/webhooks/service/delivery";

const egressMocks = vi.hoisted(() => ({
  createDefaultArgs: [] as unknown[][],
  resolvedHosts: [] as string[],
}));

vi.mock("../convex/lib/providers/egress", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../convex/lib/providers/egress")>();
  return {
    ...actual,
    createDefaultEgressResolver: (
      ...args: Parameters<typeof actual.createDefaultEgressResolver>
    ) => {
      egressMocks.createDefaultArgs.push(args);
      if (args.length > 0) {
        return actual.createDefaultEgressResolver(...args);
      }
      // Stand-in for the runtime default so the delivery action test exercises
      // default resolver selection without real network DNS/DoH I/O. Returning
      // a private address makes a leaked fixed-public-resolver bypass visible:
      // the blocked answer must reach the egress gate and skip target fetch.
      return {
        resolve: async (hostname: string) => {
          egressMocks.resolvedHosts.push(hostname);
          return ["10.0.0.5"];
        },
      };
    },
  };
});

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected function to reject");
}

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_VITEST = process.env.VITEST;

function enableTestEnvFlags(): void {
  process.env.NODE_ENV = "test";
  process.env.VITEST = "true";
}

afterEach(() => {
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  if (ORIGINAL_VITEST === undefined) delete process.env.VITEST;
  else process.env.VITEST = ORIGINAL_VITEST;
  setWebhookDeliveryEgressForTests(null);
  egressMocks.createDefaultArgs.length = 0;
  egressMocks.resolvedHosts.length = 0;
});

describe("webhook egress resolver environment gating", () => {
  test("NODE_ENV=test/VITEST=true keeps Node DNS and DoH validation fail-closed", async () => {
    enableTestEnvFlags();

    const lookup = vi.fn(async () => [{ address: "127.0.0.1", family: 4 }]);
    const nodeResolver = createDefaultEgressResolver({
      nodeDnsAvailable: true,
      nodeDnsModule: { lookup },
    });
    const nodeError = await captureError(() =>
      assertEgressAllowed("https://intranet.example.com/hook", nodeResolver),
    );
    expect(nodeError).toBeInstanceOf(PermanentProviderError);
    expect(isPermanentProviderError(nodeError)).toBe(true);
    expect(String((nodeError as Error).message)).toMatch(/blocked/);
    expect(lookup).toHaveBeenCalledWith("intranet.example.com", {
      all: true,
      verbatim: true,
    });

    let dohCalls = 0;
    const dohResolver = createDefaultEgressResolver({
      nodeDnsAvailable: false,
      doh: {
        fetchImpl: async (input) => {
          dohCalls++;
          const type = new URL(String(input)).searchParams.get("type");
          return new Response(
            JSON.stringify({
              Status: 0,
              Answer: type === "A" ? [{ type: 1, data: "10.0.0.9" }] : [],
            }),
            { status: 200 },
          );
        },
      },
    });
    const targetFetch = vi.fn(
      async () => new Response("never", { status: 200 }),
    );
    const dohError = await captureError(() =>
      fetchWithEgressPolicy("https://intranet.example.com/hook", dohResolver, {
        fetchImpl: targetFetch,
      }),
    );
    expect(dohError).toBeInstanceOf(PermanentProviderError);
    expect(String((dohError as Error).message)).toMatch(/blocked/);
    expect(dohCalls).toBe(2);
    expect(targetFetch).not.toHaveBeenCalled();
  });

  test("dispatch selects the production default resolver under test env flags without explicit injection", async () => {
    enableTestEnvFlags();
    setWebhookDeliveryEgressForTests(null);

    const now = Date.now();
    const delivery = {
      _id: "delivery_1",
      organizationId: "org_1",
      endpointId: "endpoint_1",
      eventId: "event_1",
      eventType: "booking.created",
      payload: JSON.stringify({ ok: true }),
      attempts: 0,
      nextAttemptAt: now,
      leaseUntil: now + 60_000,
    };
    const endpoint = {
      _id: "endpoint_1",
      organizationId: "org_1",
      url: "https://webhook.example.com/hook",
      secret: "secret-0123456789abcdefghijklmnop",
      active: true,
      events: ["booking.created"],
    };
    const mutationResults: unknown[] = [
      { deliveries: [delivery], endpoints: [endpoint], cancelled: 0 },
      { proceed: true, cancelled: false, stale: false },
      {
        attempt: 1,
        status: "failed",
        deadLettered: false,
        finalized: false,
        stale: false,
      },
    ];
    const runMutation = vi.fn(async () => mutationResults.shift());
    const targetFetch = vi.fn(async () => new Response(null, { status: 204 }));

    const result = await dispatchDueWebhookDeliveries(
      { runMutation } as unknown as Parameters<
        typeof dispatchDueWebhookDeliveries
      >[0],
      { limit: 1, now },
      { fetchImpl: targetFetch },
    );

    expect(egressMocks.createDefaultArgs).toEqual([[]]);
    expect(egressMocks.resolvedHosts).toEqual(["webhook.example.com"]);
    expect(targetFetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      processed: 1,
      delivered: 0,
      failed: 1,
      deadLettered: 0,
      cancelled: 0,
    });
    const recordCall = runMutation.mock.calls[2] as unknown[] | undefined;
    const recordArgs = recordCall?.[1] as
      | { success: boolean; error?: string }
      | undefined;
    expect(recordArgs?.success).toBe(false);
    expect(recordArgs?.error).toMatch(/blocked/);
  });
});
