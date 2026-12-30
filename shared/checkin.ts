// Pure check-in code derivation for registrations. Codes are deterministic
// 16-hex (64-bit) non-cryptographic digests of (registrationId, participant
// profile id), so transferring a registration to a new participant rotates
// the code while keeping the value stable for the same pair.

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
 * Deterministic 16-hex check-in code derived from the registration id and the
 * current participant profile id. Uses two seeded FNV-style 32-bit hashes over
 * UTF-16 code units with length-prefixed parts (so pairs cannot collide across
 * the boundary, even when inputs contain separator characters).
 * Non-cryptographic — for short-lived staff check-in lookups.
 */
export function checkInCodeFor(
  registrationId: string,
  participantProfileId: string,
): string {
  const registration = requireNonEmptyString(registrationId, "registrationId");
  const participant = requireNonEmptyString(
    participantProfileId,
    "participantProfileId",
  );
  let out = "";
  for (const [seed, multiplier] of HASH_PARAMS) {
    let hash = seed;
    const mix = (n: number) => {
      hash = mixFnv1a32(hash, multiplier, n);
    };
    for (const part of [registration, participant]) {
      mix(part.length & 0xffff);
      mix((part.length >>> 16) & 0xffff);
      for (let i = 0; i < part.length; i++) mix(part.charCodeAt(i));
      mix(0x1f);
    }
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}
