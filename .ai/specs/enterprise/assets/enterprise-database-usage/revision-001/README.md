# Database Usage prototype

Open [index.html](index.html) in a browser. It works as a local file and keeps simulated state in memory.

## Context

- Requirements and story IDs come from [Enterprise Database Usage](../../../2026-11-30-enterprise-database-usage.md) and the supplied treemap screenshot. No synthetic-user panel was supplied.
- Start in System settings as an installation operator. Switch from Disk size to Estimated records, filter to a module or search, and select a relation to inspect storage and available policy. Return to the same view by closing the drawer.
- US-1 maps to the ranking controls and treemap/table. US-2 maps to the module drill-down and entity drawer. US-3 maps to access and action logs and the two session entities. US-4 maps to the Demo state menu and Refresh.
- [ASSUMPTION] Policy details are advisory in the proposed first release. The access rotation window illustrates current code defaults. The portal schedule state illustrates missing provider metadata. No new action-log or staff-session cleanup policy is implied.
- [ASSUMPTION] A custom Warehouse module and all displayed measurements are fictional. The fixture includes unknown and zero estimates. Actual ownership and discovery are backend responsibilities. The prototype's Refresh transitions to a fresh fixture locally.

## Verification

Static review passed for offline dependencies, local destinations, valid JavaScript, responsive structure and synthetic fixtures. Chromium browser checks used the configured Playwright provider and closed all isolated sessions.

| Check | Observed result | Evidence |
| --- | --- | --- |
| Initial view and ranking | Disk size opens first. Action logs lead by size. | [Disk-size view](evidence/01-disk-size.png) |
| Metric, module, text and view controls | Estimated records moves Order lines to the top. Filtering Audit logs makes Access logs first. Table mode retains filters. Empty, unknown and zero values are distinguishable. | [Estimated-records view](evidence/02-estimated-records.png) |
| Policy inspection | Access logs show the existing rotation windows. Action logs and staff sessions show unavailable policy. Portal sessions show expired-session cleanup. Escape and Close restore focus. | [Access-log rotation](evidence/03-access-log-rotation.png) |
| Error and recovery | Stale and partial statuses remain visible. Empty and denied states hide the table. Refresh recovers from unavailable via a loading state. | [Unavailable state](evidence/05-unavailable.png) |
| Navigation and responsive layout | Keyboard activation, focus ring, back/forward, unknown URL recovery and Reset work. At 390px the dark-mode drawer fits and the page has no horizontal overflow outside the table container. | [Mobile retention drawer](evidence/04-mobile-retention.png) |

Current-app capture was unavailable because the isolated test runner could not start without a Yarn install state. Browser results above cover the simulation.
