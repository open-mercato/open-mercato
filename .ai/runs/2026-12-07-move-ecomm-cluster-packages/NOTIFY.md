# Notify — 2026-12-07-move-ecomm-cluster-packages

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-07T12:36:24Z — run started
- Brief: move cart, promotions, ecommerce, customer_groups, availability and assisted_selling out of core into six workspace packages, one PR, move-only.
- External skill URLs: none
- Decision: trial run on the fork `adeptofvoltron/open-mercato`; branch pushed to the `fork` remote; no upstream PR, comments or labels.
- Decision: temporary `@open-mercato/core` dependency for the new packages (pkarw), move first and decouple later, `assisted_selling` moves.
