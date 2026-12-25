# Independent DST review — 2026-12-25

Scope: daylight-saving-time handling end to end — kernel math
(`shared/zonedTime.ts`), production callers (`convex/events`, `convex/notify`,
`convex/calendar`, `convex/bookings`, frontend calendar), tests, formal-
verification claims, and Convex-runtime claims.

Method: three parallel sub-agent audits (1: kernel math, 2: caller flows,
3: tests/proofs/runtime) plus independent executed probes by the lead reviewer
(`/tmp/opencode/dst-probe{1,2,3,4}.ts`, ephemeral; key outputs quoted below).
Existing suite at review time: `verify:kernel` 13 files / 113 tests green;
`shared/zonedTime.test.ts` + `shared/eventKernel.test.ts` 34/34 green — i.e.
every High finding below passes the current suite.

Impact framing: the shipped preset is Asia/Manila (fixed +08:00, no DST), so
all findings are **latent for the FabLab preset** and live for any generic
deployment using a DST zone in `organizations.timeZone` /
`eventTypes.timeZone` — which the generic-first architecture explicitly
supports (`docs/rules.md` §1.1, §10 "pick one per entity").

## High

### H1. `wallTimeToEpoch` offset sampling misses the pre-transition offset for east zones (offset ≥ +12h)

`shared/zonedTime.ts:112-123` samples offsets at `base + [-12,-3,0,3,12]h`
where `base` is wall-as-UTC. For offset +13 the true candidate is
`base-13h`; the earliest sample is `base-12h`, after the candidate. If a
transition falls between, the old offset is never sampled. Reproduced:

- `Pacific/Chatham` wall 2026-09-27 02:30 (valid; gap is 02:45–03:45):
  throws `Nonexistent … (DST gap)` by default and `Cannot resolve …` under
  `shift-forward`. 15-minute sweep of 2026: exactly 6 valid-wall failures
  (3 per transition), 0 in Auckland/Lord Howe/Santiago/Havana/Beirut at
  15-min resolution, 0 failures in a 140,160-sample hourly sweep of 16 zones
  (hourly steps miss the 45-minute window — directed probes required).
- `Pacific/Auckland` gap walls 2026-09-27 02:00/02:30/02:59 with
  `onGap:"shift-forward"`: all throw `Cannot resolve local time`.
- `Pacific/Auckland` fall-back wall 2026-04-05 02:30 (ambiguous): returns the
  **later** fold labelled `"exact"` under every policy — default, `earlier`,
  `later`, and even `reject` (which must throw). Ground truth: first fold
  `2026-04-04T13:30Z`, second `14:30Z`; code returns `14:30Z` as `exact`.
  Same for `Pacific/Chatham` 2026-04-05 03:15.

Downstream:

- `expandRecurrenceZoned` (no try/catch at `:432-444`): daily 02:30 Auckland
  and daily 03:00 Chatham series throw `Cannot resolve` on spring-forward
  week, killing the whole expansion — contradicting the doc promise
  "Occurrences in a DST gap shift forward" (`:261-266`). Production caller:
  `convex/events/occurrences.ts:261` (`expandAndInsert`) and `:671` (probe).
- `applyQuietHoursZoned` catches the throw (`:244-252`) and advances a day:
  Auckland quiet 22:00–02:30, ts wall 01:00 on spring day → returns next-day
  02:30, **+24.5h** (expected ≈+1.5h). Chatham equivalent: **+25h**.
  Production: `convex/notify/queue.ts:80`, `convex/notify/reminders.ts:97,294`.

Fix direction: collect offsets by iterating candidates (guess → resample at
candidate ±1h → fixed point) or widen sampling to cover `base-14h…base+12h`
plus margin. Regression tests for Chatham/Auckland/Apia/Fiji.

### H2. Frontend calendar groups by browser-local fixed-24h days

`src/components/admin/calendar/calendar-utils.ts:32,50,61-64`:
`dayBounds` end = start + 86_400_000; `weekRange` end = start + 7·DAY_MS; all
`new Date(y,m,d)` browser-local. The backend frame returns no timezone
(`convex/calendar/booking.ts:123ff`; `grep timeZone` → no matches).

Executed with `TZ=America/New_York` (browser zone == org zone, best case):

