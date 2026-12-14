---
pr: 11868
spec: .ai/specs/2026-10-22-crm-company-relationship-types.md
---

## CRM company types (#7700)

Run `yarn db:migrate`. The customers migration adds the table `customer_company_relationship_types`, one row per company and type, with a foreign key to `customer_entities` that cascades on delete. Existing companies start with no types. Spec: `.ai/specs/2026-10-22-crm-company-relationship-types.md`.

- **API.** The companies API accepts an optional `relationshipType: string[]` on create and update.
  - Omitting it leaves types unchanged and `[]` clears them. `null` or more than 32 types return the standard validation 400, whose `details` entry has the path `relationshipType`. A type that is not in the company's "Company types" dictionary (its organization or an ancestor) returns 400 with `fieldErrors.relationshipType`.
  - Values are stored as lowercase tokens. A type already assigned to a company stays accepted after its dictionary entry is deleted, so saves keep working until it is removed.
  - List items gain `relationship_type: string[]` and the company detail gains `company.relationshipType`.
  - Advanced filters accept the field `relationship_type` with `has_any_of`, `has_all_of`, `has_none_of` and `is_empty`. Other operators return 400. Each rule is resolved to company IDs (for `has_none_of` and `is_empty`, the companies it excludes), and a filter whose rules together resolve to more than 20,000 IDs returns 400.
- **Dictionary.** New built-in dictionary kind `company_relationship_types` (stored kind `company_relationship_type`), shown as "Company types" in the customers settings.
  - Its `GET` returns entries from the selected organization and its ancestors only.
  - Changing an entry's value to a different token is rejected with 400 (`fieldErrors.value`); a change of letter case only, labels, colors and icons stay editable.
  - The route kind contains underscores, which custom dictionary kinds never accept, so it cannot collide with any existing custom dictionary. A custom dictionary a tenant already created at a kebab-case slug such as `company-relationship-types` or `relationship-types` keeps its URL, entries, kind settings, tag-dialog category and assignments unchanged.
- **Defaults.** New tenants get six default types: customer account, partner, reseller, supplier, competitor, investor. Existing organizations get them through the upgrade action `customers.seed-company-relationship-types`. The action writes the defaults at the top-most organization of the organization's hierarchy, so child organizations inherit them. It does nothing when the organization or an ancestor already has a "Company types" dictionary, and it never refills a dictionary emptied afterwards. As with every inherited customers dictionary, a child organization that keeps its own list also sees an ancestor's entries once that ancestor is seeded.
- **Companies list.** Profile fields are now also hydrated for companies of child organizations that the list returns when a parent organization is selected.

To roll back, redeploy the previous version and keep the migration; older versions ignore the new table. In a rolled-back version, deleting a company removes its types through the cascade, and undoing that delete does not restore them.
