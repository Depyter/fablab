// Schema-driven registration/intake forms: field definitions are data,
// validateForm is a pure function over plain values.

import { parseCalendarDateParts } from "./primitives";

const FIELD_TYPES = [
  "text",
  "integer",
  "boolean",
  "select",
  "multiSelect",
  "date",
  "email",
  "phone",
  "textList",
] as const;

export type FieldType = (typeof FIELD_TYPES)[number];

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  options?: string[]; // select/multiSelect only
  min?: number; // integer only
  max?: number; // integer only
  minLength?: number; // text/email/phone; per-item for textList
  maxLength?: number; // text/email/phone; per-item for textList
  /** Field applies only when another field's raw value strictly equals `equals`. */
  when?: { field: string; equals: string | number | boolean };
}

export type CrossFieldRule =
  | { kind: "fieldOrder"; before: string; after: string; allowEqual?: boolean }
  | {
      kind: "requiredIf";
      field: string;
      whenField: string;
      equals: string | number | boolean;
    };

export type FormErrorCode =
  | "required"
  | "type"
  | "option"
  | "min"
  | "max"
  | "minLength"
  | "maxLength"
  | "format"
  | "order";

export type CleanedValue = string | number | boolean | string[];

export interface FormError {
  key: string;
  code: FormErrorCode;
  message: string;
}

type FieldValidation =
  { ok: true; value: CleanedValue } | { ok: false; error: FormError };

function conditionEquals(
  raw: unknown,
  equals: string | number | boolean,
): boolean {
  if (typeof raw === "string" && typeof equals === "string")
    return raw.trim() === equals.trim();
  return raw === equals;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9\s\-()]+$/;
const RESERVED_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function ownValue(values: Record<string, unknown>, key: string): unknown {
  if (RESERVED_FIELD_KEYS.has(key)) return undefined;
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

function fieldError(
  field: FieldDef,
  code: FormErrorCode,
  message: string,
): FormError {
  return { key: field.key, code, message };
}

function failure(
  field: FieldDef,
  code: FormErrorCode,
  message: string,
): FieldValidation {
  return { ok: false, error: fieldError(field, code, message) };
}

function validateFieldDefs(fields: FieldDef[]): Map<string, FieldDef> {
  const byKey = new Map<string, FieldDef>();
  for (const f of fields) {
    if (!f.key) throw new Error("field key must not be empty");
    if (RESERVED_FIELD_KEYS.has(f.key)) {
      throw new Error(`field key is reserved: ${f.key}`);
    }
    if (!FIELD_TYPES.includes(f.type)) {
      const unknownType: unknown = f.type;
      throw new Error(`unknown field type: ${String(unknownType)}`);
    }
    if (byKey.has(f.key)) throw new Error(`duplicate field key: ${f.key}`);
    byKey.set(f.key, f);
    if (
      (f.type === "select" || f.type === "multiSelect") &&
      (!f.options || f.options.length === 0)
    ) {
      throw new Error(`${f.type} field '${f.key}' must declare options`);
    }
  }
  return byKey;
}

function validateCrossFieldRules(
  rules: ReadonlyArray<CrossFieldRule>,
  fieldsByKey: Map<string, FieldDef>,
): void {
  for (const rule of rules) {
    switch (rule.kind) {
      case "fieldOrder": {
        if (!fieldsByKey.has(rule.before)) {
          throw new Error(
            `fieldOrder before references unknown field: ${rule.before}`,
          );
        }
        if (!fieldsByKey.has(rule.after)) {
          throw new Error(
            `fieldOrder after references unknown field: ${rule.after}`,
          );
        }
        break;
      }
      case "requiredIf": {
        if (!fieldsByKey.has(rule.field)) {
          throw new Error(
            `requiredIf field references unknown field: ${rule.field}`,
          );
        }
        if (!fieldsByKey.has(rule.whenField)) {
          throw new Error(
            `requiredIf whenField references unknown field: ${rule.whenField}`,
          );
        }
        break;
      }
      default: {
        const exhaustive: never = rule;
        throw new Error(
          `unknown cross-field rule kind: ${String((exhaustive as { kind?: unknown }).kind)}`,
        );
      }
    }
  }
}

function validateTextLikeField(field: FieldDef, raw: unknown): FieldValidation {
  if (typeof raw !== "string") {
    return failure(field, "type", `${field.label} must be text`);
  }
  const v = raw.trim();
  if (field.type === "email" && !EMAIL_RE.test(v)) {
    return failure(field, "format", `${field.label} must be a valid email`);
  }
  if (field.type === "phone") {
    const digits = v.replace(/\D/g, "");
    if (!PHONE_RE.test(v) || digits.length < 7 || digits.length > 15) {
      return failure(
        field,
        "format",
        `${field.label} must be a valid phone number`,
      );
    }
  }
  if (field.minLength !== undefined && v.length < field.minLength) {
    return failure(field, "minLength", `${field.label} is too short`);
  }
  if (field.maxLength !== undefined && v.length > field.maxLength) {
    return failure(field, "maxLength", `${field.label} is too long`);
  }
  return { ok: true, value: v };
}

function validateIntegerField(field: FieldDef, raw: unknown): FieldValidation {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
    return failure(field, "type", `${field.label} must be an integer`);
  }
  if (field.min !== undefined && raw < field.min) {
    return failure(field, "min", `${field.label} must be >= ${field.min}`);
  }
  if (field.max !== undefined && raw > field.max) {
    return failure(field, "max", `${field.label} must be <= ${field.max}`);
  }
  return { ok: true, value: raw };
}

