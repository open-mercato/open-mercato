# AI assistant privacy export/erase reaches the subject's AI data in every organization of the tenant

## Reproduction

Test: `packages/ai-assistant/src/modules/ai_assistant/__tests__/privacy-org-scope.test.ts`, recorded with
`node .ai/sdd/sdd.mjs repro --command "cd packages/ai-assistant && npx jest src/modules/ai_assistant/__tests__/privacy-org-scope.test.ts"`.

The test seeds the same user's AI rows in organization A and organization B of one tenant into an in-memory
`EntityManager` that evaluates MikroORM-style filters (`$or`, `$and`, `$in`, `$ne`, `$lt`, `null`).

- AC-1: a privacy request scoped to organization A exports (and would hard-delete) the organization B
  `ai_chat_messages`, `ai_chat_conversation_participants`, `ai_pending_actions` and `ai_agent_runs` rows
  (`m-b1`, `p-b1`, `a-b1`, the org-B run). Expected: only organization A (and organization-less) rows.
- AC-2: `pruneExpired` with an organization scope selects and deletes the expired organization B conversation
  as well. Expected: only organization A conversations.

## Root cause

`packages/ai-assistant/src/modules/ai_assistant/lib/privacy.ts`, `scopeWhere()` (line 37-45) puts the
organization restriction in a top-level `$or: [{ organizationId }, { organizationId: null }]`. The callers then
build filters as `{ ...base, $or: [...] }` (messages line 148, participants line 158, pending actions line 168,
agent runs line 180, retention candidates line 544). The second `$or` key replaces the first in the object
literal, so the organization predicate disappears and the query is scoped by `tenantId` only. `eraseSubject`
then hard-deletes the widened ids and `exportSubject` returns them.

## Blast radius

Searched for:

- every privacy helper that puts the organization filter in a top-level `$or`:
  `grep -rn '$or: \[{ organizationId' packages/*/src --include='*.ts'`, then, per privacy file, whether a spread
  of that helper is followed by its own `$or`;
- every `{ ...<scope>, $or: [...] }` in privacy handlers:
  `grep -rnE -A1 '^\s*\.\.\.[A-Za-z]+,\s*$' packages/*/src --include='*rivacy*.ts' | grep '\$or:'` and
  `grep -rnE '\{ *\.\.\.[A-Za-z]+, *\$or' packages/*/src --include='*rivacy*.ts'`.

Verdicts:

- `ai-assistant/.../ai_assistant/lib/privacy.ts` resolveRecords (messages, participants, pending actions, runs):
  **affected**, fixed here (AC-1).
- `ai-assistant/.../ai_assistant/lib/privacy.ts` pruneExpired: **affected** (same cause), fixed here (AC-2).
  Today the retention runner calls `pruneExpired({ tenantId })` without an organization, so the widening is
  latent, but the handler contract accepts an organization scope.
- `core` auth, dashboards, onboarding; `customer-groups`; `enterprise` record_locks privacy handlers: same
  `$or` scope helper, **not affected**: their extra `$or` clauses are combined with the scope through `$and`.
- `core` api_keys, messages, perspectives, communication_channels, push_notifications, notifications, devices,
  entities; `enterprise` security, data_exit privacy handlers: same `$or` scope helper, **not affected**: no
  spread of the helper is followed by another `$or`.
- `cart`, `core` sales, inbox_ops, customer_accounts, staff privacy handlers: spread followed by `$or`, **not
  affected**: their `scopeWhere` uses a plain `organizationId` key, no `$or`.
- `enterprise` sso actorPrivacy: builds its own `$or` over `tenantId` with `organizationId` as a plain key,
  **not affected**.

##### AC-1: Subject export and erase stay inside the requested organization
- WHEN a privacy request for an `auth:user` subject is scoped to organization A of a tenant
- AND the same user has AI chat messages, participants, pending actions and agent runs in organization B
- THEN export and erase return only organization A (or organization-less) rows

##### AC-2: Retention prune respects an organization scope
- WHEN `pruneExpired` is called with a tenant and an organization
- THEN only expired conversations of that organization (or organization-less) are selected and deleted

## Follow-ups

- None
