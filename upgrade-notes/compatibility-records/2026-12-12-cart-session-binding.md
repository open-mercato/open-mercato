---
kind: compatibility-record
---

## Cart session binding on unlock and conversion (2026-12-12)

PR #12389 deprecates calling `cartService.unlock` and `cartService.markConverted` (STABLE `cartService` DI signature, commands `cart.unlock` / `cart.markConverted`) without `checkoutSessionId`. The field stays optional for one minor release: an omitted id keeps the previous behaviour and logs `cart.session_binding.missing`. It becomes required, and an omitted id the uniform `404`, no earlier than 0.13.0, in its own PR. A present id is enforced from this release. See the [upgrade note](../unreleased/2026-12-12-cart-lock-contract.md) and the cart spec §16a "Staged transition for the session binding" (`.ai/specs/2026-08-14-cart-module.md`).
