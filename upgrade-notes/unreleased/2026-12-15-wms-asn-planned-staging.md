---
pr: 12647
spec: .ai/specs/2026-04-15-wms-phase-2-inbound-putaway.md
---

## WMS validates planned staging locations before receiving

ASN creation and receiving-line creation or updates now validate any newly assigned staging location. Use a staging or dock location in the ASN warehouse. An inactive staging location can still be planned for a future receipt. Clear incompatible line locations before moving an ASN to a different warehouse.
