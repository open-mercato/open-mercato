---
pr: 13134
---

## Customer groups: Credit tab on customer pages (#13134)

New injection widget `customer_groups.injection.credit-panel`, registered as a tab on `detail:customers.person:tabs` and `detail:customers.company:tabs`. The widget requires `customer_groups.credit.view`; without it the tab is not shown.

- The tab lists the customer's credit accounts with limit, exposure, available credit and hold state, and a paged, read-only ledger. It warns when available credit is below zero and when the customer holds prepaid credit (available above the limit), and states that payments are not settled automatically.
- `customer_groups.credit.manage` adds Create credit account and Edit (limit and hold, through the audited `customer_groups.credit_account.update` command with optimistic locking). `customer_groups.credit.adjust` adds Adjust (a signed adjustment with a note, for example a received payment). The default `employee` role holds `credit.view` only and sees the tab read-only.
- On a person page that has a company, the tab links to the company's page, where B2B credit accounts are created; it offers no person-level account there.
- `customer_groups` now lists `customers` in `optionalRequires` (additive; no action needed). The person page's link to the company page renders only while the `customers` module is enabled; without it the notice text stays and the link is omitted.
- `GET /api/customer_groups/customer-groups/credit-accounts/:id/ledger` rows carry a new additive field `orderId` (uuid or `null`): the entry's `linkedOrderId`, otherwise `sourceId` when `sourceType` is `order`, otherwise the `linkedOrderId` of the reservation that `relatedEntryId` names. A release entry therefore points at its order. Existing fields are unchanged.
