# Review fix 7.1 — backfill run on real Postgres

`om-auto-review-pr` asked for evidence that the `Migration20261215200000` backfill works on legacy rows. The check ran on a disposable `pgvector/pgvector:pg17-trixie` container, which was stopped afterwards; the dev database was not touched.

Setup: a minimal pre-migration schema (`agent_runs`, `agent_spans`, `agent_guardrail_checks`, `agent_guardrail_sets` with the old unique key), seeded with legacy-shaped rows. The full `up()` SQL ran in one transaction, then the columns were read back.

| Seeded legacy row | Backfilled result |
|---|---|
| Review hold (`outcome: needs_review`, `holdsAutoApproval: true`) and a quotes drop on the same run | run `integrity_outcome = needs_review`; check columns set; `evidence` NULL |
| `run.manifest` span with invoker, principal, entry point, channel, correlation id, hash, capture level | run columns set; non-UUID `apiKeyId` / `agentPrincipalId` become NULL |
| Quotes check with `dropped: 2.7` and `rawOutput.key` in evidence | `dropped_count = 2` (floor); run `raw_output_key` taken from the check evidence; run `repaired`; `rawOutput` kept in evidence |
| Abstention (`outcome: not_applicable`) | run `not_applicable` |
| Block check with `shadow: true` | run `flagged`; check `shadow = true` |
| `dropped: 99999999999`, `repaired: -3`, `dropped: "abc"`, array evidence, null evidence | counts NULL, array evidence left untouched, no error |
| `artifact.capture` span `failed_count: 3` / `1e12` | `3` with its reason / `0` |
| Checks and manifest in another organization for a run id | not applied to the run (organization-scoped join) |
| Guardrail set with `body.kind = integrity` | `kind = integrity`; others `grounding` |
