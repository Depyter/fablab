---

name: triage
description: Triage review finding dumps ("fix all N findings"), multiple failing tests, or "unslop / refactor / clean up" requests before editing code. Classifies every item into Fix, Delete, Simplify, or Reject and splits work into small single-context slices.
---

# Triage Before Patching

Never blindly patch a list of review findings or run a repo-wide "unslop" sweep. Fixing every item locally without triage is how codebases accumulate defensive meta-slop and break neighboring invariants.

## 1. Classify every item before editing any file

Read the affected code for each item and place it into exactly one bucket:

| Bucket       | Criteria                                                                                                | Action                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **Fix**      | Real user-visible bug or security/data-integrity defect with a reachable path.                          | Write a failing repro first, then apply the minimal fix.                                      |
| **Delete**   | Unused export, dead branch, obsolete compat shim, or test pinning accidental internal trivia.           | Delete the code (and its dead tests) instead of patching or preserving it.                    |
| **Simplify** | Bug lives inside an over-engineered custom helper/tool that shouldn't be custom.                        | Replace with a platform primitive or simpler concrete shape rather than adding another guard. |
| **Reject**   | Unreachable hypothetical, imaginary obfuscation in trusted code, or style nitpick that adds complexity. | Do not edit code; explain briefly why it is won't-fix.                                        |

## 2. Check existing implementation & root causes

- Before coding, check whether the behavior already exists elsewhere or if multiple findings share one root cause (fix the root cause once instead of patching 5 symptoms).
- Never accept "preserve 100% parity with yesterday's unshipped commit" as a reason to keep dead code or broken abstractions. Real contracts are **user behavior, live deployments, and security boundaries**.

## 3. Slice into small, independent batches

Group the remaining **Fix / Delete / Simplify** items into slices that each obey `bun run check:scope`:

- ≤1 bounded context (`convex/<ctx>/`) per slice
- ≤15 non-generated files and ≤500 net added LOC (pure deletion slices have no line cap)
- Never mix a refactor/deletion slice with a behavioral fix in the same commit when they can be separated.

## 4. Present the triage table, then execute one slice at a time

Show the user a concise table:

```markdown
| # | Item | Bucket | Slice | Rationale |
```

Wait for confirmation if any item is being **Deleted**, **Rejected**, or represents a deliberate **behavior change**. Then execute **one slice at a time** using the `slice` skill (failing repro -> minimal change -> `bun run check:scope` -> `bun run ci:checks`). Do not run unsupervised multi-round fix loops with cheap models.
