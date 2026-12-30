// Pure check-in code derivation for registrations. Deterministic 16-hex
// non-cryptographic digests of (registrationId, participantProfileId).
import { mixFnv1a32 } from "./primitives";

const HASH_PARAMS: ReadonlyArray<readonly [number, number]> = [
  [0x811c9dc5, 0x01000193],
  [0xdeadbeef, 0x85ebca6b],
];
function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}
/**
 * Two seeded FNV-style 32-bit hashes over length-prefixed UTF-16 code units.
 * Non-cryptographic — for short-lived staff check-in lookups.
 */
export function checkInCodeFor(
  registrationId: string,
  participantProfileId: string,
): string {
  const parts = [
    requireNonEmptyString(registrationId, "registrationId"),
    requireNonEmptyString(participantProfileId, "participantProfileId"),
  ];
  let out = "";
  for (const [seed, multiplier] of HASH_PARAMS) {
    let hash = seed;
    const mix = (n: number) => {
      hash = mixFnv1a32(hash, multiplier, n);
    };
    for (const part of parts) {
      mix(part.length & 0xffff);
      mix((part.length >>> 16) & 0xffff);
      for (let i = 0; i < part.length; i++) mix(part.charCodeAt(i));
      mix(0x1f);
    }
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}
