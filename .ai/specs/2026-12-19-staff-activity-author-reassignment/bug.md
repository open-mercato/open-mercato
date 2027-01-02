# Staff activity/comment update lets non-privileged callers rewrite authorUserId

Source: Striga finding 40388e9e-cbaf-4831-a4ea-a39ff5e5922b (MEDIUM, CWE-863/CWE-915).

## Reproduction

A user with `staff.manage_team` (not a super-admin), or an API key, sends
`PUT /api/staff/activities` (or `PUT /api/staff/comments`) with
`{ "id": "<record>", "authorUserId": "<any user uuid>" }`. The record's author
becomes that user. On create the same caller cannot choose the author:
`normalizeAuthorUserId` forces the actor's own id unless the actor is a
super-admin user (not an API key).

Test: `packages/core/src/modules/staff/commands/__tests__/activities-comments.author-attribution.test.ts`

Command recorded with `repro`:
`cd packages/core && npx jest src/modules/staff/commands/__tests__/activities-comments.author-attribution.test.ts`

On origin/main: 6 of 8 fail; the author is overwritten with the supplied id
for a plain user, an API key, and a super-admin API key, on both commands.

## Root cause

- `packages/core/src/modules/staff/commands/activities.ts` update `execute`:
  `if (parsed.authorUserId !== undefined) activity.authorUserId = parsed.authorUserId ?? null`
- `packages/core/src/modules/staff/commands/comments.ts` update `execute`:
  `if (parsed.authorUserId !== undefined) comment.authorUserId = parsed.authorUserId ?? null`

The create commands route the author through `normalizeAuthorUserId`
(`packages/shared/src/lib/commands/helpers.ts`), the update commands copy the
validated-only-as-UUID input straight onto the entity. Nothing in the route
(`makeActivityRoute`) or the zod schema (`staff/data/validators.ts`,
`authorUserId: z.string().uuid().optional()`) restricts who may send it.
The staff UI adapters never send `authorUserId` on update.

## Blast radius

Searched: `grep -rn "authorUserId !== undefined\|authorUserId = parsed" packages apps`
(excluding dist/tests) and every caller of `normalizeAuthorUserId`.

- `staff/commands/activities.ts` update: affected, fixed here (AC-1, AC-3).
- `staff/commands/comments.ts` update: affected, same cause, identical fix (AC-2, AC-3).
- `customers/commands/comments.ts` update: not affected; already restricts
  reassignment to super-admin users (`canReassignAuthor`, #8759).
- `resources/commands/activities.ts` / `comments.ts` update: not affected;
  update ignores `authorUserId`.
- `sales/commands/notes.ts` update: not affected; resets the author to the actor.
- `staff/commands/timesheets-task-comments.ts`: not affected; stamps the actor.
- `customers/commands/interactions.ts:1190` update (and the legacy
  `customers/commands/activities.ts` adapter that maps onto it): possibly
  affected. Any caller can set `authorUserId` to any user in scope
  (`requireInteractionUsersInScope`), only email interactions are guarded.
  Interactions also carry `ownerUserId` and author reassignment may be an
  intended CRM feature since #1050, so this is a follow-up, not fixed here.

##### AC-1: Activity update keeps the author unless a super-admin user changes it
- WHEN a non-super-admin user, an API key, or a super-admin API key updates a staff team-member activity with `authorUserId`
- THEN the update applies the other fields and the activity keeps its existing `authorUserId`

##### AC-2: Comment update keeps the author unless a super-admin user changes it
- WHEN a non-super-admin user, an API key, or a super-admin API key updates a staff team-member comment with `authorUserId`
- THEN the update applies the other fields and the comment keeps its existing `authorUserId`

##### AC-3: A super-admin user can still reassign the author
- WHEN a super-admin user (not an API key) updates a staff team-member activity or comment with `authorUserId`
- THEN the record's author becomes that user id, matching what the create path allows

## Follow-ups
- [#13211](https://github.com/open-mercato/open-mercato/issues/13211): Customer interaction update (`customers/commands/interactions.ts`, legacy activities adapter) lets any caller reassign `authorUserId` within scope for non-email interactions; decide whether that is intended and align with `normalizeAuthorUserId` if not.