- Spring Sun 2026-03-08 bounds end Mon 01:00 EDT → Mon 00:30 item appears on
  **both** Sunday and Monday (`itemsForDay` returned 1 for each).
- Fall Sun 2026-11-01 bounds end Sun 23:00 EST → Sun 23:30–23:45 item
  appears on **neither** day.
- `weekRange` containing Mar 8 ends Mon 01:00 EDT.

Fix: return org/event `timeZone` from `getCalendarFrame`; compute bounds with
`zonedDayBounds` (already used in `occurrences-section.tsx`).

## Medium

### M1. Recurrence across a skipped day emits duplicate occurrences

Daily 09:00 `Pacific/Apia` from 2011-12-28, count 5 → Dec 31 09:00 appears
**twice** (`2011-12-30T19:00Z` ×2): the skipped Dec 30 wall shifts to Dec 31
and collides with the real Dec 31 occurrence. `expandRecurrenceZoned`
(`:432-460`) never dedups nor checks the produced wall date. Invariant
violated: strictly increasing unique starts; `count` counts duplicates.
Production mitigation is partial: `expandAndInsert` dedups against existing
rows (`occurrences.ts:297-311`) but not within the new window.

### M2. Second-fold anchors silently dropped (kernel) / wrongly rejected (caller)

- Kernel: NY daily from 2026-11-01 01:30 **later** fold (`06:30Z`), count 3 →
  returns Nov 2, 3, 4. The anchor occurrence vanishes silently (wall-anchor
  reduction `:342-351` + `epoch < firstStartTime` skip `:445`).
- Caller: `createEventSeries` probes with `count:1` and requires
  `probe[0].startTime === firstStartTime` (`occurrences.ts:671-682`); the
  probe returns Nov 8 for a weekly Sun 01:30 second-fold anchor, so creation
  throws "First start does not match the recurrence rule" for a valid epoch.

### M3. Two zone sources per occurrence; UI manufactures divergence

