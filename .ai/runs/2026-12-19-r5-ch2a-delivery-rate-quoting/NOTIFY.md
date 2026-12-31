# Notify — 2026-12-19-r5-ch2a-delivery-rate-quoting

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T17:40:00Z — run started
- Brief: CH2a — GET /api/checkout/sessions/current/delivery-options returns carrier rates or the store flat rate (wave-7 pack part CH2a).
- External skill URLs: none
- Owner decisions applied: D-CH2a-1 A, D-CH2a-2 A, D-CH2a-3 A, RL-9 declare @open-mercato/cache.

## 2026-12-19T17:51:19Z — checkpoint 1
- Steps 1.1–1.5 (f9e717a67b..1c9863513a): spec text, ecommerce settings.shipping, wms lookup service, checkout plumbing, address mapping.
- All targeted checks pass. Decision: the shipping tax-rate range message is a new ecommerce key (`ecommerce.validation.shippingTaxRateInvalid`, 5 locales, mirrored into core compat locales); the flat-rate amount reuses the shared decimal codes (`invalidDecimal`, `decimalMustBeNonNegative`) as `moneyInputSchema` does.

- 2026-12-19T19:40:24Z — Final gate: validation.commands pass except pre-existing environment failures (create-mercato-app bwrap sandbox, app api-dispatcher mock, cli locale copy under pl_PL); build:app needed the 16 GB heap. Decision: checkout §21 entry renumbered to v2.4.19 (SA3 took v2.4.18). Playwright TC-CHKT-057 left to CI.

- 2026-12-19T19:44:46Z — Run end: review M1/N1 fixed (4a205bc834), re-review clean; PR marked ready. https://github.com/open-mercato/open-mercato/pull/13341
