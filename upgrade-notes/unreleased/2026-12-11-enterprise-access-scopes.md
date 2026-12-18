---
pr: 12281
spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md
---

## Enterprise Access Scopes module (#12281)

**Enterprise only, opt-in, database migration when enabled.** Spec: [enterprise access scopes](../../.ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md). Docs: `apps/docs/docs/enterprise/access-scopes/`. Builds on the record access extension seams (#12151).

- **New module** `access_scopes` in `@open-mercato/enterprise`. It adds per-feature company scope through grants, restriction dimensions, relationship rules with reporting lines, record assignments, record sharing, field policies (read-only, masked, hidden, audited reveal) and an effective-access checker under Settings → Access scopes.
- **Activation:** set `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true` (default `false`, documented in `.env.example` and the create-app template), then run `yarn generate` and `yarn db:migrate`. Nothing changes for apps that do not set the flag.
- **Migrations:** nine migrations in `packages/enterprise/src/modules/access_scopes/migrations/` create `access_scope_grants`, `access_scope_dimensions`, `access_scope_visibility_policies`, `access_scope_reporting_lines`, `access_scope_reporting_closure`, `access_scope_record_assignments`, `access_scope_record_shares` and `access_scope_field_policies`. No Core table changes. Role-assignment grants are keyed on the (user, role) pair (`role_id` column). Undo entries recorded for grant changes before `Migration20261212090000` name the old link id, so undoing them answers 404; nothing widens. Re-apply such a change by hand if needed. The tables are listed in the RLS table inventory and exempted in `privacy.ts`.
- **No behavior change when unconfigured:** with the module enabled but no scoped grant, restriction, non-open visibility policy, share or field policy, responses, SQL, search and cache keys are unchanged. Present from the start but inert or narrowing only:
  - `rbacService` is replaced by `EnterpriseRbacService`, which extends the Core class and keeps its signatures;
  - deal pages get a Share action;
  - the deals list gets narrowing-only Assignment quick filters (`accessScopeView`).
- **Role features:** `db migrate` grants the module's default role features once per tenant. `admin` gets every `access_scopes.*` management feature plus `customers.deals.view_all` / `customers.deals.modify_all`; `employee` gets `access_scopes.record_shares.view` / `.share`. If automatic grants are disabled (`OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`), or to re-apply the defaults, run `yarn mercato auth sync-role-acls`.
- **Module authors:** other modules opt their record types in with `data/access-scopes.ts` (`defineRestrictionBinding`, `defineRelationshipBinding`, `defineParentBinding`, `defineFieldBinding`, `defineRoute`, `defineCommandBinding` from `@open-mercato/enterprise/modules/access_scopes/lib/declarations`). The required generator plugin `access_scopes.declarations` validates the file during `yarn generate`.
- **Rollback:** set the flag back to `false` and run `yarn generate`. The configuration stays in the `access_scope_*` tables and stops applying.