function validateBooleanField(field: FieldDef, raw: unknown): FieldValidation {
  if (typeof raw !== "boolean") {
    return failure(field, "type", `${field.label} must be true or false`);
  }
  return { ok: true, value: raw };
}

function validateSelectField(field: FieldDef, raw: unknown): FieldValidation {
  if (typeof raw !== "string") {
    return failure(field, "type", `${field.label} must be text`);
  }
  if (!(field.options ?? []).includes(raw)) {
    return failure(
      field,
      "option",
      `${field.label} must be one of: ${(field.options ?? []).join(", ")}`,
    );
  }
  return { ok: true, value: raw };
}

function validateDateField(field: FieldDef, raw: unknown): FieldValidation {
  if (typeof raw !== "string") {
    return failure(field, "type", `${field.label} must be text`);
  }
  if (!parseCalendarDateParts(raw)) {
    return failure(
      field,
      "format",
      `${field.label} must be a valid YYYY-MM-DD date`,
    );
  }
  return { ok: true, value: raw };
}

function validateMultiSelectField(
  field: FieldDef,
  raw: unknown,
): FieldValidation {
  if (!Array.isArray(raw)) {
    return failure(field, "type", `${field.label} must be a list`);
  }
  if (!isStringArray(raw)) {
    return failure(
      field,
      "type",
      `${field.label} must be a list of text values`,
    );
  }
  const options = field.options ?? [];
  if (raw.some((v) => !options.includes(v))) {
    return failure(
      field,
      "option",
      `${field.label} must be a list drawn from: ${(field.options ?? []).join(", ")}`,
    );
  }
  return { ok: true, value: [...new Set(raw)] };
}

function validateTextListField(
  field: FieldDef,
  textListItems: string[] | undefined,
): FieldValidation {
  if (textListItems === undefined) {
    return failure(
      field,
      "type",
      `${field.label} must be a list of text values`,
    );
  }
  const items = textListItems;
  const minLength = field.minLength;
  const maxLength = field.maxLength;
  if (minLength !== undefined && items.some((v) => v.length < minLength)) {
    return failure(
      field,
      "minLength",
      `${field.label} items must be ${minLength}..${maxLength ?? "∞"} characters`,
    );
  }
  if (maxLength !== undefined && items.some((v) => v.length > maxLength)) {
    return failure(
      field,
      "maxLength",
      `${field.label} items must be ${minLength ?? 1}..${maxLength} characters`,
    );
  }
  return { ok: true, value: items };
}

function validateField(
  field: FieldDef,
  raw: unknown,
  textListItems: string[] | undefined,
): FieldValidation {
  switch (field.type) {
    case "text":
    case "email":
    case "phone":
      return validateTextLikeField(field, raw);
    case "integer":
      return validateIntegerField(field, raw);
    case "boolean":
      return validateBooleanField(field, raw);
    case "select":
      return validateSelectField(field, raw);
    case "date":
      return validateDateField(field, raw);
    case "multiSelect":
      return validateMultiSelectField(field, raw);
    case "textList":
      return validateTextListField(field, textListItems);
  }
}

