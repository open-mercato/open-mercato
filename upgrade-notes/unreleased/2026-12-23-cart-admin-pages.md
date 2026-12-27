---
pr: 14191
spec: 2026-08-14-cart-module
---

## Admin cart pages: list and detail with Re-price (#14191)

The `cart` module gains two backend pages on top of the admin cart API from #13020:

| Page | Feature | What it shows |
|---|---|---|
| `/backend/cart/carts` | `cart.carts.view` | Baskets of the caller's organizations, with filters for status, channel, customer, requires approval, awaiting approval and last activity. A Kind filter (baskets or proposals) appears only with `cart.proposals.view`. |
| `/backend/cart/carts/[id]` | `cart.carts.view` | One cart: its lines, warnings, approval and merge history. The Re-price action appears only with `cart.carts.manage`, and never on a proposal. |

The approval column of the list shows "Awaiting approval", "Approval required" or a neutral "Approval decided" badge. The decided status itself (approved, rejected, expired, withdrawn) is shown on the detail page only; the list API is unchanged.

No migration, no new API route and no new ACL feature.

**What to change:**

- **Navigation.** The list page sits in a new sidebar group, "Ecommerce" (`pageGroupKey: 'cart.admin.nav.group'`). Roles that hold `cart.carts.view` now see it. Other modules keep their own groups.
- **DataTable extension id.** The list uses `extensionTableId: 'cart.carts'`, so the additive `data-table:cart.carts:columns`, `:row-actions`, `:bulk-actions`, `:filters`, `:search-trailing`, `:toolbar`, `:header` and `:footer` spots are available to widgets. The detail page exposes no injection spot yet (#8421).
- **Translations.** Apps that override cart locale files should add the new `cart.admin.*` keys; missing ones fall back to English.
