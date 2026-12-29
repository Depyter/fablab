// Pure RFC 5545 iCalendar feed builder: UTC timestamp formatting, TEXT
// escaping, CRLF line endings, 75-octet line folding (UTF-8 boundary safe),
// and deterministic event ordering. No clocks: the caller passes dtstamp.

export interface IcalEvent {
  uid: string;
  startTime: number;
  endTime: number;
  summary: string;
  description?: string;
  location?: string;
}

export interface IcalFeedInput {
  calendarName: string;
  dtstamp: number;
  events: IcalEvent[];
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/** Formats an epoch-ms timestamp as RFC 5545 UTC DATE-TIME (YYYYMMDDTHHMMSSZ). */
export function formatIcalUtc(epochMs: number, field = "timestamp"): string {
  if (!Number.isSafeInteger(epochMs)) {
    throw new Error(`${field} must be a safe integer epoch-ms timestamp`);
  }
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${field} is not a valid date`);
  }
  const year = date.getUTCFullYear();
  if (year < 0 || year > 9999) {
    throw new Error(`${field} year must be in [0, 9999]`);
  }
  return `${pad(year, 4)}${pad(date.getUTCMonth() + 1, 2)}${pad(
    date.getUTCDate(),
    2,
  )}T${pad(date.getUTCHours(), 2)}${pad(date.getUTCMinutes(), 2)}${pad(
    date.getUTCSeconds(),
    2,
  )}Z`;
}

/**
 * Strip forbidden raw controls from iCalendar TEXT: C0 controls other than
 * tab/LF/CR, plus DEL. These are removed (never emitted raw) so VT/FF/NUL
 * and friends in user-supplied names/descriptions cannot corrupt the feed.
 * Tab is preserved; LF/CR are escaped to the `\\n` literal by the caller.
 */
function stripForbiddenIcalControls(value: string): string {
  let stripped = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const forbidden =
      (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f;
    if (!forbidden) stripped += char;
  }
  return stripped;
}

/** Escapes RFC 5545 TEXT: backslash, semicolon, comma, and newlines. */
export function escapeIcalText(value: string, field = "text"): string {
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string`);
  }
  return stripForbiddenIcalControls(value)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

const encoder = new TextEncoder();

function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Folds a logical content line so no physical line exceeds 75 UTF-8 octets
 * (excluding CRLF). Continuation lines begin with a single space, which counts
 * toward the 75-octet limit. Never splits a Unicode code point.
 */
export function foldIcalLine(line: string, maxOctets = 75): string {
  if (!Number.isSafeInteger(maxOctets) || maxOctets < 5) {
    throw new Error("maxOctets must be an integer >= 5");
  }
  if (utf8Length(line) <= maxOctets) return line;
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const char of line) {
    const charBytes = utf8Length(char);
    if (currentBytes + charBytes > maxOctets && current.length > 0) {
      parts.push(current);
      current = " ";
      currentBytes = 1;
    }
    current += char;
    currentBytes += charBytes;
  }
  parts.push(current);
  return parts.join("\r\n");
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function validateEvent(event: IcalEvent, index: number): IcalEvent {
  const rawEvent: unknown = event;
  if (typeof rawEvent !== "object" || rawEvent === null) {
    throw new Error(`events[${index}] must be an object`);
  }
  if (
    typeof event.uid !== "string" ||
    stripForbiddenIcalControls(event.uid).trim() === ""
  ) {
    throw new Error(`events[${index}].uid must be a non-empty string`);
  }
  if (
    typeof event.summary !== "string" ||
    stripForbiddenIcalControls(event.summary).trim() === ""
  ) {
    throw new Error(`events[${index}].summary must be a non-empty string`);
  }
  if (
    event.description !== undefined &&
    typeof event.description !== "string"
  ) {
    throw new Error(`events[${index}].description must be a string`);
  }
  if (event.location !== undefined && typeof event.location !== "string") {
    throw new Error(`events[${index}].location must be a string`);
  }
  if (!Number.isSafeInteger(event.startTime)) {
    throw new Error(
      `events[${index}].startTime must be a safe integer epoch-ms timestamp`,
    );
  }
  if (!Number.isSafeInteger(event.endTime)) {
    throw new Error(
      `events[${index}].endTime must be a safe integer epoch-ms timestamp`,
    );
  }
  if (event.endTime <= event.startTime) {
    throw new Error(`events[${index}].endTime must be after startTime`);
  }
  formatIcalUtc(event.startTime, `events[${index}].startTime`);
  formatIcalUtc(event.endTime, `events[${index}].endTime`);
  return event;
}

export function buildIcalFeed(input: IcalFeedInput): string {
  const rawInput: unknown = input;
  if (typeof rawInput !== "object" || rawInput === null) {
    throw new Error("ical feed input must be an object");
  }
  if (
    typeof input.calendarName !== "string" ||
    stripForbiddenIcalControls(input.calendarName).trim() === ""
  ) {
    throw new Error("calendarName must be a non-empty string");
  }
  if (!Array.isArray(input.events)) {
    throw new Error("events must be an array");
  }
  if (!Number.isSafeInteger(input.dtstamp)) {
    throw new Error("dtstamp must be a safe integer epoch-ms timestamp");
  }
  const dtstampText = formatIcalUtc(input.dtstamp, "dtstamp");

  const seenUids = new Set<string>();
  const events = input.events.map((event, index) => {
    const validated = validateEvent(event, index);
    // Compare the canonical emitted UID (after control stripping and TEXT
    // escaping), so variants differing only by forbidden controls or CR/LF/CRLF
    // cannot produce duplicate UID lines.
    const uidKey = escapeIcalText(validated.uid, "uid");
    if (seenUids.has(uidKey)) {
      throw new Error(`Duplicate event uid: ${uidKey}`);
    }
    seenUids.add(uidKey);
    return validated;
  });
  events.sort(
    (a, b) =>
      a.startTime - b.startTime ||
      compareStrings(a.uid, b.uid) ||
      a.endTime - b.endTime ||
      compareStrings(a.summary, b.summary) ||
      compareStrings(a.description ?? "", b.description ?? "") ||
      compareStrings(a.location ?? "", b.location ?? ""),
  );

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Generic Events//EN",
    "CALSCALE:GREGORIAN",
    `X-WR-CALNAME:${escapeIcalText(input.calendarName, "calendarName")}`,
  ];
  for (const event of events) {
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${escapeIcalText(event.uid, "uid")}`);
    lines.push(`DTSTAMP:${dtstampText}`);
    lines.push(`DTSTART:${formatIcalUtc(event.startTime, "startTime")}`);
    lines.push(`DTEND:${formatIcalUtc(event.endTime, "endTime")}`);
    lines.push(`SUMMARY:${escapeIcalText(event.summary, "summary")}`);
    if (event.description !== undefined) {
      lines.push(
        `DESCRIPTION:${escapeIcalText(event.description, "description")}`,
      );
    }
    if (event.location !== undefined) {
      lines.push(`LOCATION:${escapeIcalText(event.location, "location")}`);
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map((line) => foldIcalLine(line)).join("\r\n")}\r\n`;
}
