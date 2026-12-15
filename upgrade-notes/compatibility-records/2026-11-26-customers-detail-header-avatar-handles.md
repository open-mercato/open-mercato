---
pr: 10736
spec: .ai/specs/2026-09-28-customers-detail-header-avatar-handles.md
---

## Customers detail header avatar handles (2026-11-26)

The additive component handles `section:customers.companies.detailHeader.avatar` and
`section:customers.people.detailHeader.avatar` are FROZEN replacement surfaces.
Their props retain `data: CompanyOverview` / `PersonOverview` and
`displayName: string`. Required props and the meaning of the loaded overview must
not be removed or narrowed; optional props may be added.

The public constants, props types, and host components are exported from
`@open-mercato/core/modules/customers/components/detail/DetailHeaderAvatar`.
Without an override, the company header keeps its monochrome `xl` building icon
and the person header keeps its monochrome `lg` initials avatar.

Existing apps require no migration. New overrides use the existing component
registry replacement, wrapper, and feature-gating contracts.
