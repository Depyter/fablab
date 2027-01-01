---

name: slice
description: Scope, pre-flight, implement, and verify a single bounded vertical slice (feature, endpoint, UI view, or targeted bugfix). Use before writing code for any non-trivial implementation task to prevent over-scoping, speculative abstractions, and drive-by rewrites.
---

# Slice (Plan -> Implement -> Verify)

Keep every change small enough for one human to read end-to-end and verify against a real user or security behavior.

## 1. Check before inventing

Before proposing or writing code:

1. Search for existing code that already does the job (`convex/<ctx>/service.ts`, `shared/`, `src/components/ui/`).
2. Check whether a platform primitive solves it directly (Convex `.paginate()`, indexes, validators, Web Crypto `crypto.subtle`, stock `shadcn/ui`, `Map`).
3. If using a Convex API not already used here, read `node_modules/convex/docs/what-to-use-when.md` first.

## 2. Emit the 4-line Pre-Flight

For any non-trivial edit, write this before editing files:

```text
Goal:        <1 sentence — user-visible or invariant outcome>
Scope:       <single context/route + exact files to touch>
Reuse / Do NOT: <primitive/helper reused> | Do NOT <abstractions/files avoided>
Verify:      <1-3 concrete user or API checks>
```

**Stop and ask before editing** if any of these hold:

- The request spans >1 bounded context (`convex/<ctx>/`), >15 non-generated files, or >500 net added LOC.
- The prompt is too vague to fill in `Goal` or `Verify` without guessing product behavior.
- You want to introduce a new file in `shared/` or `convex/lib/`, or extract a new helper with <3 real call sites.

## 3. Implement the smallest concrete version

- Write direct, boring code for the concrete case. Apply the **Rule of Three**: do not invent generic engines, custom codecs, or config frameworks for 1–2 call sites.
- Do not bundle unrelated refactors, renames, or formatting sweeps into a feature or bugfix slice.
- For bug fixes: write or run a failing reproducer **first**, confirm it fails for the right reason, then fix the root cause without weakening unrelated assertions.
- Never preserve dead internal exports or incidental internal error wording as "parity" unless a real caller, live deployment, or security invariant needs them.
- Keep `convex/` handlers thin (`authz*` wrapper -> validate -> owning service -> allowlisted DTO) and update `test/authMatrixContract.ts` for any new client-callable endpoint.

## 4. Test at the boundary

- Prefer behavioral tests against the public Convex endpoint, service barrel, or rendered React component over tests tightly coupled to private helpers.
- Add pure unit tests for genuinely subtle math (money, availability, schedule/DST, authz rules).
- Never edit or delete existing test assertions unless the user explicitly requested that behavior change.

## 5. Verify before handoff

Run in order:

```sh
bun run check:scope
bun run ci:checks
bun run build
```

If `bun run check:scope` flags exceeded budgets, existing-test edits, or new `shared/`/`convex/lib/` files, call them out explicitly in your handoff instead of hiding them.
