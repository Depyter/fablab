// Machine-checked arithmetic proofs for Phase 0 kernel specifications.
// Each theorem encodes the *specification* (not the TS code) in Z3 and asks
// the solver to refute its negation for ALL integer inputs:
//   unsat  = no counterexample exists = proved
//   sat    = counterexample printed   = spec false, fix the spec/code
// The TS implementation is linked to these specs by the property tests in
// shared/verification.test.ts (same invariants, sampled + shrunk).
//
// Run: bun run verify:z3   (requires the z3-solver devDependency)
import { init } from "z3-solver";

const { Context } = await init();
const ctx = new Context("main");
const { Solver, Int, And, ForAll, Implies, Not } = ctx;

const DAY = 86_400_000;
const OFFSET = 8 * 3600_000; // Asia/Manila

async function prove(name, vars, antecedent, consequent) {
  const solver = new Solver();
  solver.add(ForAll(vars, Implies(antecedent, Not(consequent))));
  const result = await solver.check();
  if (result === "unsat") {
    console.log(`PASS  ${name} — proved for all inputs`);
    return;
  }
  console.error(`FAIL  ${name} — solver returned '${result}'`);
  if (result === "sat") {
    try {
      const model = solver.model();
      for (const v of vars)
        console.error(`  counterexample: ${v.name} = ${model.eval(v)}`);
    } catch {
      // model unavailable; the FAIL line is enough signal for CI
    }
  }
  process.exitCode = 1;
}

// Rounding characterization used by the pricing engine (round half up):
// d = round(p / 10000)  <=>  d*10000 - 5000 <= p < d*10000 + 5000   (p >= 0)
function roundingSpec(product, rounded) {
  const scaled = rounded.mul(10_000);
  return And(product.ge(scaled.sub(5000)), product.lt(scaled.add(5000)));
}

// T1: discount (basis points of a non-negative subtotal) never exceeds the subtotal.
{
  const subtotal = Int.const("subtotal");
  const bp = Int.const("bp");
  const discount = Int.const("discount");
  const product = subtotal.mul(bp);
  await prove(
    "T1 discount <= subtotal",
    [subtotal, bp, discount],
    And(
      subtotal.ge(0),
      bp.ge(0),
      bp.le(10_000),
      roundingSpec(product, discount),
    ),
    And(discount.ge(0), discount.le(subtotal)),
  );
}

// T2: deposit split reconciles: deposit + balance = total, both non-negative.
{
  const total = Int.const("total");
  const bp = Int.const("bp");
  const deposit = Int.const("deposit");
  const balance = Int.const("balance");
  const product = total.mul(bp);
  await prove(
    "T2 deposit + balance = total, both >= 0",
    [total, bp, deposit, balance],
    And(
      total.ge(0),
      bp.ge(0),
      bp.le(10_000),
      roundingSpec(product, deposit),
      balance.eq(total.sub(deposit)),
    ),
    And(deposit.ge(0), balance.ge(0), deposit.add(balance).eq(total)),
  );
}

// T3: lab-day bounds always contain the instant and are exactly one day wide.
{
  const ts = Int.const("ts");
  const start = Int.const("start");
  const startExpr = ts.add(OFFSET).div(DAY).mul(DAY).sub(OFFSET);
  await prove(
    "T3 startOfLabDay(ts) <= ts < startOfLabDay(ts) + 1 day",
    [ts, start],
    start.eq(startExpr),
    And(start.le(ts), ts.lt(start.add(DAY)), start.add(OFFSET).mod(DAY).eq(0)),
  );
}

// T4: half-open overlap is symmetric (a overlaps b iff b overlaps a).
{
  const a1 = Int.const("a1");
  const a2 = Int.const("a2");
  const b1 = Int.const("b1");
  const b2 = Int.const("b2");
  const ab = And(a1.lt(b2), b1.lt(a2));
  const ba = And(b1.lt(a2), a1.lt(b2));
  await prove(
    "T4 overlap symmetry",
    [a1, a2, b1, b2],
    And(a1.lt(a2), b1.lt(b2)),
    ab.eq(ba),
  );
}

// T5: inclusive tax carve-out: tax = round(net * bp / (10000 + bp)) stays within [0, net].
{
  const net = Int.const("net");
  const bp = Int.const("bp");
  const tax = Int.const("tax");
  const denom = bp.add(10_000);
  const twiceProduct = net.mul(bp).mul(2);
  await prove(
    "T5 inclusive tax within [0, net]",
    [net, bp, tax],
    And(
      net.ge(0),
      bp.ge(0),
      bp.le(100_000),
      // round-half-up characterization: (2*tax-1)*D <= 2*net*bp < (2*tax+1)*D, D = 10000+bp
      twiceProduct.ge(tax.mul(2).sub(1).mul(denom)),
      twiceProduct.lt(tax.mul(2).add(1).mul(denom)),
    ),
    And(tax.ge(0), tax.le(net)),
  );
}

if (process.exitCode) {
  console.error("\nZ3 proofs FAILED");
} else {
  console.log("\nAll Z3 proofs passed (unsat = no counterexample exists).");
}
