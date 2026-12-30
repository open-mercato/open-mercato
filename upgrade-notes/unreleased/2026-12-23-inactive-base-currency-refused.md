---
issue: 9830
---

## An inactive currency can no longer be made the base currency (#9830)

`POST /api/currencies/currencies` with `isBase: true` and `isActive: false`, and
`PUT /api/currencies/currencies` with `isBase: true` on a currency that is already inactive, now
answer `400`. Before, both saved an organization base currency that was missing from the currency
pickers.

Send `isActive: true` together with `isBase: true`, or activate the currency first. Base currencies
that are already inactive are not changed. Turning off an active currency while making it the base
in one `PUT` still works and still logs the `[deprecated]` warning from 0.9.0.

Undoing a change of the base currency answers `409` when the previous base currency is inactive now.
Activate that currency first.
