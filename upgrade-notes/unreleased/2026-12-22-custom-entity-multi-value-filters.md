---
pr: 10638
---

## Multi-value filters on custom entities (#10638)

Custom-entity filters now match arrays by element when a field is stored under its bare key. This affects `eq`, `in` and `overlap` on `cf:` keys, including `cf_<key>=` and `cf_<key>In=` on the custom-entity records API. `ne` and non-empty `nin` exclude records containing a matching value.

Unset fields and empty `nin` keep their existing behavior. No database migration or operator action is required.
