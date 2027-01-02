---
pr: 14871
---

## CRM staff roles use their own role types (#14773)

**Behaviour change (`customers`).** The staff "Roles" on a company or person now offer and accept entries of the `customer_role_type` dictionary (`sales_owner`, `service_owner`, `account_manager` by default). Before, they used the contact roles (`person_company_role`, for example `decision_maker`), which describe what a person does at a company.

**Action:** run the upgrade action `customers.seed-staff-role-types` once from each organization that manages its own role types.

- **What the action does.** It adds the three defaults when neither the organization nor an ancestor has staff role types, and copies every contact role the organization owns that staff assignments already use. It never changes existing entries. It needs the optional `upgrade_actions` module enabled in the app and `UPGRADE_ACTIONS_ENABLED`; without them, add the entries in Settings → Customers → Staff role types.
- **Role types nobody uses yet.** Staff role types that were added to the contact dictionary but never assigned are not copied. Add them in Settings → Customers → Staff role types.
- **Existing assignments** are not modified. They stay visible, keep their contact role label, and can be reassigned or removed, with or without the upgrade action.
- **API clients.** `POST /api/customers/companies/{id}/roles` and `POST /api/customers/people/{id}/roles` answer `400` for a `roleType` that is only a contact role. The new dictionary is served at `/api/customers/dictionaries/customer-role-types`. The route kind and the stored kind `customer_role_type` are reserved and hidden from tag-category dialogs.
