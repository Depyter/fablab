// Schema-driven registration/intake forms: field definitions are data,
// validateForm is a pure function over plain values.

export type FieldType =
  | "text"
  | "integer"
  | "boolean"
  | "select"
  | "multiSelect"
  | "date"
  | "email"
  | "phone"
  | "textList";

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

function conditionEquals(
  raw: unknown,
  equals: string | number | boolean,
): boolean {
  if (typeof raw === "string" && typeof equals === "string")
    return raw.trim() === equals.trim();
  return raw === equals;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FIELD_TYPES: ReadonlyArray<FieldType> = [
  "text",
  "integer",
  "boolean",
  "select",
  "multiSelect",
  "date",
  "email",
  "phone",
  "textList",
];
const RESERVED_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidCalendarDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  // Avoid Date.UTC's two-digit-year quirk (years 0..99 map to 1900..1999)
  // by setting the full year explicitly and round-tripping the components.
  const dt = new Date(0);
  dt.setUTCHours(0, 0, 0, 0);
  dt.setUTCFullYear(y, mo - 1, d);
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

function ownValue(values: Record<string, unknown>, key: string): unknown {
  if (RESERVED_FIELD_KEYS.has(key)) return undefined;
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

const PHONE_RE = /^\+?[0-9\s\-()]+$/;

export function validateForm(
  fields: FieldDef[],
  values: Record<string, unknown>,
  options?: { rules?: CrossFieldRule[] },
): {
  valid: boolean;
  errors: FormError[];
  cleaned: Record<string, CleanedValue>;
} {
  const seen = new Set<string>();
  for (const f of fields) {
    if (!f.key) throw new Error("field key must not be empty");
    if (RESERVED_FIELD_KEYS.has(f.key)) {
      throw new Error(`field key is reserved: ${f.key}`);
    }
    if (!FIELD_TYPES.includes(f.type)) {
      throw new Error(`unknown field type: ${String(f.type)}`);
    }
    if (seen.has(f.key)) throw new Error(`duplicate field key: ${f.key}`);
    seen.add(f.key);
    if (
      (f.type === "select" || f.type === "multiSelect") &&
      (!f.options || f.options.length === 0)
    ) {
      throw new Error(`${f.type} field '${f.key}' must declare options`);
    }
  }

  const errors: FormError[] = [];
  // Null-prototype bag so user-supplied keys can never touch Object.prototype.
  const cleaned = Object.create(null) as Record<string, CleanedValue>;

  for (const field of fields) {
    if (
      field.when &&
      !conditionEquals(ownValue(values, field.when.field), field.when.equals)
    )
      continue;
    const raw = ownValue(values, field.key);
    let textListItems: string[] | undefined;
    if (
      field.type === "textList" &&
      Array.isArray(raw) &&
      raw.every((v) => typeof v === "string")
    ) {
      textListItems = (raw as string[])
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
    }
    const missing =
      raw === undefined ||
      raw === null ||
      (typeof raw === "string" && raw.trim() === "") ||
      (Array.isArray(raw) && raw.length === 0) ||
      (textListItems !== undefined && textListItems.length === 0);
    if (missing) {
      if (field.required) {
        errors.push({
          key: field.key,
          code: "required",
          message: `${field.label} is required`,
        });
      }
      continue;
    }

    switch (field.type) {
      case "text":
      case "email":
      case "phone": {
        if (typeof raw !== "string") {
          errors.push({
            key: field.key,
            code: "type",
            message: `${field.label} must be text`,
          });
          break;
        }
        const v = raw.trim();
        if (field.type === "email" && !EMAIL_RE.test(v)) {
          errors.push({
            key: field.key,
            code: "format",
            message: `${field.label} must be a valid email`,
          });
          break;
        }
        if (field.type === "phone") {
          const digits = v.replace(/\D/g, "");
          if (!PHONE_RE.test(v) || digits.length < 7 || digits.length > 15) {
            errors.push({
              key: field.key,
              code: "format",
              message: `${field.label} must be a valid phone number`,
            });
            break;
          }
        }
        if (field.minLength !== undefined && v.length < field.minLength) {
          errors.push({
            key: field.key,
            code: "minLength",
            message: `${field.label} is too short`,
          });
          break;
        }
        if (field.maxLength !== undefined && v.length > field.maxLength) {
          errors.push({
            key: field.key,
            code: "maxLength",
            message: `${field.label} is too long`,
          });
          break;
        }
        cleaned[field.key] = v;
        break;
      }
      case "integer": {
        if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
          errors.push({
            key: field.key,
            code: "type",
            message: `${field.label} must be an integer`,
          });
          break;
        }
        if (field.min !== undefined && raw < field.min) {
          errors.push({
            key: field.key,
            code: "min",
            message: `${field.label} must be >= ${field.min}`,
          });
          break;
        }
        if (field.max !== undefined && raw > field.max) {
          errors.push({
            key: field.key,
            code: "max",
            message: `${field.label} must be <= ${field.max}`,
          });
          break;
        }
        cleaned[field.key] = raw;
        break;
      }
      case "boolean": {
        if (typeof raw !== "boolean") {
          errors.push({
            key: field.key,
            code: "type",
            message: `${field.label} must be true or false`,
          });
          break;
        }
        cleaned[field.key] = raw;
        break;
      }
      case "select": {
        if (typeof raw !== "string" || !(field.options ?? []).includes(raw)) {
          errors.push({
            key: field.key,
            code: "option",
            message: `${field.label} must be one of: ${(field.options ?? []).join(", ")}`,
          });
          break;
        }
        cleaned[field.key] = raw;
        break;
      }
      case "date": {
        if (typeof raw !== "string" || !isValidCalendarDate(raw)) {
          errors.push({
            key: field.key,
            code: "format",
            message: `${field.label} must be a valid YYYY-MM-DD date`,
          });
          break;
        }
        cleaned[field.key] = raw;
        break;
      }
      case "multiSelect": {
        if (
          !Array.isArray(raw) ||
          raw.some(
            (v) => typeof v !== "string" || !(field.options ?? []).includes(v),
          )
        ) {
          errors.push({
            key: field.key,
            code: "option",
            message: `${field.label} must be a list drawn from: ${(field.options ?? []).join(", ")}`,
          });
          break;
        }
        cleaned[field.key] = [...new Set(raw as string[])];
        break;
      }
      case "textList": {
        if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
          errors.push({
            key: field.key,
            code: "type",
            message: `${field.label} must be a list of text values`,
          });
          break;
        }
        const items = textListItems ?? [];
        if (
          items.some(
            (v) =>
              (field.minLength !== undefined && v.length < field.minLength) ||
              (field.maxLength !== undefined && v.length > field.maxLength),
          )
        ) {
          errors.push({
            key: field.key,
            code: "minLength",
            message: `${field.label} items must be ${field.minLength ?? 1}..${field.maxLength ?? "∞"} characters`,
          });
          break;
        }
        cleaned[field.key] = items;
        break;
      }
      default: {
        errors.push({
          key: field.key,
          code: "type",
          message: `${field.label} has an unsupported field type`,
        });
        break;
      }
    }
  }

  for (const rule of options?.rules ?? []) {
    if (rule.kind === "fieldOrder") {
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
    } else {
      // requiredIf (respects the target field's own `when` applicability)
      if (conditionEquals(ownValue(values, rule.whenField), rule.equals)) {
        const target = fields.find((f) => f.key === rule.field);
        if (
          target?.when &&
          !conditionEquals(
            ownValue(values, target.when.field),
            target.when.equals,
          )
        ) {
          continue;
        }
        const present = cleaned[rule.field] !== undefined;
        if (
          !present &&
          !errors.some((e) => e.key === rule.field && e.code === "required")
        ) {
          errors.push({
            key: rule.field,
            code: "required",
            message: `${target?.label ?? rule.field} is required`,
          });
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, cleaned };
}
