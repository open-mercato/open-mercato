## Customers deal titles and dictionary auto-create follow related permissions

No database migration.

- `GET /api/customers/interactions`, `GET /api/customers/activities`, comment lists, and hydrated interaction payloads now return `dealTitle: null` and skip deal lookups unless the caller has `customers.deals.view`. Deal IDs stay on the records.
- Creating or updating a person still stores `jobTitle`, `status`, and `source` on the person. Those values are added to customer dictionaries only when the caller has `customers.settings.manage`, matching `POST /api/customers/dictionaries/[kind]`.
- Clients that displayed deal titles from interaction or activity lists must also grant `customers.deals.view`, or treat a null title as hidden. Integrations that relied on person writes to seed dictionary values must grant `customers.settings.manage` or create the dictionary entries explicitly.
