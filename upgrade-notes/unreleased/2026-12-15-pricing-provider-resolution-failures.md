---
pr: 11266
---

## Pricing provider failures reach the existing error handlers (#11101)

No database migration.

Storefront requests that need pricing require the registered `catalogPricingService`. If the registration is missing or the service fails to initialize, those requests return the existing generic error. Catalog price writes likewise surface initialization errors from a registered `taxCalculationService`. Catalog installations without Sales still support numeric tax rates and return the existing validation error for a selected tax class.
