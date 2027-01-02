// Pure RFC 4180 CSV serialization with spreadsheet formula-injection
// mitigation. Deterministic column order; CRLF record endings.
export type CsvCell = string | number | boolean | null | undefined;
const FORMULA_TRIGGERS = new Set(["=", "+", "-", "@"]);
const WHITESPACE_OR_CONTROL = /^[\s\p{Cc}\p{Cf}]$/u;
const NUMERIC_RE = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
/**
 * Formula triggers at the first non-whitespace/control character, plus a
 * leading tab/CR/LF. Plain finite numeric literals (e.g. -5) are preserved.
 */
function needsFormulaPrefix(text: string): boolean {
  if (text.length === 0 || NUMERIC_RE.test(text)) return false;
  for (const char of text) {
    if (char === "\t" || char === "\r" || char === "\n") return true;
    if (WHITESPACE_OR_CONTROL.test(char)) continue;
    return FORMULA_TRIGGERS.has(char);
  }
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
    if (seen.has(column)) throw new Error(`Duplicate column: ${column}`);
    seen.add(column);
  }
}
function formatCell(value: CsvCell, column: string, rowIndex: number): string {
  let text: string;
  if (value === null || value === undefined) text = "";
  else if (typeof value === "string") text = value;
  else if (typeof value === "boolean") text = value ? "true" : "false";
  else if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(
        `Row ${rowIndex} column ${column}: number must be finite`,
      );
    }
    text = String(value);
  } else {
    throw new Error(`Row ${rowIndex} column ${column}: unsupported value type`);
  }
  if (needsFormulaPrefix(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function isCsvRow(value: unknown): value is Record<string, CsvCell> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function toCsv(
  rows: Array<Record<string, CsvCell>>,
  columns: string[],
): string {
  assertColumns(columns);
  if (!Array.isArray(rows)) {
    throw new Error("rows must be an array");
  }
  const lines = [columns.map((c) => formatCell(c, "header", -1)).join(",")];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isCsvRow(row)) throw new Error(`Row ${i} must be an object`);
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
