---
pr: 14589
---

## Active filter chips show option labels (#14589)

No database migration and no action needed.

- **`FilterBar` / `DataTable` (`@open-mercato/ui`).** The chip of an active `combobox` or `tags` filter now shows the label from the filter's `options`, and the chip of any filter with `loadOptions` shows the label the loader returned in this session, instead of the raw value. `formatValue` still wins when it is set, and is still needed for values restored from a URL or saved view before the options were loaded.
- UI tests that select such a chip by its raw value need the label instead.
