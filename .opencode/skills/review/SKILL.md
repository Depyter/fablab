---

name: review
description: Run a split-posture code review on a diff, PR, commit, or branch. Adversarial and pessimistic on security/authz/tenancy/money/data-integrity; deletion- and simplicity-seeking everywhere else. Use whenever asked to review changes or audit code.
---

# Split-Posture Review

Reviews exist to catch **real defects** and **remove unnecessary complexity** — never to manufacture defensive meta-slop or pad code with speculative branches.

## 1. Measure the diff first

Run `bun run check:scope` (or `bun run check:scope -- --base <ref>`) and inspect `git diff --stat`.

- If the diff is a giant multi-context sweep (>15 files / >500 net LOC) without justification, lead with that defect — huge unreviewed diffs are the primary source of regressions.
- Check whether existing test assertions were edited or deleted alongside production code. Treat modified existing tests as suspect until verified against the real requirement.

## 2. Apply two distinct lenses

### Lens A — Security & Data Integrity (Pessimistic / Adversarial)

Assume flawed until proven safe. Check:

- **Authz & tenancy:** every public endpoint uses `convex/lib/authz.ts` + `test/authMatrixContract.ts`; no client-trusted user/org IDs; resource ownership and org membership verified in the owning service.
- **DTO & storage privacy:** no raw docs, secret fields, internal moderation state, or unguarded storage URLs leaked to non-staff/other orgs; `ctx.storage` stays inside `convex/filesGateway/service/**`.
- **Transactional & domain integrity:** money uses integer minor units; stock/seat/ledger checks and writes run in the same transaction; OCC races, SSRF (`validateWebhookUrl`), and bounded indexed queries hold.
- **Requirement:** every Lens A finding MUST include a **concrete exploit, failing input, or interleaving** — not vague speculation.

### Lens B — Simplicity & Slop Detection (Deletion-Seeking)

Actively look for code that **should not exist**:

- Hand-rolled replacements for platform primitives (Convex `.paginate()`, Web Crypto, stock `shadcn/ui`, `Map`).
- Premature abstractions, generic engines, or shared helpers with <3 real call sites.
- Dead exports, obsolete compatibility shims, or unshipped "legacy" formats kept only for synthetic parity.
- Self-justifying comments rationalizing weird edge behavior ("caller may observe one trailing empty page").
- Defensive clutter added to silence hypothetical nitpicks.

## 3. Hard anti-slop rules for the reviewer

- **Do NOT invent red-team obfuscation inside trusted repo code** (e.g., assuming a teammate writes `const id = x => x; id(query)` to sneak past an internal lint script).
- **Do NOT file unreachable theoretical edge cases** that do not cross a trust or persistence boundary.
- **Prefer deletion over accretion:** whenever a bug lives inside an over-engineered custom helper, recommend simplifying or replacing the helper rather than adding another guard.
- **UI changes:** verify rendered desktop + mobile (~390x844) states (empty, loaded, error, overflow) when browser tools are available, or explicitly state that a static responsive audit was performed.

## 4. Output format

Keep reviews tight and evidence-first:

1. **Verdict:** Pass / Needs fixes / Split & simplify (with scope metrics from `check:scope`).
2. **Real defects (P0 / P1 / P2):** file:line, concrete repro or failure scenario, and minimal fix.
3. **Delete / simplify:** specific abstractions, dead code, or over-defensive blocks to remove.
4. **What held:** brief list of security/invariant paths you tried to break and why they held.
