# QA Screenshots — PR #13371 (#5683)

Head SHA verified: `7d3c9df271c363fde4b9dc4dd4e235cc64ee63aa`

Headless Playwright verification across `en` (`1280x800` desktop and `390x844` mobile) and `pl` (`1280x800` desktop).
Note: `message-detail` API payload was route-stubbed because the shared local DB lacks the `messages` table; `sales/*` pages loaded directly against the local Next.js dev server (`sales` list queries show empty/load-error toasts due to unmigrated local DB). Real backend coverage executes in CI ephemeral integration shards (`TC-MSG-PRIORITY-LOCALE-001`, `TC-MSG-002`, `TC-SALES-5683-heading-names`).
