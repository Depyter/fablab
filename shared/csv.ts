// Pure RFC 4180 CSV serialization with spreadsheet formula-injection
// mitigation. Deterministic column order; CRLF record endings.

export type CsvCell = string | number | boolean | null | undefined;

const FORMULA_TRIGGERS = new Set(["=", "+", "-", "@"]);
const WHITESPACE_OR_CONTROL = /^[\s\p{Cc}\p{Cf}]$/u;

/**
 * True when a cell could be interpreted as a formula by spreadsheet apps:
 * either it begins with a control character (tab/CR/LF/etc., legacy
 * mitigation) or its first non-whitespace/control character is = + - @
 * (leading spaces/tabs/CR/LF before a formula trigger are caught too).
 */
function needsFormulaPrefix(text: string): boolean {
  if (text.length === 0) return false;
  // Plain finite decimal or scientific-notation numeric literals (including
  // negatives like -5, -12.34, -1e+21, -1e-7) are safe spreadsheet numbers,
  // not formulas; do not corrupt them into text by prefixing an apostrophe.
  if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return false;
  for (const char of text) {
    if (char === "\t" || char === "\r" || char === "\n") return true;
    if (WHITESPACE_OR_CONTROL.test(char)) continue;
    return FORMULA_TRIGGERS.has(char);
  }
  // Only whitespace/control characters without a formula trigger.
  return false;
}

function assertColumns(columns: string[]): void {
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new Error("columns must be a non-empty array");
  }
  const seen = new Set<string>();
  for (const column of columns) {
    if (typeof column !== "string" || column.length === 0) {
      throw new Error("column names must be non-empty strings");
    }
    if (seen.has(column)) {
      throw new Error(`Duplicate column: ${column}`);
    }
    seen.add(column);
  }
}

/**
 * Formats one CSV cell:
 * - null/undefined -> empty; booleans -> true/false; finite numbers -> decimal.
 * - Any cell text starting with = + - @, a control character, or with leading
 *   whitespace/control characters followed by = + - @ is prefixed with a
 *   single quote (formula-injection mitigation) before quoting, except plain
 *   finite decimal or scientific-notation numeric literals such as -5, -12.34,
 *   or -1e+21.
 * - Fields containing a double quote, comma, CR or LF are wrapped in double
 *   quotes with internal quotes doubled (RFC 4180).
 */
function formatCell(value: CsvCell, column: string, rowIndex: number): string {
  let text: string;
  if (value === null || value === undefined) {
    text = "";
  } else if (typeof value === "string") {
    text = value;
  } else if (typeof value === "boolean") {
    text = value ? "true" : "false";
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(
        `Row ${rowIndex} column ${column}: number must be finite`,
      );
    }
    text = String(value);
  } else {
    throw new Error(`Row ${rowIndex} column ${column}: unsupported value type`);
  }

  if (needsFormulaPrefix(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    text = `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function isCsvRow(value: unknown): value is Record<string, CsvCell> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Serializes rows to CSV using the given columns (in that exact order).
 * Header row is always emitted; every record ends with CRLF.
 */
export function toCsv(
  rows: Array<Record<string, CsvCell>>,
  columns: string[],
): string {
  assertColumns(columns);
  if (!Array.isArray(rows)) {
    throw new Error("rows must be an array");
  }
  const lines: string[] = [];
  lines.push(
    columns.map((column) => formatCell(column, "header", -1)).join(","),
  );
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isCsvRow(row)) {
      throw new Error(`Row ${i} must be an object`);
    }
    lines.push(
      columns
        .map((column) =>
          formatCell(
            Object.hasOwn(row, column) ? row[column] : undefined,
            column,
            i,
          ),
        )
        .join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}
