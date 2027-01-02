## Goal

<!-- 1-2 sentences: what changes for users or which concrete invariant/bug is fixed? -->

## Scope & non-goals

- **Bounded context / area:**
- **Reused or deleted:** <!-- platform primitives / existing helpers reused, or dead code removed -->
- **Explicitly NOT changed:** <!-- abstractions, contexts, or refactors intentionally left out -->

## Verification

- [ ] `bun run check:scope` (or explain why `scope-override` label is required)
- [ ] `bun run ci:checks`
- [ ] `bun run build`
- [ ] Desktop + mobile (~390x844) UI verification (if frontend touched)

## Ownership

- [ ] I read the full diff and can explain every new helper/abstraction introduced.
- [ ] Existing test assertions were not weakened or deleted to make CI pass (or intentional behavior changes are called out above).