`organizations.timeZone` (`schema.ts:11`) vs `eventTypes.timeZone` (`:73`),
both stored independently, validated for format only. Consumers split:
recurrence/availability/weekday use eventType zone (`occurrences.ts:265`,
`availability.ts:66`, `bookings.ts:958`); today-classification, `date`, and
quiet hours use org zone (`workshopEvents.ts:67,284`, `inbox.ts:183`,
`queue.ts:83`, `reminders.ts:100,297`). This is the rule-10 ("pick one per
entity, never mix") violation — by source, not by math. The service UI
defaults `timeZone` to `"Asia/Manila"` (`service-side-page.tsx:213-214,314`)
with no org prop, silently creating org=NY/eventType=Manila divergence.
Org tz is mutable anytime (`organizations.ts:183-196`) while eventType tz is
immutable once series exist (`eventTypes.ts:627-636`): changing org tz
instantly reinterprets `date`/quiet-hours but not recurrence.

### M4. Reschedule + rematerialize duplicates the occurrence (by inspection)

Reschedule patches only `startsAt/endsAt` (`occurrences.ts:601-606`); no
`originalStartTime`/exdates stored (`schema.ts:144-177`);
`materializeOccurrences` re-expands from `series.firstStartTime` (`:737`) and
dedups solely by current `startsAt` (`:297-311`). Reschedule Mon 09:00 → Tue
09:00, then rematerialize covering Monday → a second, duplicate Mon 09:00
occurrence is inserted. (Cancelled/completed rows do not resurrect.)

### M5. Invalid wall fields silently normalised, or mislabelled "DST gap"

`wallTimeToEpoch` (`:70-72,110`, gap path `:141-158`) never validates
`WallTimeParts` ranges despite the documented contract (`:9-16`). Executed:

- With `shift-forward`: Feb 30 2026 → Mar 2; Apr 31 → May 1; hour 24 → next
  day 00:00; minute 60 → 13:00; month 13 → Jan 2027; day 0 → previous month.
  Silent wrong-date answers, violating `docs/rules.md:51-54`.
- With default `reject`: same inputs throw `Nonexistent … (DST gap)` —
  wrong diagnosis (invalid input ≠ DST gap).

`applyQuietHoursZoned` likewise validates nothing: `s == e` means "always
quiet" yet returns the `s` wall instant (still quiet by its own predicate);
`e = -60/1440/1500/450.5/NaN` produce still-quiet or `ts+1ms` fallback
results (`:209-258`). Production settings guard rejects `s == e` and
out-of-range minutes (`convex/notify/settings.ts:84-93`), so this is
kernel-boundary exposure, not currently reachable via settings UI.

### M6. "Shift-forward" semantics ≠ documented "first valid instant"

Doc (`:93-96`): gap → "the first valid instant after the gap". Implementation
(`:147-158`): shifts by the gap duration, preserving minutes past gap start.
NY 2026-03-08 02:30 → 03:30 EDT (`07:30Z`), not 03:00 (`07:00Z`). The
shift-by-gap behaviour matches Java/Temporal convention and may be intended —
but then the docstring (and recurrence/quiet-hours docs `:204-208,261-266`)
are wrong, and the test pins only `hour === 3` (`eventKernel.test.ts:77`), so
either convention passes. Decide, document, pin exact epochs.

### M7. Inconsistent gap/overlap policy across creation paths

Materialization silently shifts gap occurrences and picks earlier overlap
(`occurrences.ts:246-284` inserts whatever expansion returns; caller surfaces
counts only). Single-create/reschedule accept raw epoch-ms with no wall
validation (`:400-640`). The create/edit UI calls `wallTimeToEpoch` with
defaults: gap → reject + generic toast; ambiguous → earlier, silently
(`occurrences-section.tsx:121-137`); and an unchanged second-fold occurrence
edited for another field silently moves 1h earlier on save (`:437-478` +
`:133`). Three paths, three policies, none surfaced.

### M8. Tests/proofs overclaim and under-cover

- No DST behaviour is Z3/LemmaScript/Quint-proved (Z3 T3 is fixed-offset
  Manila; LemmaScript is money-only; `grep DST|timeZone|zoned spec/*.qnt` →
  zero). Yet `docs/formal-verification.md:91` lists "zoned recurrence
  spacing, DST gap/overlap policies" under the "✅ Proof for all inputs"
  table, and `:199` attributes DST to fast-check properties that don't exist.
  Violates the labelling rule (`docs/rules.md:129-131`).
- `:31` cites DST coverage in `schedule.test.ts`/`zonedTime.test.ts`;
  `schedule.test.ts` has zero DST content; gap/overlap tests live in
  `eventKernel.test.ts:61-98`, never cited.
- All DST tests: one zone (America/New_York), one year (2026), one transition
  shape (02:00, 1h, northern). Untested: southern hemisphere, 30-min DST,
  midnight transitions, skipped day, quiet-end-in-gap, fall-back recurrence
  spacing, zoned `until`/`exdates` across transitions, weekly/monthly zoned.
- Weak assertions that pass mutants: gap shift `hour === 3` only
  (`eventKernel.test.ts:77`); overlap only `later-earlier === 1h` (`:94`);
  quiet sweep only `out > ts` (`:202` — the `ts+1` fallback `:258` passes);
  `zonedDayKey` LA case shares the UTC date (`:115-117`).
- Convex-isolate probe (2026-12-20) claims in `zonedTime.ts:3-4`,
  `formal-verification.md:208`, `rebuild-progress.md:45` have no recorded
  output/zone list/tzdata version; probe deleted. CI (`verify.yml`) does not
  run `test:once`, so handler-level quiet-hours wiring is not CI-gated, and
  floating `ubuntu-latest`/`bun latest` leaves tzdata unpinned.

## Low / Questions

- **L1. Years 0–99 / BC era:** `Date.UTC` maps years 0–99 to 1900s; era part
  ignored (`:38-51,59-66,70-72`). `zonedDayBounds` for year 26 returns 1926
  bounds that don't contain the input. No documented supported range.
- **L2. Sub-minute historical offsets:** `getTimezoneOffsetMinutes` rounds to
  minutes (`:67`); London 1840 (−00:01:15) and Monrovia 1970 (−00:44:30)
  walls throw `Nonexistent`; Paris 1900 `shift-forward` returns wall seconds
  `:21` labelled `gap-shifted`. Modern dates unaffected.
- **L3. Recurrence validation weaker than `schedule.ts`:** duplicate
  `byMonthDay`/`byMonth` accepted; yearly `byMonth: []` + range silently
  returns `[]`; `maxOccurrences: NaN` disables the cap; `until: NaN` surfaces
  as a misleading maxOccurrences error (`:284-339` vs `schedule.ts:113-169`).
- **L4. Duration anchoring unstated:** recurrence preserves elapsed duration
  (`:340,452`), so a daily 01:00–03:00 NY event ends wall 04:00 on
  spring-forward day. Doc promises only start anchoring. Decide/document.
- **L5. Millisecond exdate trap (verified):** occurrences preserve
  `msRemainder` (`:343,444`) but `wallTimeToEpoch` is second-precision; an
  exdate built from `wallTimeToEpoch` (`.000`) silently fails to exclude a
  `.500` occurrence.
- **L6. Reminder offsets are absolute-elapsed** (`notifications.ts:27`):
  "24h before" a post-transition 09:00 fires at 08:00/10:00 wall on the
  other side. 60m default bites only within 1h of a transition. Undocumented.
- **L7. Quiet-hours retroactivity:** settings changes don't pull deferred
  notifications earlier (delivery selects `nextAttemptAt <= now`,
  `queue.ts:237-243`); non-reminder notifications have no deliver-by guard —
  a "rescheduled" notice can defer past the event itself.
- **L8. "Today" lists ignore span-over-midnight rows:** `inbox.ts:201-221`,
  `workshopEvents.ts:74-90` filter on `startsAt` within today; availability
  and calendar correctly look back + overlap-filter.
- **L9. Unbounded formatter cache** keyed by raw zone string (`:18-21`);
  invalid zones re-throw every call (never cached). `undefined` zone silently
  uses host zone via Intl (untyped boundary only).
- **L10. `zonedDayStart` on midnight-transition zones returns 01:00** (e.g.
  Santiago/Havana spring days are 23h starting 01:00) — containment holds,
  but "day start" ≠ midnight; consumers assuming `hour === 0` will misread.
- **L11. Hard-coded 2026 fixtures** vs the no-time-bomb rule (`rules.md:107`);
  stable US rules since 2007, but floating tzdata (unpinned CI ICU).

## Verified sound (attempted to break, held)

- `zonedDayBounds` containment/length/chaining: 0 failures — lead sweep
  17 zones × full 2026 (7h steps, 20,032 samples, corrected adjacency check),
  sub-agent 6-hourly sweeps incl. Apia Dec 2011. NY 23h/25h, Lord Howe
  23.5h/24.5h, Chatham 23h/25h exact.
- Round-trips in central/west zones and non-DST east zones (+14 Kiritimati,
  +13 Tongatapu, +5:45 Kathmandu): exact, no throws; fold changes correctly
  labelled outside the H1 window.
- Quiet hours with valid inputs in NY: fall-back second-occurrence end
  correct (`eventKernel.test.ts:159-187`); delivery-time recheck exists at
  every stage (`queue.ts:330-358`, `reminders.ts:288-316`).
- Backend has **no** production fixed-offset kernel mixing per entity:
  `schedule.ts`/`labTime.ts`/`notifications.applyQuietHours` fixed-offset
  exports have zero production callers (tests + type import only). The
  mixing that exists is org-vs-eventType zone source (M3) and frontend (H2).
- Backend never silently falls back to UTC/local for zones: org/eventType
  creation validates via Intl and throws (`organizations.ts:14-21,183-184`,
  `eventTypes.ts:313,626`); schema requires the field. Only frontend
  defaults fall back (M3/H2 `occurrences-section.tsx:126-143`).
- Kernel purity: no `Date.now()`, no local getters in `zonedTime.ts`;
  locale pinned `en-US`; host-TZ independence verified by running DST tests
  under `TZ=Pacific/Kiritimati` (34/34).

## Suggested fix order

1. H1 (candidate-iteration offset collection + Chatham/Auckland regression
   tests) — unblocks correct recurrence/quiet-hours for all +12/+13 zones.
2. M1 + M2 (occurrence dedup/wall-date check; fold-aware anchor handling in
   kernel, and probe-by-wall-match in `createEventSeries`).
3. H2 + M3 (single zone source per occurrence; frontend zoned day bounds).
4. M4 (persist `originalStartTime`), M5/M6 (validate wall fields; decide and
   document shift convention; pin exact-epoch tests).
5. M8 (correct `formal-verification.md` labelling/citations; parameterized
   transition-shape test table; record Convex probe output; pin tzdata/CI).

---

## Re-review verdict (2026-12-25, HEAD `7bee403`)

Method: four independent claim-by-claim verifications (kernel math, caller flows,
frontend calendar, tests/proofs/CI) plus coordinator probes, all executed
against HEAD `7bee403` on `backend-review` /
`rewrite/move-to-tanstack-start`. The original review above was written against
an older snapshot (its context counts read `verify:kernel` 13 files / 113 tests;
HEAD is 23 files / 335 tests), and the Dec-24 hardening commit `6c15665` landed
between that snapshot and HEAD. Several findings it lists are therefore already
fixed. Line citations below are HEAD lines.

### Summary table

| Finding                                               | Verdict at HEAD                                                                                                    | Severity (generic DST deployment)                         |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| H1 east-zone offset sampling + fold mislabel          | CONFIRMED                                                                                                          | High for +12/+13 zones; latent-nil for Asia/Manila preset |
| H2 frontend fixed-24h calendar days                   | CONFIRMED (severity: Medium, display/fetch-window only)                                                            | Medium; latent for Manila preset                          |
| M1 Apia skipped-day duplicates                        | STALE — fixed (`seenStarts` dedupe, `shared/zonedTime.ts:538-543`)                                                 | None at HEAD                                              |
| M2 second-fold anchor dropped/rejected                | CONFIRMED (kernel + caller)                                                                                        | Medium (raw-epoch anchors only)                           |
| M3 two zone sources + UI Manila default               | CONFIRMED                                                                                                          | Medium, High for non-Manila orgs via UI default           |
| M4 reschedule+rematerialize duplicate                 | STALE — fixed (`originalStartsAt` dedup, `occurrences.ts:429-433`)                                                 | None at HEAD                                              |
| M5 invalid wall fields / quiet inputs                 | PARTIALLY CONFIRMED — wall + quiet-range validation fixed (`assertWallParts`); `s==e` always-quiet residue remains | Low (kernel-boundary only)                                |
| M6 shift-forward ≠ docstring                          | CONFIRMED (docstring wrong; behaviour matches Java/Temporal)                                                       | Low                                                       |
| M7 three creation paths, three policies               | CONFIRMED                                                                                                          | Medium                                                    |
| M8 tests/proofs overclaim                             | PARTIALLY CONFIRMED — core charges hold; three sub-claims wrong/stale (below)                                      | Medium (labelling)                                        |
| L1 years 0–99 / BC era                                | PARTIALLY CONFIRMED (bounds/`wallTimeToEpoch` year quirk fixed; era + quiet-hours `Date.UTC` residues remain)      | Negligible                                                |
| L2 sub-minute historical offsets                      | CONFIRMED                                                                                                          | Negligible (historical dates)                             |
| L3 recurrence validation weaker                       | STALE — fixed (shared `validateRecurrenceRule`)                                                                    | None at HEAD                                              |
| L4 elapsed-duration anchoring                         | CONFIRMED (behaviour; undocumented)                                                                                | Low                                                       |
| L5 millisecond exdate trap                            | CONFIRMED                                                                                                          | Low                                                       |
| L6 absolute-elapsed reminder offsets                  | CONFIRMED                                                                                                          | Low                                                       |
| L7 quiet retroactivity / deliver-by                   | PARTIALLY CONFIRMED (queue yes; reminders re-evaluated + guarded)                                                  | Low                                                       |
| L8 today lists ignore span-over-midnight              | PARTIALLY CONFIRMED (inbox drops; workshop mis-buckets to past)                                                    | Low                                                       |
| L9 unbounded formatter cache                          | CONFIRMED (code)                                                                                                   | Low                                                       |
| L10 `zonedDayStart` 01:00 on midnight-transition days | CONFIRMED (behaviour; containment holds)                                                                           | Low                                                       |
| L11 hard-coded 2026 fixtures                          | PARTIALLY CONFIRMED (literal rule conflict + tzdata drift; not a wall-clock bomb)                                  | Low                                                       |

### Confirmed High findings (reproduced at HEAD)

- **H1.** `wallTimeToEpoch` sampling `[-12,-3,0,3,12]h` around wall-as-UTC
  (`shared/zonedTime.ts:227`) misses the pre-transition offset for +13 zones.
  Reproduced verbatim: Chatham 2026-09-27 02:30 throws both policies;
  Auckland gap walls throw `Cannot resolve` under `shift-forward`; Auckland
  and Chatham fall-back walls return the later fold labelled `exact` under
  every `onAmbiguous` policy including `reject`. A 15-minute round-trip sweep
  reproduces the review's exact count (Chatham 6 throws). Downstream confirmed:
  `expandRecurrenceZoned` throws with no catch (whole series transaction rolls
  back), and quiet-hours deferral overshoots to +24.5h (Auckland) /
  +24.5–25.5h (Chatham, end-wall dependent) instead of ≈+1.5h.
- **H2.** `calendar-utils.ts` fixed-24h bounds reproduce exactly under
  `TZ=America/New_York`: spring-forward Monday 00:30 item appears on both
  days; fall-back Sunday 23:30 item appears on neither — and because the same
  bounds are the fetch window (`calendar-page.tsx`), the fall item is never
  fetched. Two corrections to the review: `zonedDayBounds` is **not** used in
  `occurrences-section.tsx` (it is used nowhere in `src/`), and the severity is
  Medium (display/fetch only; stored epochs intact).

### Already fixed at HEAD (close, do not re-fix)

- **M1** — dedupe by instant exists (`seenStarts`); Apia count=5 yields five
  unique starts. Residual undocumented semantics: the skipped day collapses
  into the next day without consuming a count slot.
- **M4** — `originalStartsAt` is persisted and deduped on rematerialize
  (`occurrences.ts:429-433`); existing regression test passes.
- **L3** — both kernels share `validateRecurrenceRule` with duplicate/bounds
  checks; every doc example now throws identically.
- **M5 (mostly)** — `assertWallParts` rejects invalid fields under both
  policies with correct diagnoses; quiet-hour range validation exists.
  Residue: `s == e` still means always-quiet and returns a still-quiet instant
  (production settings guard rejects it, so Low).
- **L1 (mostly)** — `setUTCFullYear` fixes year 0–99 bounds/conversion;
  residues are era handling (year 0/BC) and one `Date.UTC` use in quiet hours.

### Confirmed Medium findings

- **M2** — second-fold anchors vanish in the kernel (wall-anchor reduction +
  `epoch < firstStartTime` skip) and weekly probes return the next week, so
  `createEventSeries` rejects valid second-fold epochs. Reachable only via
  raw-epoch API callers (UI defaults to earlier fold).
- **M3** — org zone vs eventType zone split confirmed across all consumers;
  the service UI manufactures divergence (Manila default, plus an edit
  fallback at `:260` the review missed); org zone mutable, eventType zone
  effectively immutable once a series exists.
- **M7** — materialization shifts silently, single-create accepts raw epochs,
  UI defaults reject/earlier silently; an unchanged second-fold occurrence
  edited in the UI silently moves −1h (and seconds/ms are dropped by the
  input format). Precondition (pre-existing second-fold row) is uncommon.

### M8 corrections (doc errors at HEAD)

- `verify.yml` **does** run `test:once` (since `344618b`); the review's
  "CI does not run test:once" is wrong at HEAD.
- Bun is pinned `1.3.14` in all four workflows; "floating `bun latest`" is
  wrong at HEAD. `ubuntu-latest`/tzdata remain unpinned (confirmed).
- "All DST tests: one zone/year/shape" is stale: Apia 2011 skipped day,
  São Paulo 2018 midnight transition, quiet-end-in-gap, fall-back spacing,
  and zoned `until`/`exdates`/weekly/monthly are tested at HEAD. The true
  residue is narrower: no Lord Howe 30-minute DST and no +12/+13 east zones.
- The `:199` fast-check attribution does not reproduce as cited at HEAD.
- Confirmed as written: no DST behaviour is Z3/LemmaScript/Quint-proved
  (Z3 T3 is fixed-offset Manila; Quint has no DST/zone semantics); the
  `formal-verification.md:91` proof-framing overclaim; the `:31` citation of
  DST coverage in `schedule.test.ts` (zero DST content there); the exact weak
  assertions in `eventKernel.test.ts:77/94/202/115-117`; and the unrecorded
  Convex-isolate probe (no zone list/output/tzdata version anywhere).

### Verified-sound section

Confirmed at HEAD by independent sweeps: `zonedDayBounds` containment,
lengths (NY 23/25h, Lord Howe 23.5/24.5h, Chatham 23/25h), and chaining hold
with zero failures; central/west and non-DST east (+14/+13/+5:45) round-trips
are exact. The exceptions are precisely the H1 east-DST window.

### Revised fix order

1. **H1** — candidate-iteration offset collection (or widened sampling to
   `base-14h…base+12h` plus margin) + Chatham/Auckland regression tests.
   Still the only High kernel defect.
2. **M2** — fold-aware anchor handling in the kernel; probe-by-wall-match in
   `createEventSeries`.
3. **H2 + M3** — single zone source per occurrence (or an explicit documented
   split); frontend zoned day bounds via the kernel `zonedDayBounds`.
4. **M6/M5-residue** — fix the shift-forward docstring, pin exact epochs,
   reject `s == e` in the kernel.
5. **M8 labelling** — correct `formal-verification.md` proof framing and file
   citations; add Lord Howe/Auckland/Chatham parameterized transition tests;
   record the Convex probe output; pin runner tzdata if reproducibility is
   claimed. Close M1, M4, L3 as already fixed.

---

## Fix status (2026-12-25 follow-up)

Implemented on `backend-review`:

- **H1 fixed.** `wallTimeToEpoch` now collects offsets by fixed-point
  iteration from multiple guesses plus candidate ±1h sampling
  (`shared/zonedTime.ts`). Chatham valid walls resolve exact; Auckland gap
  walls resolve under `shift-forward`; Auckland/Chatham folds return both
  instants with correct labels and `reject` throws. Regression tests pin
  exact epochs; a 175,200-sample 15-minute round-trip sweep over 2026 for
  Chatham/Auckland/Lord Howe/New York/Apia shows zero failures.
- **M2 fixed.** `expandRecurrenceZoned` preserves the exact anchor instant
  when the generated wall equals the first wall (later-fold anchors survive;
  weekly count-1 probe returns the anchor).
- **M5 residue fixed.** `applyQuietHoursZoned` rejects `start == end`.
  **M6 fixed.** Docstrings now state shift-by-gap-duration semantics.
  **L4 documented**, **L5 fixed** (exdate matching tolerates `msRemainder`).
- **H2 fixed.** `getCalendarFrame` returns the org `timeZone`; frontend
  calendar bounds/grouping/fetch windows use kernel `zonedDayBounds`/
  `zonedDayKey` (browser-local only as documented fallback before the frame
  loads). Host-TZ-independent tests pass under three host zones.
- **M3 (UI part) fixed.** Service form defaults to the org zone passed from
  both callers; `Asia/Manila` remains only as a documented last resort.
  The org-vs-eventType zone split itself is unchanged (documented rule-10
  tension remains an architecture decision).
- **M8 labelling fixed.** `docs/formal-verification.md` no longer lists DST
  gap/overlap under proved properties, cites the correct DST test files,
  and records the Convex probe as unretained. All workflows pin
  `ubuntu-22.04` (runner tzdata still floats with GitHub runner updates;
  full pinning needs a container digest — residual).

Implemented in the residuals follow-up:

- **M3 decided and documented.** Zone sources are an intentional split
  (eventType zone for recurrence/availability/weekday; org zone for quiet
  hours and today boundaries), recorded in `docs/contexts.md`; backend
  `createEventType` defaults an omitted zone to the org zone.
- **L1 fixed.** BC eras convert to astronomical years in `wallPartsAt`;
  the quiet-hours `Date.UTC` trap is replaced with `setUTCFullYear`.
- **L9 fixed.** The zone formatter cache is bounded at 256 entries with
  oldest-first eviction; invalid zones throw before caching.
- **L6 decided.** Reminder offsets are absolute-elapsed minutes; the
  semantics are documented in `shared/notifications.ts` and pinned with
  exact-epoch spring/fall tests.
- **L7 fixed (queue path).** Quiet-settings changes recompute deferred
  notifications and pull `nextAttemptAt` earlier (bounded, never-attempted
  rows only). Residue: enqueue-created rows store an already-deferred
  `fireAt`, so partial loosening cannot recover their pre-quiet time.
- **L8 fixed.** Admin inbox today schedule uses a 24h lookback with
  overlap inclusion; workshop upcoming includes still-running occurrences.
- **L10 documented** in the `zonedDayStart` docstring.

Accepted documented limits: L2 sub-minute historical offsets (pre-1972;
throws pinned by test), runner tzdata float (see M8 fix above).
