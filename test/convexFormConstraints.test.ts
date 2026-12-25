import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { FieldDef } from "../shared/forms";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Event fixtures create benign text content; moderation is covered elsewhere.
enableUnmoderatedTextForTests();

const HOUR = 3600_000;
const DAY = 86_400_000;
const TEST_TIMEOUT = 45_000;

/** Next Monday 09:00 at the given UTC offset (default Manila +08). */
function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function makerOrg(ctx: Ctx): Promise<Id<"organizations">> {
  const { organizationId } = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "Form Constraints Lab" },
  );
  return organizationId as Id<"organizations">;
}

async function joinAsMember(ctx: Ctx): Promise<Id<"organizations">> {
  const organizationId = await makerOrg(ctx);
  const { invitationId } = await ctx.tMaker.mutation(
    api.identity.memberships.inviteMember,
    { organizationId, email: "delivered+harley@resend.dev", role: "member" },
  );
  await ctx.tHarley.mutation(api.identity.memberships.acceptInvitation, {
    invitationId,
  });
  return organizationId;
}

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

async function createConstrainedEvent(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  slug: string,
  formFields: FieldDef[],
): Promise<Id<"eventTypes">> {
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Constrained Workshop",
      slug,
      description: "Form constraint coverage",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 10,
      formFields,
    },
  );
  return eventTypeId as Id<"eventTypes">;
}

async function firstOccurrenceId(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
): Promise<Id<"occurrences">> {
  const firstStart = nextMonday9am();
  const { seriesId } = await ctx.tMaker.mutation(
    api.events.occurrences.createEventSeries,
    {
      organizationId,
      eventTypeId,
      firstStartTime: firstStart,
      firstEndTime: firstStart + HOUR,
    },
  );
  const occurrences = await ctx.tMaker.query(
    api.events.occurrences.listOccurrencesBySeries,
    { organizationId, seriesId },
  );
  const occurrence = occurrences[0];
  if (!occurrence) throw new Error("occurrence missing");
  return occurrence._id as Id<"occurrences">;
}

async function storedResponses(
  ctx: Ctx,
  registrationId: Id<"registrations">,
): Promise<Record<string, unknown>> {
  const registration = await ctx.t.run(async (c) =>
    c.db.get("registrations", registrationId),
  );
  if (!registration?.formResponses) {
    throw new Error(`registration ${registrationId} missing formResponses`);
  }
  return JSON.parse(registration.formResponses) as Record<string, unknown>;
}

