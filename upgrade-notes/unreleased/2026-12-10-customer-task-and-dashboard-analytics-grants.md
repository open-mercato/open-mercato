---
pr: 11279
---

## Customer task and dashboard analytics grants (#11192)

Existing custom roles, user ACLs and API keys can continue using their stored
`customers.view` and `catalog.view` grants on the four reads below. This
deprecated bridge covers the 0.12.x line (`earliest-removal=0.13.0`).
Migrate each principal before 0.13.0, according to the records it should
be able to read. Every grant in a table cell is required.

| Read surface | Legacy grants accepted | Declared grants to migrate to |
| --- | --- | --- |
| `GET /api/customers/todos` | `customers.view` | `customers.interactions.view` |
| `customers:entities` analytics, single or batch | `analytics.view`, `customers.view` | `analytics.view`, `customers.people.view`, `customers.companies.view` |
| `catalog:products` analytics, single or batch | `analytics.view`, `catalog.view` | `analytics.view`, `catalog.products.view` |
| Customer Growth widget visibility | `analytics.view`, `customers.people.view`, `customers.view` | `analytics.view`, `customers.people.view`, `customers.companies.view` |

Canonical interaction reads require `customers.interactions.view`. Grant it
only where reading CRM interactions is intended. The customer analytics source
includes people and companies. The catalog source reads products.

For module authors, route method metadata accepts optional `legacyRequireFeatures`,
analytics entities accept `legacyRequiredFeatures`, and dashboard widget metadata
accepts `legacyFeatures`. Each field lists alternative all-of sets for that
surface. Keep the declared grants in the primary field and remove the deprecated
alternative when its migration window closes.
