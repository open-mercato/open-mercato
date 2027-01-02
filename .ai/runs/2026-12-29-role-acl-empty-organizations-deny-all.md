# Execution Plan: Treat empty role ACL organization lists (`[]`) as deny-all everywhere

Source doc: `.ai/specs/2026-11-26-auth-current-grant-ceilings.md`

## Goal

Close the cross-role privilege escalation and super-admin/API-key exposure caused by `RoleAcl.organizationsJson = []` being treated as globally unrestricted in feature/super-admin/API-key evaluation, record `@kmrosiek`'s Emergency Security Exception waiver, and open a ready PR against `main`.

## Scope

- Apply the reviewed changes from `cez/b7354fc5` (`50cbf16f872`, 15 files) unifying `RoleAcl.organizationsJson = []` as deny-all across `RbacService`, `roleOrganizationScope`, `grantChecks`, `sessionIntegrity`, `packages/shared/src/lib/auth/server.ts`, tests, spec, upgrade notes, and security-exception record.
- Record core-team maintainer `@kmrosiek`'s Emergency Security Exception waiver (`waiver_by: "@kmrosiek"` and PR number) in `upgrade-notes/security-exceptions/2026-12-29-role-acl-empty-organizations-deny-all.md`.
- Validate the final branch state with fragment, i18n, template-sync, targeted typecheck, and focused Jest suites.

## Non-goals

- No database migration (existing `organizations_json = '[]'` rows are surfaced via operator SQL in the upgrade note).
- No UI edits (`AclEditor` already renders `[]` with the deny-all warning and persists `null` for "Allow all organizations").

## Implementation Plan

### Phase 1: Port reviewed fix and record maintainer waiver

- Step 1.1: Port the 15 reviewed files from `cez/b7354fc5` (`50cbf16f872`) cleanly onto `fix/role-acl-empty-organizations-deny-all`.
- Step 1.2: Record `@kmrosiek`'s Emergency Security Exception waiver and PR number in `upgrade-notes/security-exceptions/2026-12-29-role-acl-empty-organizations-deny-all.md`.

### Phase 2: Validate and finalize PR

- Step 2.1: Run validation checks (upgrade-notes fragments, i18n, template-sync, targeted typecheck, focused Jest suites).
- Step 2.2: Refresh PR body, apply SDLC labels + rationale, post summary comment, and promote PR to ready.

## Risks

- Operators with legacy `role_acls` rows storing `organizations_json = '[]'` intended to mean unrestricted (or inheriting an API key's scope) will lose access until updated to `NULL` or explicit organization IDs; mitigated by the upgrade note SQL query and `@kmrosiek`'s Emergency Security Exception waiver.
- Full monorepo build/typecheck/test and live Playwright execution (`TC-AUTH-grant-target-organizations.spec.ts`) run in CI because this worktree does not have a local `node_modules` install or running test app/DB.

## Progress

PR: #14872

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Port reviewed fix and record maintainer waiver

- [x] 1.1 Port the 15 reviewed files from `cez/b7354fc5` (`50cbf16f872`) — `b77c0f57391`
- [x] 1.2 Record `@kmrosiek`'s Emergency Security Exception waiver in `upgrade-notes/security-exceptions/2026-12-29-role-acl-empty-organizations-deny-all.md` — `7dfefa7c72f`

### Phase 2: Validate and finalize PR

- [x] 2.1 Run validation checks on the branch — `7dfefa7c72f`
- [x] 2.2 Finalize PR body, labels, summary comment, and promote to ready
