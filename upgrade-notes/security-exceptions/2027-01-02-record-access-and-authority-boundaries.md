---
pr: 15228
surface: "Portal event stream delivery (FROZEN §5), workflow definition, encryption map, custom entity, login token, raw storage, portal warranty claim, public form submission and sales payment routes (STABLE §7), search_get tool output"
classification: FROZEN, STABLE
waiver_by: pending
spec: .ai/specs/2027-01-02-record-access-and-authority-boundaries.md
---

## Record access and authority boundaries (2027-01-02, #15228)

**Acknowledgment by a named core-team member is pending.** It must be given as that member's own comment or review on the pull request.

The change narrows who receives data or may use a power on these surfaces. The former behavior is the access that the rule removes, so a bridge, flag or opt-in that kept it would keep that access open for the whole deprecation period.

| Surface | Before | Now |
| --- | --- | --- |
| Portal stream, events with `portalBroadcast` | An event without a recipient reached every customer of the organization | It is delivered only when it names recipients or declares `portalAudience: 'organization'` |
| `customer_accounts.role.updated` | Sent to the portal | Server subscribers only. The ID and the payload are unchanged |
| Workflow publish, customize, reset, delete, disable and create | The permission for the action was enough | When the action changes which workflow runs, it follows the author and grant rule of editing |
| `POST /api/entities/encryption` | Accepted any entity and any hash column | Refuses audit tables and undeclared hash columns |
| Custom entity `accessRestricted` | Any definition manager could lower it | Needs the `manage` permission for the records of that entity |
| `POST /api/auth/login-tokens` | Any user in scope except super administrators | Only users the caller may manage |
| `/api/storage-providers/**` object routes | Any object in the storage scope | Objects of attachments are refused or omitted, and public links to them stop working |
| Attachment routes, files on staff records and customer interactions | Needed the module permission | Follow the visibility of the record |
| Portal warranty claims | Dates stated by the customer set the entitlement | The order line sets it. Stated dates are kept as a note |
| Sales payments and orders | The currency was compared only when the request named the order | Compared on every write |
| Public form submissions, save and upload | The invitation was checked when the submission started | It is checked on every save, upload and submit |
| `search_get` | The record without the excluded fields | The fields declared as `searchable` or `returnable` |

Event IDs, route URLs and methods, DI keys, ACL feature IDs, tables and columns are unchanged. The only migration adds an index. Refusals use the existing status codes. Deprecation steps 4 and 5 are met by the [upgrade note](../unreleased/2027-01-02-record-access-and-authority-boundaries.md) and the [specification](../../.ai/specs/2027-01-02-record-access-and-authority-boundaries.md#migration--backward-compatibility).
