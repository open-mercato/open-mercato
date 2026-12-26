# A resource can be bound to another tenant's or organization's availability schedule

Risk area: tenant/organization scoping.

## Reproduction

`packages/core/src/modules/resources/commands/__tests__/resources.availability-rule-set-scope.test.ts` runs the real `resources.resources.create` and `resources.resources.update` commands against a mocked entity manager in which only one rule set id exists in the caller's tenant and organization.

Command recorded with `repro`:

```
cd packages/core && npx jest src/modules/resources/commands/__tests__/resources.availability-rule-set-scope.test.ts
```

On unfixed code, create and update with a rule set id that is not in the caller's scope succeed and store the foreign UUID on the resource. They should be rejected with a 400 and leave the resource unchanged.

## Root cause

`packages/core/src/modules/resources/commands/resources.ts`: `createResourceCommand` writes `availabilityRuleSetId: parsed.availabilityRuleSetId ?? null` (line 306) and `updateResourceCommand` writes `record.availabilityRuleSetId = parsed.availabilityRuleSetId ?? null` (line 550) without looking the rule set up. The other references in the same commands are scope-checked: `resourceTypeId` via `assertResourceTypeAssignable` and tags via `syncResourcesResourceTags`. The zod validator only checks that the value is a UUID. The code has been this way since the module was introduced (4b28faf312).

Impact is limited: planner reads are tenant/org scoped, so the foreign rule set is not disclosed; the outcome is a cross-tenant dangling reference on the caller's own record.

## Blast radius

Searched with `grep -rn "availabilityRuleSetId" packages/*/src/modules` and `grep -rn "availability_rule_set_id" packages/*/src/modules/*/data/entities.ts`. Only two entities hold this column.

- `resources` create/update (`commands/resources.ts`): affected, fixed here.
- `resources` undo/redo paths (`commands/resources.ts` lines 432, 451, 665, 801, 820): not affected, they restore the record's own snapshot taken from the server, not caller input.
- `staff` team member create/update (`staff/commands/team-members.ts` lines 210, 361): affected, same cause. Out of scope per the owner's rule for risk areas (smallest fix for this finding), filed as a follow-up.
- `staff/api/availability/windows/route.ts`: not affected, reads rule sets through `inOrganization` scoping.
- `staff/lib/scheduleSwitch.ts`, resource/team member detail pages: client callers of the commands above; fixed by the server-side check.

Planner is an optional peer of `resources` (`resources/index.ts` has no `requires: ['planner']`), so the check resolves `plannerAvailabilityService` with `tryResolve` and skips the lookup when planner is not registered (its entity is then not in the ORM metadata and cannot be queried). Behavior without planner is unchanged.

##### AC-1: Resource create rejects a rule set outside the caller's scope
- WHEN a resource is created with an `availabilityRuleSetId` that is not a live rule set in the caller's tenant and organization
- THEN the command fails with 400 `resources.resources.errors.availabilityRuleSetUnavailable` and nothing is persisted
- AND a live rule set of the caller's organization is still accepted

##### AC-2: Resource update rejects a rule set outside the caller's scope
- WHEN a resource is updated with an `availabilityRuleSetId` that is not a live rule set in the resource's tenant and organization
- THEN the command fails with 400 `resources.resources.errors.availabilityRuleSetUnavailable` and the resource keeps its previous value
- AND an own rule set or `null` is still accepted

## Follow-ups

- Staff team member create/update has the same missing scope check on `availabilityRuleSetId`: https://github.com/open-mercato/open-mercato/issues/13208