describe("convex form constraints end-to-end", () => {
  test(
    "constrained definitions round-trip via get/storage and gate registration",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await joinAsMember(ctx);
      const eventTypeId = await createConstrainedEvent(
        ctx,
        organizationId,
        "constrained-forms",
        constrainedFields,
      );

      // Definitions round-trip through the viewer DTO and raw storage.
      const dto = await ctx.tMaker.query(api.events.eventTypes.getEventType, {
        organizationId,
        eventTypeId,
      });
      expect(dto.formFields).toEqual(constrainedFields);
      const stored = await ctx.t.run(async (c) =>
        c.db.get("eventTypes", eventTypeId),
      );
      expect(stored?.formFields).toEqual(constrainedFields);

      const occurrenceId = await firstOccurrenceId(
        ctx,
        organizationId,
        eventTypeId,
      );
      const register = (responses: Record<string, unknown>) =>
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId,
          formResponses: JSON.stringify(responses),
        });

      // integer min/max violations
      await expect(
        register({ seats: 0, name: "Ada", attending: false }),
      ).rejects.toThrow(/Invalid registration form: Seats must be >= 1/);
      await expect(
        register({ seats: 11, name: "Ada", attending: false }),
      ).rejects.toThrow(/Invalid registration form: Seats must be <= 10/);
      // text minLength/maxLength violations
      await expect(
        register({ seats: 2, name: "A", attending: false }),
      ).rejects.toThrow(/Invalid registration form: Name is too short/);
      await expect(
        register({ seats: 2, name: "toolongname", attending: false }),
      ).rejects.toThrow(/Invalid registration form: Name is too long/);
      // when-gated required field: applies only when attending === true
      await expect(
        register({ seats: 2, name: "Ada", attending: true }),
      ).rejects.toThrow(/Invalid registration form: Meal note is required/);
      await expect(
        register({ seats: 2, name: "Ada", attending: true, mealNote: "x" }),
      ).rejects.toThrow(/Invalid registration form: Meal note is too short/);

      // Conforming, when-gate off: mealNote not required and not stored.
      const off = await register({ seats: 2, name: "Ada", attending: false });
      expect(off.status).toBe("registered");
      expect(await storedResponses(ctx, off.registrationId)).toEqual({
        seats: 2,
        name: "Ada",
        attending: false,
      });

      // Conforming, when-gate on: mealNote present and stored cleaned.
      const on = await ctx.tMaker.mutation(
        api.events.registrations.registerForOccurrence,
        {
          organizationId,
          occurrenceId,
          formResponses: JSON.stringify({
            seats: 3,
            name: "Maker",
            attending: true,
            mealNote: "  veg please  ",
          }),
        },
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
      const organizationId = await makerOrg(ctx);

      const badDefinitions: Array<{
        slug: string;
        formFields: FieldDef[];
        pattern: RegExp;
      }> = [
        {
          slug: "bad-min-max",
          formFields: [
            {
              key: "seats",
              label: "Seats",
              type: "integer",
              min: 10,
              max: 1,
            },
          ],
          pattern: /formFields min must be <= max/,
        },
        {
          slug: "bad-length-order",
          formFields: [
            {
              key: "name",
              label: "Name",
              type: "text",
              minLength: 5,
              maxLength: 2,
            },
          ],
          pattern: /formFields minLength must be <= maxLength/,
        },
        {
          slug: "bad-negative-length",
          formFields: [
            { key: "name", label: "Name", type: "text", minLength: -1 },
          ],
          pattern: /formFields minLength .*non-negative integer/,
        },
        {
          slug: "bad-fractional-length",
          formFields: [
            { key: "name", label: "Name", type: "text", maxLength: 1.5 },
          ],
          pattern: /formFields maxLength .*non-negative integer/,
        },
        {
          slug: "bad-when-unknown-field",
          formFields: [
            { key: "attending", label: "Attending", type: "boolean" },
            {
              key: "mealNote",
              label: "Meal note",
              type: "text",
              when: { field: "ghost", equals: true },
            },
          ],
          pattern:
            /formFields when\.field 'ghost' .*must reference a known field/,
        },
      ];

      for (const bad of badDefinitions) {
        await expect(
          createConstrainedEvent(ctx, organizationId, bad.slug, bad.formFields),
        ).rejects.toThrow(bad.pattern);
      }

      // when.equals must be a string/number/boolean literal (validator-level).
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          organizationId,
          name: "Constrained Workshop",
          slug: "bad-when-equals",
          description: "Form constraint coverage",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 10,
          formFields: [
            { key: "attending", label: "Attending", type: "boolean" },
            {
              key: "mealNote",
              label: "Meal note",
              type: "text",
              when: {
                field: "attending",
                equals: { nested: true } as unknown as boolean,
              },
            },
          ],
        }),
      ).rejects.toThrow(/Expected one of string, number, boolean/);

      // The update path enforces the same definition domains.
      const eventTypeId = await createConstrainedEvent(
        ctx,
        organizationId,
        "updatable-forms",
        [{ key: "name", label: "Name", type: "text" }],
      );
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
      const dto = await ctx.tMaker.query(api.events.eventTypes.getEventType, {
        organizationId,
        eventTypeId,
      });
      expect(dto.formFields).toEqual(constrainedFields);
    },
    TEST_TIMEOUT,
  );
});
