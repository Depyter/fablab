import { describe, expect, test } from "vitest";
import { type CrossFieldRule, type FieldDef, validateForm } from "./forms";

describe("shared/forms validation hardening", () => {
  test("requiredIf respects the target field's own when gate", () => {
    const fields: FieldDef[] = [
      { key: "trigger", label: "Trigger", type: "text" },
      { key: "mode", label: "Mode", type: "text" },
      {
        key: "detail",
        label: "Detail",
        type: "text",
        when: { field: "mode", equals: "on" },
      },
    ];
    const rules: CrossFieldRule[] = [
      {
        kind: "requiredIf",
        field: "detail",
        whenField: "trigger",
        equals: "yes",
      },
    ];
    const off = validateForm(
      fields,
      { trigger: "yes", mode: "off" },
      { rules },
    );
    expect(off.valid).toBe(true);
    expect(off.cleaned).toEqual({ trigger: "yes", mode: "off" });
    const on = validateForm(fields, { trigger: "yes", mode: "on" }, { rules });
    expect(on.errors).toEqual([
      { key: "detail", code: "required", message: "Detail is required" },
    ]);
  });

  test("textList emits maxLength for maxLength violations and minLength for minLength", () => {
    const fields: FieldDef[] = [
      {
        key: "tags",
        label: "Tags",
        type: "textList",
        minLength: 2,
        maxLength: 4,
      },
    ];
    expect(validateForm(fields, { tags: ["12345"] }).errors).toEqual([
      {
        key: "tags",
        code: "maxLength",
        message: "Tags items must be 2..4 characters",
      },
    ]);
    expect(validateForm(fields, { tags: ["a"] }).errors).toEqual([
      {
        key: "tags",
        code: "minLength",
        message: "Tags items must be 2..4 characters",
      },
    ]);
    expect(validateForm(fields, { tags: ["ab", "abcd"] }).valid).toBe(true);
  });

  test("rejects phantom requiredIf and fieldOrder field references", () => {
    const fields: FieldDef[] = [
      { key: "kind", label: "Kind", type: "text" },
      { key: "detail", label: "Detail", type: "text" },
    ];
    expect(() =>
      validateForm(
        fields,
        { kind: "yes" },
        {
          rules: [
            {
              kind: "requiredIf",
              field: "ghost",
              whenField: "kind",
              equals: "yes",
            },
          ],
        },
      ),
    ).toThrow(/requiredIf field references unknown field: ghost/);
    expect(() =>
      validateForm(
        fields,
        { kind: "yes" },
        {
          rules: [
            {
              kind: "requiredIf",
              field: "detail",
              whenField: "missingTarget",
              equals: "yes",
            },
          ],
        },
      ),
    ).toThrow(/requiredIf whenField references unknown field: missingTarget/);
    expect(() =>
      validateForm(
        fields,
        { kind: "yes" },
        {
          rules: [{ kind: "fieldOrder", before: "ghost", after: "detail" }],
        },
      ),
    ).toThrow(/fieldOrder before references unknown field: ghost/);
  });

  test("requiredIf does not duplicate required when a present field failed validation", () => {
    const fields: FieldDef[] = [
      { key: "attending", label: "Attending", type: "boolean" },
      { key: "phone", label: "Phone", type: "phone" },
    ];
    const rules: CrossFieldRule[] = [
      {
        kind: "requiredIf",
        field: "phone",
        whenField: "attending",
        equals: true,
      },
    ];
    const badPhone = validateForm(
      fields,
      { attending: true, phone: "12" },
      { rules },
    );
    expect(badPhone.errors).toEqual([
      {
        key: "phone",
        code: "format",
        message: "Phone must be a valid phone number",
      },
    ]);
    const missingPhone = validateForm(fields, { attending: true }, { rules });
    expect(missingPhone.errors).toEqual([
      { key: "phone", code: "required", message: "Phone is required" },
    ]);
    const duplicateRequired = validateForm(
      [
        { key: "attending", label: "Attending", type: "boolean" },
        { key: "phone", label: "Phone", type: "phone", required: true },
      ],
      { attending: true },
      { rules },
    );
    expect(duplicateRequired.errors).toEqual([
      { key: "phone", code: "required", message: "Phone is required" },
    ]);
  });

  test("emits type for select/multiSelect/date type mismatches and option for value mismatches", () => {
    const fields: FieldDef[] = [
      { key: "meal", label: "Meal", type: "select", options: ["veg"] },
      {
        key: "extras",
        label: "Extras",
        type: "multiSelect",
        options: ["parking", "shirt"],
      },
      { key: "date", label: "Date", type: "date" },
    ];
    expect(
      validateForm(fields, {
        meal: 5,
        extras: "parking",
        date: 20260502,
      }).errors.map((e) => `${e.key}:${e.code}`),
    ).toEqual(["meal:type", "extras:type", "date:type"]);
    expect(
      validateForm(fields, {
        meal: "fish",
        extras: ["boat"],
        date: "2026-02-30",
      }).errors.map((e) => `${e.key}:${e.code}`),
    ).toEqual(["meal:option", "extras:option", "date:format"]);
    expect(
      validateForm(fields, {
        extras: ["parking", 2],
      }).errors.map((e) => `${e.key}:${e.code}`),
    ).toEqual(["extras:type"]);
  });
});
