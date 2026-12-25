// Formally verified kernel primitive (LemmaScript -> Dafny).
// The //@ annotations are comments to tsc/bundlers; `bun run verify:lemma`
// translates this file to Dafny and proves the contracts for ALL inputs.
// Trust note: the LemmaScript translator and Dafny/Z3 are trusted; the
// generated .dfy proof additions live beside this file (additions-only).
// See docs/formal-verification.md §8.

//@ verify
export function applyBasisPoints(amountCents: number, bp: number): number {
  //@ requires amountCents >= 0
  //@ requires bp >= 0 && bp <= 10000
  //@ ensures \result >= 0
  //@ ensures \result <= amountCents
  return Math.round((amountCents * bp) / 10000);
}

//@ verify
export function taxExclusiveCents(netCents: number, bp: number): number {
  //@ requires netCents >= 0
  //@ requires bp >= 0 && bp <= 100000
  //@ ensures \result >= 0
  return Math.round((netCents * bp) / 10000);
}
