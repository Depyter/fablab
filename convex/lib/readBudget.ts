// Shared conservative byte-estimation helpers for transaction read budgets
// (reconciliation and bounded booking pagination telemetry).

export const DOCUMENT_READ_OVERHEAD_BYTES = 1024;

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function estimateConvexValueBytes(value: unknown): number {
  if (value === undefined) return 0;
  if (value === null) return 1;
  if (typeof value === "boolean") return 1;
  if (typeof value === "number" || typeof value === "bigint") return 9;
  if (typeof value === "string") return 2 + utf8ByteLength(value);
  if (Array.isArray(value)) {
    let size = 2;
    for (const item of value) size += estimateConvexValueBytes(item);
    return size;
  }
  if (typeof value === "object") {
    let size = 2;
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        size += utf8ByteLength(key) + 1 + estimateConvexValueBytes(entry);
      }
    }
    return size;
  }
  return 9;
}

export function estimateDocumentReadBytes(value: unknown): number {
  return estimateConvexValueBytes(value) + DOCUMENT_READ_OVERHEAD_BYTES;
}

export function estimateRowsReadBytes(rows: ReadonlyArray<unknown>): number {
  let total = 0;
  for (const row of rows) total += estimateDocumentReadBytes(row);
  return total;
}
