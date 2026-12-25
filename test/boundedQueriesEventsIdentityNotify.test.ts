import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { assertBoundedRows } from "../convex/lib/boundedRows";
import { processEmailEvent } from "../convex/notify/service/emailEvents";

describe("assertBoundedRows", () => {
  test("returns rows unchanged at or below the cap", () => {
    const rows = [{ id: 1 }, { id: 2 }];
    expect(assertBoundedRows(rows, 2, "Fixture rows")).toBe(rows);
    expect(assertBoundedRows([], 1, "Fixture rows")).toEqual([]);
  });

  test("fails closed when the lookahead row exceeds the cap", () => {
    const rows = Array.from({ length: 4 }, (_, index) => ({ index }));
    expect(() => assertBoundedRows(rows, 3, "Fixture rows")).toThrowError(
      ConvexError,
    );
    expect(() => assertBoundedRows(rows, 3, "Fixture rows")).toThrow(
      /Fixture rows exceeds the maximum of 3 rows/,
    );
  });

  test("rejects limits that are not positive safe integers", () => {
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertBoundedRows([], limit, "Fixture rows")).toThrow(
        /positive safe integer/,
      );
    }
  });
});

describe("bounded service queries fail closed", () => {
  test("processEmailEvent bounds provider-message delivery rows at 501", async () => {
    let requestedTable = "";
    let requestedIndex = "";
    let requestedIndexField = "";
    let requestedIndexValue = "";
    let requestedTake = 0;
    const rows = Array.from({ length: 501 }, (_, index) => ({ index }));

    const fakeDb = {
      query(table: string) {
        requestedTable = table;
        return {
          withIndex(
            index: string,
            callback: (q: {
              eq(field: string, value: string): unknown;
            }) => unknown,
          ) {
            requestedIndex = index;
            callback({
              eq(field: string, value: string) {
                requestedIndexField = field;
                requestedIndexValue = value;
                return undefined;
              },
            });
            return {
              async take(limit: number) {
                requestedTake = limit;
                return rows.slice(0, limit);
              },
            };
          },
        };
      },
    };
    const ctx = {
      db: fakeDb,
    } as unknown as Parameters<typeof processEmailEvent>[0];
    const args = {
      id: "email-provider-message-1",
      event: { type: "email.delivered", data: {} },
    } as unknown as Parameters<typeof processEmailEvent>[1];

    await expect(processEmailEvent(ctx, args)).rejects.toThrow(
      /Notification deliveries for provider message exceeds the maximum of 500 rows/,
    );
    expect(requestedTable).toBe("notificationDeliveries");
    expect(requestedIndex).toBe("by_provider_message");
    expect(requestedIndexField).toBe("providerMessageId");
    expect(requestedIndexValue).toBe("email-provider-message-1");
    expect(requestedTake).toBe(501);
  });
});
