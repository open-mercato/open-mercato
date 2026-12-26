# Approving a leave request with a huge date range writes one availability rule per day, without limit

## Reproduction

Test: `packages/core/src/modules/staff/commands/__tests__/leave-requests.max-range.test.ts`
Command (recorded with `repro`): `cd packages/core && npx jest src/modules/staff/commands/__tests__/leave-requests.max-range.test.ts`

1. `POST /api/staff/leave-requests` with `startDate: 1970-01-01`, `endDate: 2999-12-31` (any user with `staff.leave_requests.send`).
2. `POST /api/staff/leave-requests/accept` for that request (a user with `staff.leave_requests.manage`).

What happens: both schemas accept the range (they only check `endDate >= startDate`); a single-date `PUT` can also stretch a stored range; approval expands the range into ~376,000 date keys and persists one `PlannerAvailabilityRule` per day in a single transaction (the test's accept call resolves with hundreds of thousands of `ruleIds`).
What should happen: a range longer than 366 days is rejected with a 400 on create, update and approve, and approval never creates rules for such a range.

## Root cause

- `packages/core/src/modules/staff/data/validators.ts` `validateStaffLeaveRequestDateRange`: checks order only, no maximum span.
- `packages/core/src/modules/staff/commands/leave-requests.ts` `ensureValidDateRange` (update command, after merging a partial patch with the stored dates): order only.
- `packages/core/src/modules/staff/commands/leave-requests.ts` `acceptLeaveRequestCommand`: calls `listDateKeysInRange(request.startDate, request.endDate)` and `createUnavailabilityRules` with no bound, so a stored over-long request (created before this fix) is still expanded.

The comparable range in the same module is bounded: `MAX_RANGE_DAYS = 366` in `staff/api/timesheets/capacity/route.ts`.

## Blast radius

Searched: `grep -rn "listDateKeysInRange"`, `grep -rln "setUTCDate(.*getUTCDate() + 1)\|setDate(.*getDate() + 1)" packages/*/src`, `grep -rln "staffLeaveRequestCreateSchema\|staff.leave-requests.create" packages/*/src`, and the planner validators for bulk date inputs.

- `staff/commands/leave-requests.ts` create / update / accept: affected, fixed here (AC-1..AC-3). Every write path (API route, backend page, AI/command callers) goes through these commands.
- `staff/lib/availabilityWindows.ts`: not affected; iterates over stored periods/blockers, not over a day-by-day client range.
- `customers` calendar hooks, `helpers/calendar/recurrence.ts`, `currencies/cli.ts`: not affected; client-only UI iteration, recurrence expansion with its own windowing, or operator CLI.
- `planner` `plannerAvailabilityDateSpecificReplaceSchema` (`dates[]`, `windows[]` arrays with no `.max()`): possibly affected by a different cause (unbounded arrays, bounded only by request body size). Follow-up.

##### AC-1: Leave request schemas reject a range longer than 366 days
- WHEN a leave request is created or updated with both dates spanning more than 366 calendar days
- THEN validation fails on `endDate` with the translatable message `staff.leaveRequests.errors.dateRangeTooLong`, and a full-year range (366 days) is still accepted

##### AC-2: A single-date update cannot stretch the stored range past 366 days
- WHEN an update sends only `endDate` (or `startDate`) and the merged range exceeds 366 days
- THEN the command answers 400 `staff.leaveRequests.errors.dateRangeTooLong` and nothing is flushed

##### AC-3: Approving an over-long stored request creates no availability rules
- WHEN a pending request already stored with a range over 366 days is approved
- THEN the command answers 400 `staff.leaveRequests.errors.dateRangeTooLong`, the request stays pending and no `PlannerAvailabilityRule` is created

## Owner decision

The maximum leave span is 366 days (matches `MAX_RANGE_DAYS` in the timesheets capacity route), so a full leap year still fits. Stored requests over that span can no longer be approved; the requester has to split them.

## Follow-ups
- Planner date-specific availability replace accepts unbounded `dates[]` / `windows[]` arrays (possibly the same resource-exhaustion class, different cause): https://github.com/open-mercato/open-mercato/issues/13227
