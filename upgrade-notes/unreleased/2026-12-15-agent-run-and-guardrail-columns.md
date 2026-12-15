---
pr: 12697
---

## Update Enterprise Agent Orchestrator run and guardrail readers (#12697)

Pause run writers, take a database backup and apply `Migration20261215200000_agent_promoted_run_guardrail_columns` before starting the new application and workers. The migration backfills existing runs from system spans and guardrail checks, removes promoted keys from stored evidence and classifies guardrail sets. Historical runs without captured facts can retain null values. Older writers would continue storing facts in locations the new readers ignore.

- Read invocation, principal, entry point, channel, correlation, definition hash, capture level, integrity and raw output references from the run. Keep `run.manifest` for diagnostics. Replace manifest invoker helpers with `buildRunInvocationStamp` in `lib/runtime/persistence`. Pass `{ run, manifest }` for each side of `diffManifests`. Comparison keys for run facts use snake case.
- Replace `artifact.capture` span parsing with `readRunArtifactCaptureFailure` on the run. Read `rawOutputKey` from the run detail response instead of scanning check evidence. The artifact endpoint still serves the content.
- Read `rule_id`, `outcome`, `holds_auto_approval`, `dropped_count`, `repaired_count` and `shadow` from guardrail check columns. Include `kind` in set version lookups alongside organization, capability and version.
- Replace imports from the removed `lib/guardrails/integrity/reviewRequestedRuns` with run list filters. Use `integrityOutcome=needs_review` for that outcome alone. The broader `filter=needs-review` includes failed evaluations and low confidence. A flagged run with an abstention no longer matches `filter=not-applicable`. The list also accepts `entryPoint`, `invokerUserId` and `correlationId`.

For rollback, preserve any new run facts separately. The down migration reconstructs guardrail evidence but drops run columns without recreating spans. Check for duplicate organization, capability and version combinations across kinds before restoring the old unique constraint. Restore the backup if a full return to the previous data layout is required.