function isMissingValue(
  raw: unknown,
  textListItems: string[] | undefined,
): boolean {
  return (
    raw === undefined ||
    raw === null ||
    (typeof raw === "string" && raw.trim() === "") ||
    (Array.isArray(raw) && raw.length === 0) ||
    (textListItems !== undefined && textListItems.length === 0)
  );
}

function validateFieldOrder(
  rule: Extract<CrossFieldRule, { kind: "fieldOrder" }>,
  cleaned: Record<string, CleanedValue>,
  errors: FormError[],
): void {
  const before = cleaned[rule.before];
  const after = cleaned[rule.after];
  if (
    (typeof before === "string" || typeof before === "number") &&
    (typeof after === "string" || typeof after === "number")
  ) {
    const bad = rule.allowEqual ? after < before : after <= before;
    if (bad) {
      errors.push({
        key: rule.after,
        code: "order",
        message: `${rule.after} must be ${rule.allowEqual ? "at or after" : "after"} ${rule.before}`,
      });
    }
  }
}

function validateRequiredIf(
  rule: Extract<CrossFieldRule, { kind: "requiredIf" }>,
  values: Record<string, unknown>,
  cleaned: Record<string, CleanedValue>,
  fieldsByKey: Map<string, FieldDef>,
  errors: FormError[],
): void {
  // requiredIf (respects the target field's own `when` applicability)
  if (!conditionEquals(ownValue(values, rule.whenField), rule.equals)) return;
  const target = fieldsByKey.get(rule.field);
  if (
    target?.when &&
    !conditionEquals(ownValue(values, target.when.field), target.when.equals)
  ) {
    return;
  }
  const present = cleaned[rule.field] !== undefined;
  if (!present && !errors.some((e) => e.key === rule.field)) {
    errors.push({
      key: rule.field,
      code: "required",
      message: `${target?.label ?? rule.field} is required`,
    });
  }
}

function validateCrossFieldValues(
  rules: ReadonlyArray<CrossFieldRule>,
  values: Record<string, unknown>,
  cleaned: Record<string, CleanedValue>,
  fieldsByKey: Map<string, FieldDef>,
  errors: FormError[],
): void {
  for (const rule of rules) {
    if (rule.kind === "fieldOrder") {
      validateFieldOrder(rule, cleaned, errors);
    } else {
      validateRequiredIf(rule, values, cleaned, fieldsByKey, errors);
    }
  }
}

export function validateForm(
  fields: FieldDef[],
  values: Record<string, unknown>,
  options?: { rules?: CrossFieldRule[] },
): {
  valid: boolean;
  errors: FormError[];
  cleaned: Record<string, CleanedValue>;
} {
  const fieldsByKey = validateFieldDefs(fields);
  const rules = options?.rules ?? [];
  validateCrossFieldRules(rules, fieldsByKey);

  const errors: FormError[] = [];
  // Null-prototype bag so user-supplied keys can never touch Object.prototype.
  const cleaned: Record<string, CleanedValue> = {};
  Object.setPrototypeOf(cleaned, null);

  for (const field of fields) {
    if (
      field.when &&
      !conditionEquals(ownValue(values, field.when.field), field.when.equals)
    )
      continue;
    const raw = ownValue(values, field.key);
    const textListItems =
      field.type === "textList" && isStringArray(raw)
        ? raw.map((v) => v.trim()).filter((v) => v.length > 0)
        : undefined;
    if (isMissingValue(raw, textListItems)) {
      if (field.required) {
        errors.push(
          fieldError(field, "required", `${field.label} is required`),
        );
      }
      continue;
    }
    const validation = validateField(field, raw, textListItems);
    if (validation.ok) {
      cleaned[field.key] = validation.value;
    } else {
      errors.push(validation.error);
    }
  }

  validateCrossFieldValues(rules, values, cleaned, fieldsByKey, errors);

  return { valid: errors.length === 0, errors, cleaned };
}
