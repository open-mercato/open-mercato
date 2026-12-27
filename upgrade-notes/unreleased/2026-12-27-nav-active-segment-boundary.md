---
pr: 14588
---

## Navigation matches whole path segments (#14588)

No database migration and no action needed for most apps.

- **Sidebar and portal navigation (`@open-mercato/ui`).** `AppShell`, `CollapsibleNavSection`, `SectionNav` and `PortalShell` mark an item as active only for its own page and pages below it. `/backend/orders` is no longer marked on `/backend/orders-archive`, unless the longer segment is the same page with a `-v<N>` suffix (`/backend/customers/people-v2/<id>` still marks People).
- **Settings and profile path prefixes.** The same rule applies to `settingsPathPrefixes` and `profilePathPrefixes`. A main-sidebar item whose path only shares text with a settings prefix (`/backend/orders-archive` next to a settings page at `/backend/orders/rules`) was hidden from the main sidebar and opened the settings sidebar; it now stays in the main one.
- **Check only if** an app relied on a text prefix that is not a whole segment, for example a detail page at `/backend/order-details/<id>` lighting up `/backend/order`. Move such a page below the item's path.
