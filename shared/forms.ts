// Schema-driven registration/intake forms: field definitions are data;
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
export type FieldDef = {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  options?: string[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  /** Applies only when another field's raw value equals `equals`. */
  when?: { field: string; equals: string | number | boolean };
};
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
export type FormError = { key: string; code: FormErrorCode; message: string };
type FieldValidation =
  { ok: true; value: CleanedValue } | { ok: false; error: FormError };
function conditionEquals(
  raw: unknown,
  equals: string | number | boolean,
): boolean {
  return typeof raw === "string" && typeof equals === "string"
    ? raw.trim() === equals.trim()
    : raw === equals;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9\s\-()]+$/;
const RESERVED_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
function ownValue(values: Record<string, unknown>, key: string): unknown {
  return RESERVED_FIELD_KEYS.has(key) || !Object.hasOwn(values, key)
    ? undefined
    : values[key];
}
const failure = (
  field: FieldDef,
  code: FormErrorCode,
  message: string,
): FieldValidation => ({ ok: false, error: { key: field.key, code, message } });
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
      !f.options?.length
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
      case "fieldOrder":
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
      case "requiredIf":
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
      default: {
        const unknown: never = rule;
        throw new Error(
          `unknown cross-field rule kind: ${String((unknown as { kind?: unknown }).kind)}`,
        );
      }
    }
  }
}
const textValue = (field: FieldDef, raw: unknown): FieldValidation => {
  if (typeof raw !== "string")
    return failure(field, "type", `${field.label} must be text`);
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
};
function choiceValue(field: FieldDef, raw: unknown): FieldValidation {
  const options = field.options ?? [];
  if (field.type === "multiSelect") {
    if (!Array.isArray(raw))
      return failure(field, "type", `${field.label} must be a list`);
    if (!isStringArray(raw)) {
      return failure(
        field,
        "type",
        `${field.label} must be a list of text values`,
      );
    }
    if (raw.some((v) => !options.includes(v))) {
      return failure(
        field,
        "option",
        `${field.label} must be a list drawn from: ${options.join(", ")}`,
      );
    }
    return { ok: true, value: [...new Set(raw)] };
  }
  if (typeof raw !== "string") {
    return failure(field, "type", `${field.label} must be text`);
  }
  return options.includes(raw)
    ? { ok: true, value: raw }
    : failure(
        field,
        "option",
        `${field.label} must be one of: ${options.join(", ")}`,
      );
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
      return textValue(field, raw);
    case "integer":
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
    case "boolean":
      return typeof raw === "boolean"
        ? { ok: true, value: raw }
        : failure(field, "type", `${field.label} must be true or false`);
    case "select":
    case "multiSelect":
      return choiceValue(field, raw);
    case "date":
      if (typeof raw !== "string") {
        return failure(field, "type", `${field.label} must be text`);
      }
      return parseCalendarDateParts(raw)
        ? { ok: true, value: raw }
        : failure(
            field,
            "format",
            `${field.label} must be a valid YYYY-MM-DD date`,
          );
    case "textList": {
      if (textListItems === undefined) {
        return failure(
          field,
          "type",
          `${field.label} must be a list of text values`,
        );
      }
      const { minLength, maxLength } = field;
      if (
        minLength !== undefined &&
        textListItems.some((v) => v.length < minLength)
      ) {
        return failure(
          field,
          "minLength",
          `${field.label} items must be ${minLength}..${maxLength ?? "∞"} characters`,
        );
      }
      if (
        maxLength !== undefined &&
        textListItems.some((v) => v.length > maxLength)
      ) {
        return failure(
          field,
          "maxLength",
          `${field.label} items must be ${minLength ?? 1}..${maxLength} characters`,
        );
      }
      return { ok: true, value: textListItems };
    }
  }
}
const isMissingValue = (
  raw: unknown,
  textListItems: string[] | undefined,
): boolean =>
  raw === undefined ||
  raw === null ||
  (typeof raw === "string" && raw.trim() === "") ||
  (Array.isArray(raw) && raw.length === 0) ||
  (textListItems !== undefined && textListItems.length === 0);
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
  // Null-prototype bag so user keys never touch Object.prototype.
  const cleaned: Record<string, CleanedValue> = {};
  Object.setPrototypeOf(cleaned, null);
  const cleanedKeys = new Set<string>();
  for (const field of fields) {
    if (
      field.when &&
      !conditionEquals(ownValue(values, field.when.field), field.when.equals)
    ) {
      continue;
    }
    const raw = ownValue(values, field.key);
    const textListItems =
      field.type === "textList" && isStringArray(raw)
        ? raw.map((v) => v.trim()).filter((v) => v.length > 0)
        : undefined;
    if (isMissingValue(raw, textListItems)) {
      if (field.required) {
        errors.push({
          key: field.key,
          code: "required",
          message: `${field.label} is required`,
        });
      }
      continue;
    }
    const validation = validateField(field, raw, textListItems);
    if (validation.ok) {
      cleaned[field.key] = validation.value;
      cleanedKeys.add(field.key);
    } else {
      errors.push(validation.error);
    }
  }
  for (const rule of rules) {
    if (rule.kind === "fieldOrder") {
      const before = cleaned[rule.before];
      const after = cleaned[rule.after];
      if (
        (typeof before === "string" || typeof before === "number") &&
        (typeof after === "string" || typeof after === "number") &&
        (rule.allowEqual ? after < before : after <= before)
      ) {
        errors.push({
          key: rule.after,
          code: "order",
          message: `${rule.after} must be ${rule.allowEqual ? "at or after" : "after"} ${rule.before}`,
        });
      }
      continue;
    }
    if (!conditionEquals(ownValue(values, rule.whenField), rule.equals))
      continue;
    const target = fieldsByKey.get(rule.field);
    if (
      target?.when &&
      !conditionEquals(ownValue(values, target.when.field), target.when.equals)
    ) {
      continue;
    }
    if (
      !cleanedKeys.has(rule.field) &&
      !errors.some((e) => e.key === rule.field)
    ) {
      errors.push({
        key: rule.field,
        code: "required",
        message: `${target?.label ?? rule.field} is required`,
      });
    }
  }
  return { valid: errors.length === 0, errors, cleaned };
}
