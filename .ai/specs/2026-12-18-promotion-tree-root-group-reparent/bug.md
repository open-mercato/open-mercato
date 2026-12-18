# A promotion's rule tree can be corrupted by a tree PUT that reuses the root group id or repeats a group id

Risk area: data integrity of a tenant's promotions (a user with `promotions.update` can make a promotion's rule tree unreadable and every later tree write fail).

## Reproduction

`packages/promotions/src/modules/promotions/commands/__tests__/rule-tree.reconcile.test.ts` runs the `promotions.rule_tree.reconcile` command (the handler behind `PUT /api/promotions/[id]/tree`) against an in-memory entity manager seeded with a promotion, its root group and one child group.

Recorded with:

```
cd packages/promotions && npx jest --config jest.config.cjs src/modules/promotions/commands/__tests__/rule-tree.reconcile.test.ts
```

- A body whose root is `{ id: <rootGroupId>, children: [{ id: <rootGroupId> }] }` is accepted (resolves `{ promotionId }`) and the write phase sets the root row's `parentRuleGroupId` to itself. The promotion then has no group with `parentRuleGroupId IS NULL`, so every later tree PUT returns 500 "promotion is missing its root rule group" and evaluation cannot find the root. Expected: 422, nothing written.
- A body that repeats a child group id deeper in the tree (`child -> child`) is accepted and makes that group its own parent. Expected: 422, nothing written.

## Root cause

`packages/promotions/src/modules/promotions/commands/rule-tree.ts`, `planRuleGroupTree` (line 201-208 on origin/main): only the root node's id is checked against the promotion's root group. Every non-root node's client-supplied `node.id` is taken verbatim (`isRoot ? rootGroupId : node.id ?? randomUUID()`) and pushed into `plan.groups` without checking that it is not the root group id and that it was not already planned. The write phase (`existing.groups.get(plannedGroup.id)` then `current.parentRuleGroupId = plannedGroup.parentRuleGroupId`) applies the last planned parent to that existing row, so the root gets a parent or a group becomes its own ancestor. The zod schema (`ruleGroupTreeNodeSchema` in `data/validators.ts`) checks only uuid format.

## Blast radius

Searched with `rg -n "\.id \?\? randomUUID\(\)" packages -g '*.ts'` and `rg -n "plan(Rule)?(Group)?Tree|reconcile.*[Tt]ree" packages -g '*.ts'`.

- `promotions/commands/rule-tree.ts` group ids (line 206): affected. Fixed here.
- `promotions/commands/rule-tree.ts` rule ids (line 212) and benefit ids (line 224): possibly affected, different consequence. A rule or benefit id repeated in the body is not rejected either; an existing row ends in whichever group was planned last, and a repeated new id makes the flush fail with a primary-key error (500, rolled back). No tree corruption, so it is a follow-up.
- A non-root group id that belongs to another promotion: not affected for corruption. `loadExistingTree` is scoped to this promotion, so the id is treated as new and the insert fails on the primary key (500, rolled back); the other promotion's row is not touched. Covered by the same follow-up (should be a 422).
- Other `?? randomUUID()` hits (sales documents/payments/shipments, documents, catalog, data_sync): not affected; none of them build a parent-pointer tree from client ids.

##### AC-1: A non-root node cannot reuse the root group id
- WHEN a tree PUT carries a non-root node whose `id` equals the promotion's root group id
- THEN the command rejects it with 422 and the root group keeps `parentRuleGroupId = null`

##### AC-2: A group id cannot appear twice in one tree
- WHEN a tree PUT carries the same group `id` on two nodes
- THEN the command rejects it with 422 and no group's parent changes

##### AC-3: A valid tree still reconciles
- WHEN a tree PUT keeps the root and existing child ids and adds a new child without an id
- THEN the tree is written, the root stays unparented and the existing child keeps its parent

## Follow-ups
- Rule and benefit ids repeated within one tree body, and client ids that belong to another promotion, fail with a 500 or last-write-wins instead of a 422: https://github.com/open-mercato/open-mercato/issues/13176
