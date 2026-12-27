# Cycle count records a caller-chosen performedBy instead of the authenticated actor

## Reproduction

`POST /api/wms/inventory/cycle-count` accepts `performedBy` from the request body and writes it into the
`wms_inventory_movements.performed_by` column of the cycle-count movement. A user holding only `wms.cycle_count`
can post a stock reconciliation attributed to another employee or to any UUID. The backend Cycle Count wizard
does this itself: it sends `performedBy: form.assigneeId.trim() || access.userId`, so the movement is attributed
to the assignee picked in the setup step rather than to the person who submitted the count.

Test: `packages/core/src/modules/wms/api/inventory/__tests__/cycle-count.route.test.ts`, recorded with

```
node .ai/sdd/sdd.mjs repro --command "cd packages/core && npx jest src/modules/wms/api/inventory/__tests__/cycle-count.route.test.ts"
```

On unfixed code: the command receives `performedBy` = the UUID named in the body (another employee); with no
`performedBy` in the body the route answers 400; for an API key caller the body value is used as well.
Expected: the movement's `performedBy` is the authenticated actor (user id, or the API key id for API key callers,
matching the inventory import route), whatever the body says.

## Root cause

`packages/core/src/modules/wms/api/inventory/helpers.ts` (`executeWmsCustomPostRoute`) overrides `tenantId` from
auth but passes every other body field through, including `performedBy`; `inventoryCycleCountSchema`
(`data/validators.ts`) checks only that it is a UUID, and `cycleCountInventoryCommand`
(`commands/inventory-actions.ts`, `performedBy: input.performedBy`) persists it. The actor is never bound to
`ctx.auth`. The wizard (`components/backend/CycleCountWizardDialog.tsx`) relies on that to attribute the count to
the assignee. The action log is unaffected (it records `ctx.auth.sub`), so the falsified value is the movement's
`performed_by`, which feeds movement reporting and the GDPR actor-retention count (`lib/actorPrivacy.ts`).

## Blast radius

Searched `grep -rn "performedBy" packages/core/src/modules/wms --include='*.ts' --include='*.tsx'`, mapped every
schema with `performedBy: uuid()` in `data/validators.ts` to the routes that parse it
(`grep -rl <schema> api`), and checked which routes set it server-side.

- `api/inventory/cycle-count` (`inventoryCycleCountSchema`): affected. Fixed here.
- `api/inventory/receive`, `api/inventory/adjust`, `api/inventory/move`, `api/asns/[id]/receive`,
  `api/putaway-tasks/[id]/complete`, `api/scan/receive`, `api/scan/putaway`: affected (same cause: client-supplied
  `performedBy` passed to the command). Their dialogs send `access.userId`, so the UI does not misattribute, but
  the API accepts any UUID. Risk area (actor attribution); follow-up.
- `api/inventory/import`: not affected; it already sets `performedBy` from auth
  (`auth.isApiKey && auth.keyId ? auth.keyId : auth.sub`). The fix reuses that rule.
- `inventoryMovementCreateSchema`: no API route parses it.
- Movements already written with a caller-chosen `performed_by` (for example cycle counts attributed to the
  assignee by the wizard): data already written; not changed here, follow-up.

##### AC-1: Cycle count movements are attributed to the authenticated actor
- WHEN a caller posts `/api/wms/inventory/cycle-count` with a `performedBy` naming someone else, or with no `performedBy`
- THEN the command runs with `performedBy` set to the authenticated user id (or the API key id for an API key caller)
- AND the backend Cycle Count wizard sends the signed-in user as `performedBy`, keeping the assignee only in `metadata.setup.assigneeId`

## Follow-ups
- Other WMS inventory write routes (receive, adjust, move, ASN receive, putaway complete, scan receive/putaway) still trust a client-supplied `performedBy`, and movements already written with a caller-chosen actor are not corrected: https://github.com/open-mercato/open-mercato/issues/13187
