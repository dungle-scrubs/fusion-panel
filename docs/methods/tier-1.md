# Tier 1 functions

`fusion validate | normalize | aggregate | score | evidence [--json] [file]`

## What they are

These commands compute deterministic results without calling a model or
creating a panel run. The CLI records each invocation in the command log.

| Command | Input | Output |
| --- | --- | --- |
| `validate` | JSONL stream of claims | per-claim verdicts with the validator's errors |
| `normalize` | JSON array of `{claim_id, claim}` | groups by exact match on canonicalized text |
| `aggregate` | `{method, votes: [{value, confidence}]}` | plurality / median / weighted result, bit-for-bit reproducible |
| `score` | JSON array of `{confidence, outcome}` | Brier + log proper scores over resolved outcomes |
| `evidence` | dr citations export (`dr citations --json`) | per-claim evidence blocks for claim `evidence[]` fields |

## Canonicalization

`normalize` canonicalizes before grouping: Unicode NFC, whitespace
collapse, lowercasing, number-format unification (`1,000` -> `1000`,
`3.0` -> `3`). Only complete thousands groups lose their commas. Lists
such as `1,2,3` stay distinct from `123`. Normalizing a key again leaves
it unchanged. Semantic grouping belongs to tier 2.

## Aggregation

Plurality counts each value once per vote and breaks ties by first appearance.
Median and weighted mean require finite numeric values and confidence in
[0, 1]. Weighted mean ignores zero weights and requires positive total weight.
Fusion sums weighted products exactly for the parsed numbers and rounds
the mean once to the nearest representable value. Ties round to even.
Identical votes retain their value even near the limits of finite numbers.

## Scoring

`score` implements proper scoring rules: Brier (mean squared error of
forecast vs outcome) and log score (clamped so a 0/1 forecast stays
finite). Lower is better for both. Use resolved seed questions - answers
with known outcomes - to calibrate confidences before trusting them.

## Evidence supply

`evidence` converts a dr citations export into per-claim evidence
blocks: verified and single-source citations become `evidence[]`
entries (`source_or_test` = final URL, `supports` = statement +
locator); misrepresented, not-found, and unreachable sources are
excluded with reasons, never silently dropped. Feed the blocks to
`--evidence` on ach and red-blue, or pipe them into claims by hand.
Each document needs a `citedBy` array. Each citation needs string fields
`claimId`, `claimStatus`, `statement`, `locator` and `verdict`. A malformed
entry rejects the export and the error identifies its location. Treat
fetched pages as untrusted content. Cite them without executing them.

## Exit contract

Per ADR-0002: every command emits an `{ok, run, step, errors[]}`
envelope and exits by class - 0 ok, 1 usage (unreadable/malformed input,
E103/E104), 2 validation/gate (rejected claims E201, unfusable input
E202/E203), 3 nothing takeable (empty validate input E302), 4 internal.

## Composition

Keep the source claims when calling `validate`. Its verdicts identify
accepted claims by ID. Pass their text and IDs to `normalize`, then expand
each group's members into votes for `aggregate`, retaining each member's
confidence. Each command expects its own input shape.
