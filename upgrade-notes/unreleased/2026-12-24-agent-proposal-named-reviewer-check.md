## Enforce named reviewer authorization when disposing agent proposals (#13895)

No database migration.

- `POST /api/agent_orchestrator/proposals/:id/dispose` (`agent_orchestrator.proposals.dispose`) now inspects the linked workflow `UserTask` (`user_task_id`) on human verdicts. When the task names a specific reviewer (`assigned_to`) or has been claimed (`claimed_by`), only that user can dispose the proposal; other users receive `403` (`PROPOSAL_ASSIGNED_TO_ANOTHER_REVIEWER`) and both the proposal and task remain unchanged.
- Added the `agent_orchestrator.proposals.dispose_override` ACL feature (depends on `agent_orchestrator.proposals.dispose`, granted via `agent_orchestrator.*` to `admin` and `superadmin`, default-off for `employee`/`operator`/`engineer`) to permit audited overrides of named reviewers. Every override records `reviewerOverride`, `overriddenReviewerUserId`, `overrideFeature`, and `userTaskId` in the disposition action log context.
- Role-assigned and unassigned tasks (`assigned_to` and `claimed_by` both null) keep existing behavior.
- **Action:** Grant `agent_orchestrator.proposals.dispose_override` (and run `yarn mercato auth sync-role-acls` if needed) only to supervisor roles that should be able to dispose proposals assigned to another named reviewer.
