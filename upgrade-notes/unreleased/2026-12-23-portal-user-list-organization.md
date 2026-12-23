---
issue: 13889
---

## The portal user list checks the permission in the selected organization (#13889)

No database migration.

`GET /api/customer_accounts/admin/users` now needs `customer_accounts.view` in the organization that is selected, not only in the home organization of the caller. Without it the answer is `403`. With "All organizations" selected the list shows only the organizations where the caller has the permission. An unknown or inaccessible organization in the cookie answers `400`. Before, the organization filter was dropped in that case.

If staff should see portal users of more organizations, add those organizations to a role with `customer_accounts.view`.
