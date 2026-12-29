// Phase 4 notify: default notification templates as plain data plus strict
// placeholder rendering (no silent fallback for missing variables, malformed
// placeholders rejected, interpolation values HTML-escaped).

export interface NotificationTemplateData {
  subjectTemplate: string;
  bodyTemplate: string;
}

export const DEFAULT_NOTIFICATION_TEMPLATES: Record<
  string,
  NotificationTemplateData
> = {
  "booking.created": {
    subjectTemplate: "Booking received: {{bookingTitle}}",
    bodyTemplate:
      'Hello {{participantName}}, your booking "{{bookingTitle}}" has been received. Total: {{totalCents}} minor units.',
  },
  "booking.statusChanged": {
    subjectTemplate: "Booking update: {{bookingTitle}}",
    bodyTemplate:
      'Hello {{participantName}}, your booking "{{bookingTitle}}" is now {{to}} (previously {{from}}).',
  },
  "booking.cancelled": {
    subjectTemplate: "Booking cancelled: {{bookingTitle}}",
    bodyTemplate:
      'Hello {{participantName}}, your booking "{{bookingTitle}}" has been cancelled.',
  },
  "booking.rescheduled": {
    subjectTemplate: "Booking rescheduled",
    bodyTemplate:
      "{{title}} has been rescheduled to {{startsAt}} – {{endsAt}}.",
  },
  "occurrence.rescheduled": {
    subjectTemplate: "Occurrence rescheduled",
    bodyTemplate:
      "{{eventTypeName}} has been rescheduled to {{startsAt}} – {{endsAt}}.",
  },
  "occurrence.cancelled": {
    subjectTemplate: "Occurrence cancelled",
    bodyTemplate: "{{eventTypeName}} on {{startsAt}} has been cancelled.",
  },
  "payment.recorded": {
    subjectTemplate: "Payment received: {{bookingTitle}}",
    bodyTemplate:
      'Hello {{participantName}}, we recorded a payment of {{amountCents}} minor units for "{{bookingTitle}}" (reference {{reference}}).',
  },
  "payment.submitted": {
    subjectTemplate: "Payment submitted: {{bookingTitle}}",
    bodyTemplate:
      'Hello {{participantName}}, your payment of {{amountCents}} minor units for "{{bookingTitle}}" (reference {{reference}}) is awaiting verification.',
  },
  "payment.refunded": {
    subjectTemplate: "Refund issued: {{bookingTitle}}",
    bodyTemplate:
      'Hello {{participantName}}, a refund of {{amountCents}} minor units was issued for "{{bookingTitle}}".',
  },
  "reminder.upcoming": {
    subjectTemplate: "Reminder: {{bookingTitle}}",
    bodyTemplate:
      'Hello {{participantName}}, this is a reminder for "{{bookingTitle}}" scheduled at {{startsAt}}.',
  },
  "announcement.generic": {
    subjectTemplate: "Announcement: {{title}}",
    bodyTemplate: "{{message}}",
  },
};

/** Variables each template key is allowed to reference from custom overrides. */
export const TEMPLATE_VARIABLES: Record<string, readonly string[]> = {
  "booking.created": ["bookingTitle", "participantName", "totalCents", "kind"],
  "booking.statusChanged": ["bookingTitle", "participantName", "from", "to"],
  "booking.cancelled": ["bookingTitle", "participantName"],
  "booking.rescheduled": ["title", "startsAt", "endsAt"],
  "occurrence.rescheduled": ["eventTypeName", "startsAt", "endsAt"],
  "occurrence.cancelled": ["eventTypeName", "startsAt"],
  "payment.recorded": [
    "bookingTitle",
    "participantName",
    "amountCents",
    "reference",
    "verified",
  ],
  "payment.submitted": [
    "bookingTitle",
    "participantName",
    "amountCents",
    "reference",
    "verified",
  ],
  "payment.refunded": ["bookingTitle", "participantName", "amountCents"],
  "reminder.upcoming": ["bookingTitle", "participantName", "startsAt"],
  "announcement.generic": ["title", "message"],
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Reverses escapeHtml for plain-text email bodies/list consumers. */
export function unescapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
  };
  return value.replace(
    /&(?:amp|lt|gt|quot|#39);/g,
    (entity) => entities[entity] ?? entity,
  );
}

function isControlCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** Strips C0/C1 control chars (incl. CR/LF), collapses whitespace, trims. */
export function sanitizeHeaderText(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    out += isControlCode(code) ? " " : ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * `escapedBody` is stored HTML-escaped (variables escaped by renderTemplate),
 * so embed it as-is after newline conversion — never escape it a second time.
 */
export function buildNotificationEmailHtml(escapedBody: string): string {
  const bodyHtml = escapedBody.replace(/\r\n|\r|\n/g, "<br/>");
  return `<!doctype html><html><body><p>${bodyHtml}</p></body></html>`;
}

/**
 * Normalizes a recipient address and rejects raw whitespace/control chars
 * (header injection) or malformed values before handing to the provider.
 */
export function normalizeRecipientEmail(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254) return null;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if (isControlCode(code) || /\s/.test(ch)) return null;
  }
  if (
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(
      trimmed,
    )
  ) {
    return null;
  }
  return trimmed;
}

type TemplateSegment =
  { type: "literal"; text: string } | { type: "variable"; key: string };

function parseTemplateSegments(template: string): TemplateSegment[] {
  const segments: TemplateSegment[] = [];
  let cursor = 0;
  while (cursor < template.length) {
    const open = template.indexOf("{{", cursor);
    const strayClose = template.indexOf("}}", cursor);
    if (open === -1) {
      if (strayClose !== -1) {
        throw new Error(
          "Malformed notification template: unexpected closing '}}'",
        );
      }
      segments.push({ type: "literal", text: template.slice(cursor) });
      break;
    }
    if (strayClose !== -1 && strayClose < open) {
      throw new Error(
        "Malformed notification template: unexpected closing '}}'",
      );
    }
    if (open > cursor) {
      segments.push({ type: "literal", text: template.slice(cursor, open) });
    }
    const close = template.indexOf("}}", open + 2);
    if (close === -1) {
      throw new Error("Malformed notification template: unclosed '{{'");
    }
    const rawKey = template.slice(open + 2, close);
    const key = rawKey.trim();
    if (!key || !/^[a-zA-Z0-9_]+$/.test(key)) {
      throw new Error(
        `Malformed notification template placeholder: {{${rawKey}}}`,
      );
    }
    segments.push({ type: "variable", key });
    cursor = close + 2;
  }
  return segments;
}

/** Extracts placeholder keys, throwing on malformed/unclosed placeholders. */
export function extractTemplatePlaceholders(template: string): string[] {
  const keys: string[] = [];
  for (const segment of parseTemplateSegments(template)) {
    if (segment.type === "variable") keys.push(segment.key);
  }
  return keys;
}

function renderTemplateWith(
  template: string,
  vars: Record<string, string | number | boolean>,
  transform: (value: string) => string,
): string {
  let out = "";
  for (const segment of parseTemplateSegments(template)) {
    if (segment.type === "literal") {
      out += segment.text;
      continue;
    }
    const key = segment.key;
    if (!Object.hasOwn(vars, key)) {
      throw new Error(`Missing notification template variable: ${key}`);
    }
    const value: unknown = vars[key];
    if (value === undefined || value === null) {
      throw new Error(`Empty notification template variable: ${key}`);
    }
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      throw new Error(`Invalid notification template variable: ${key}`);
    }
    out += transform(String(value));
  }
  return out;
}

/**
 * Replaces {{key}} placeholders from `vars`. Unknown/empty placeholders and
 * malformed/unclosed placeholders throw rather than silently rendering a
 * partial notification. Rendered values are HTML-escaped.
 */
export function renderTemplate(
  template: string,
  vars: Record<string, string | number | boolean>,
): string {
  return renderTemplateWith(template, vars, escapeHtml);
}

/**
 * Plain-text variant with the same strict placeholder validation, without
 * HTML escaping. Used for email subjects (and sanitized before storage/send).
 */
export function renderTemplateText(
  template: string,
  vars: Record<string, string | number | boolean>,
): string {
  return renderTemplateWith(template, vars, (value) => value);
}

/** Plain-text, single-line email subject safe from CRLF header injection. */
export function renderNotificationSubject(
  template: string,
  vars: Record<string, string | number | boolean>,
): string {
  return sanitizeHeaderText(renderTemplateText(template, vars));
}
