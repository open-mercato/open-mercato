---
pr: 11568
spec: .ai/specs/2026-10-26-crm-company-relationships.md
---

## CRM company relationships (CRM-3.04)

**Additive (`customers`).** Companies can be linked to each other through typed relationships (a new Relationships tab on the v2 company page; types are managed in the customers settings). Spec: `.ai/specs/2026-10-26-crm-company-relationships.md`.

**Action:** run `yarn db:migrate`, then run the upgrade action `customers.seed-company-link-types` once in each organization that should start with the default "Partner" type.

- **Migration.** `Migration20261202190419_customers` adds the tables `customer_company_link_types` and `customer_company_links`. Nothing existing is altered.
- **Default type.** New tenants get one relationship type, "Partner" (symmetric), at their initial organization during setup. Relationship types belong to a single organization and are not inherited, so for existing tenants, and for an organization added to a tenant later, run `customers.seed-company-link-types` in that organization. The action does nothing in an organization that has ever had a relationship type, so it never re-adds a type an administrator renamed or deleted. Upgrade actions need the optional `upgrade_actions` module (`@open-mercato/upgrade-actions`) enabled in the app and `UPGRADE_ACTIONS_ENABLED`; without them, add the types under Settings → Customers → Company relationship types. Until an organization has a type, the Relationships tab offers no Add button and points to the settings.
- **New routes.** `/api/customers/company-link-types` (read: `customers.companies.view`, write: `customers.settings.manage`), `/api/customers/company-links` (read: `customers.companies.view`, write: `customers.companies.manage`) and the read-only `GET /api/customers/companies/{id}/links`. No new ACL feature.
- **New events.** `customers.company_link_type.{created,updated,deleted}` and `customers.company_link.{created,updated,deleted}`.
- **Behaviour change: deleting a company.** A company that still has relationships cannot be deleted: `DELETE /api/customers/companies` and undo of a company create answer with the existing dependents error, which now also lists the company's relationships. Remove the relationships first. Only data created with this feature is affected.
- **Corporate parent unchanged.** Relationships never read or write `parentCompanyId`; the company hierarchy stays the only source of the corporate parent.
- **Rollback.** Older versions do not read the new tables, but `customer_company_links` references companies with `on delete restrict`, so with the code rolled back a company that has a relationship row (removed ones included) cannot be deleted. Revert the migration, which drops both tables, or delete the rows of `customer_company_links` when rolling back.
