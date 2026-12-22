---
pr: 12743
---

## Customer groups: credit-account admin API and credit features (#12743)

Three new ACL features control the staff credit-account routes:

- `customer_groups.credit.view`: list and read credit accounts and their ledger.
- `customer_groups.credit.manage`: provision accounts and change the credit limit and hold. Depends on `credit.view`.
- `customer_groups.credit.adjust`: post credit adjustments. Depends on `credit.view`. No route uses it yet.

The default `employee` role gets `customer_groups.credit.view`; `superadmin` and `admin` already hold `customer_groups.*`. Since #12151, `yarn mercato db migrate` grants the new default role features once to existing tenants, unless `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`. Tenants that opted out run `yarn mercato auth sync-role-acls` after upgrading.

New staff routes:

- `GET /api/customer_groups/customer-groups/credit-accounts` lists accounts (or reads one with `?id=`). Rows carry `creditLimit`, `exposure` and `available` as `MoneyInput` objects.
- `POST /api/customer_groups/customer-groups/credit-accounts` provisions an account for a customer of the selected organization.
- `PUT /api/customer_groups/customer-groups/credit-accounts` changes the limit and hold through the audited, undoable command `customer_groups.credit_account.update`, with optimistic locking.
- `GET /api/customer_groups/customer-groups/credit-accounts/:id/ledger` reads the ledger, newest first.

Deployment requirement: `POST` resolves the limit currency through the `currencies` module. The currency must exist and be active in the organization with 2 decimal places; otherwise the route answers `400 credit_currency_unsupported`. Deployments without the `currencies` module cannot provision credit accounts.
