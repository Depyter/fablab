import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { FieldDef } from "../shared/forms";
import {
  createEventType,
  createOrg,
  HOUR_MS,
  nextMonday9am,
  setupOrg,
} from "./fixtures";
import { setupUsers, type TestSetup } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

const TEST_TIMEOUT = 45_000;

const constrainedFields: FieldDef[] = [
  {
    key: "seats",
    label: "Seats",
    type: "integer",
    required: true,
    min: 1,
    max: 10,
  },
  {
    key: "name",
    label: "Name",
    type: "text",
    required: true,
    minLength: 2,
    maxLength: 5,
  },
  { key: "attending", label: "Attending", type: "boolean", required: true },
  {
    key: "mealNote",
    label: "Meal note",
    type: "text",
    required: true,
    minLength: 2,
    maxLength: 20,
    when: { field: "attending", equals: true },
  },
];

async function firstOccurrenceId(
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
) {
  const firstStart = nextMonday9am();
  const { seriesId } = await ctx.tMaker.mutation(
    api.events.occurrences.createEventSeries,
    {
      organizationId,
      eventTypeId,
      firstStartTime: firstStart,
      firstEndTime: firstStart + HOUR_MS,
    },
  );
  const occurrence = (
    await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
      organizationId,
      seriesId,
    })
  )[0];
  if (!occurrence) throw new Error("occurrence missing");
  return occurrence._id as Id<"occurrences">;
}

async function storedResponses(
  ctx: TestSetup,
  registrationId: Id<"registrations">,
) {
  const reg = await ctx.t.run((c) => c.db.get("registrations", registrationId));
  if (!reg?.formResponses)
    throw new Error(`registration ${registrationId} missing formResponses`);
  return JSON.parse(reg.formResponses) as Record<string, unknown>;
}

describe("convex form constraints end-to-end", () => {
  test(
    "constrained definitions round-trip via get/storage and gate registration",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Form Constraints Lab");
      const eventTypeId = await createEventType(ctx, organizationId, {
        name: "Constrained Workshop",
        slug: "constrained-forms",
        description: "Form constraint coverage",
        capacity: 10,
        formFields: constrainedFields,
      });

      expect(
        (
          await ctx.tMaker.query(api.events.eventTypes.getEventType, {
            organizationId,
            eventTypeId,
          })
        ).formFields,
      ).toEqual(constrainedFields);
      expect(
        (await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId)))
          ?.formFields,
      ).toEqual(constrainedFields);

      const occurrenceId = await firstOccurrenceId(
        ctx,
        organizationId,
        eventTypeId,
      );
      const register = (
        responses: Record<string, unknown>,
        actor = ctx.tHarley,
      ) =>
        actor.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId,
          formResponses: JSON.stringify(responses),
        });

      const invalidCases: Array<[Record<string, unknown>, RegExp]> = [
        [
          { seats: 0, name: "Ada", attending: false },
          /Invalid registration form: Seats must be >= 1/,
        ],
        [
          { seats: 11, name: "Ada", attending: false },
          /Invalid registration form: Seats must be <= 10/,
        ],
        [
          { seats: 2, name: "A", attending: false },
          /Invalid registration form: Name is too short/,
        ],
        [
          { seats: 2, name: "toolongname", attending: false },
          /Invalid registration form: Name is too long/,
        ],
        [
          { seats: 2, name: "Ada", attending: true },
          /Invalid registration form: Meal note is required/,
        ],
        [
          { seats: 2, name: "Ada", attending: true, mealNote: "x" },
          /Invalid registration form: Meal note is too short/,
        ],
      ];
      for (const [payload, pattern] of invalidCases) {
        await expect(register(payload)).rejects.toThrow(pattern);
      }

      const off = await register({ seats: 2, name: "Ada", attending: false });
      expect(off.status).toBe("registered");
      expect(await storedResponses(ctx, off.registrationId)).toEqual({
        seats: 2,
        name: "Ada",
        attending: false,
      });

      const on = await register(
        {
          seats: 3,
          name: "Maker",
          attending: true,
          mealNote: "  veg please  ",
        },
        ctx.tMaker,
      );
      expect(on.status).toBe("registered");
      expect(await storedResponses(ctx, on.registrationId)).toEqual({
        seats: 3,
        name: "Maker",
        attending: true,
        mealNote: "veg please",
      });
    },
    TEST_TIMEOUT,
  );

  test(
    "invalid constraint definitions are rejected at create and update",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Form Constraints Lab");
      const createWith = (slug: string, formFields: FieldDef[]) =>
        createEventType(ctx, organizationId, {
          name: "Constrained Workshop",
          slug,
          description: "Form constraint coverage",
          capacity: 10,
          formFields,
        });

      const badDefinitions: Array<[string, FieldDef[], RegExp]> = [
        [
          "bad-min-max",
          [{ key: "seats", label: "Seats", type: "integer", min: 10, max: 1 }],
          /formFields min must be <= max/,
        ],
        [
          "bad-length-order",
          [
            {
              key: "name",
              label: "Name",
              type: "text",
              minLength: 5,
              maxLength: 2,
            },
          ],
          /formFields minLength must be <= maxLength/,
        ],
        [
          "bad-negative-length",
          [{ key: "name", label: "Name", type: "text", minLength: -1 }],
          /formFields minLength .*non-negative integer/,
        ],
        [
          "bad-fractional-length",
          [{ key: "name", label: "Name", type: "text", maxLength: 1.5 }],
          /formFields maxLength .*non-negative integer/,
        ],
        [
          "bad-when-unknown-field",
          [
            { key: "attending", label: "Attending", type: "boolean" },
            {
              key: "mealNote",
              label: "Meal note",
              type: "text",
              when: { field: "ghost", equals: true },
            },
          ],
          /formFields when\.field 'ghost' .*must reference a known field/,
        ],
        [
          "bad-when-equals",
          [
            { key: "attending", label: "Attending", type: "boolean" },
            {
              key: "mealNote",
              label: "Meal note",
              type: "text",
              when: { field: "attending", equals: { nested: true } as never },
            },
          ],
          /Expected one of string, number, boolean/,
        ],
      ];
      for (const [slug, formFields, pattern] of badDefinitions) {
        await expect(createWith(slug, formFields)).rejects.toThrow(pattern);
      }

      const eventTypeId = await createWith("updatable-forms", [
        { key: "name", label: "Name", type: "text" },
      ]);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          formFields: [
            { key: "seats", label: "Seats", type: "integer", min: 5, max: 1 },
          ],
        }),
      ).rejects.toThrow(/formFields min must be <= max/);

      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        formFields: constrainedFields,
      });
      expect(
        (
          await ctx.tMaker.query(api.events.eventTypes.getEventType, {
            organizationId,
            eventTypeId,
          })
        ).formFields,
      ).toEqual(constrainedFields);
    },
    TEST_TIMEOUT,
  );
});
