---
pr: 12741
---

## Update Agent Orchestrator consumers before migrating proposal and process data (#12741)

For Enterprise installations using Agent Orchestrator, back up the database and stop older app and worker instances before applying `Migration20261216120000_agent_orchestrator_entity_hygiene` with `yarn db:migrate`. Deploy the matching app and workers together. Older instances reference columns the migration drops.

- In proposal lists, replace `disposition_by` with `disposition_by_user_id` and `disposition_rule`. In the dispose response and `agent_orchestrator.proposal.disposed` event, replace `dispositionBy` with `dispositionByUserId` and `dispositionRule`. The migration maps UUIDs to users and strips the `rule:` prefix from rules. Other legacy identities become null. Check the disposition itself to distinguish missing attribution from a pending proposal.
- Remove references to `agent_runs.context_routing` and `human_confirmed_at`. A run waits for human review while any proposal is pending. Remove `overridden` from run filters.
- Stop reading `outcome_schema` and `ui_metadata` on process definitions and `assignee_user_id` and `team_id` on process instances. Use `workflow_mode` for the authoring mode. For database reports, read `docs_requested` and `question_open` from process instances instead of `subject_facets`.
- Accept `manual` eval cases and nullable `source_id`. Golden cases without a matching run in the same scope become manual. Use `external_key` for new file imports. Existing file cases still match by their legacy identifier.
- Run sessions expire after 120 minutes by default. The migration calculates existing sessions’ expiry from their creation time.

**Rollback** restores the old schema but cannot recover dropped values or unmapped identities. It assigns random source IDs to cases with null IDs and drops file keys, so reimporting can create duplicates. Restore the backup with the previous release if you need the original data.
