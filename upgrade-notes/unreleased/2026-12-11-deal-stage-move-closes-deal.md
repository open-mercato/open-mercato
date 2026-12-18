---
pr: 12299
---

## Moving a deal into a won or lost stage closes it (#12299)

**Behaviour change (no database migration).** A `customers.deals.update` write that enters a stage labelled as won or lost (`TERMINAL_PIPELINE_STAGE_LABELS`, e.g. "Win", "Closed Won", "Lost", or one of the tenant's won/lost deal status aliases, #12997) now closes the deal: `status` becomes the tenant's canonical won or lost status (`win` or `lost` by default), `closureOutcome` becomes `won` or `lost`, and `customers.deal.won` / `customers.deal.lost` are emitted. This covers the deals kanban drag, the stage select in the deal forms, `POST /api/customers/deals/bulk-update-stage`, `PUT /api/customers/deals` with only `pipelineStageId`, and the `customers.update_deal_stage` AI tool (its approval preview shows the derived status and outcome).

- **Unchanged:** a write that also changes `status` or sets `closureOutcome` decides the closure itself (a `status` equal to the current one, which the deal forms always send, does not count as a change); a save that echoes the stage the deal already sits in closes nothing; a closed deal moved into an open stage is not reopened (use the reopen action); stages whose labels are neither in `TERMINAL_PIPELINE_STAGE_LABELS` nor among the tenant's won/lost status aliases change only the stage, as before. To make a stage in another language close deals, add its label as an alias in the deal status vocabulary.
- **Action:** an app that worked around the missing closure with a `customers.deals.update` interceptor that adds `status` to terminal-stage moves can keep it (an explicit `status` still wins) or remove it. Subscribers of `customers.deal.won` / `customers.deal.lost` now also receive closures made by a stage move.
