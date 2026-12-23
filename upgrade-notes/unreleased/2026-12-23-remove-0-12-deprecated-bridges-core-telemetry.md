---
pr: 14129
---

## Removed past-due and 0.12.0-eligible deprecated bridges in `@open-mercato/core` and `@open-mercato/telemetry` (#14129)

No database migration.

The following compatibility bridges — all deprecated in `v0.11.0` or earlier with `earliest-removal <= 0.12.0` — have been removed. Update any downstream imports or call sites to the replacements listed below:

| Removed surface | Original earliest-removal | Replacement |
| --- | --- | --- |
| `@open-mercato/core/modules/customers/components/detail/assignableStaff` (entire re-export shim file) | `0.7.0` | Import `fetchAssignableStaffMembersPage`, `fetchAssignableStaffMembers`, `mapAssignableStaffToFilterOptions`, `ensureCurrentUserFilterOption`, `AssignableStaffMember`, and `AssignableStaffMembersPage` from `@open-mercato/core/modules/customers/lib/assignableStaff`. |
| `loadSidebarPreference` (`@open-mercato/core/modules/auth/services/sidebarPreferencesService`) | `0.9.0` | Use `findSidebarPreference` and handle `null` (or `(await findSidebarPreference(em, scope)) ?? normalizeSidebarSettings(null)` if default settings are explicitly required). |
| `DEAL_STATUS_LOSE` (`@open-mercato/core/modules/customers/lib/dealStatus`) | `0.9.0` | Use `DEAL_STATUS_LOST` for writes. Legacy `'loose'` database rows continue to match through `isLostDealStatus` / `DEFAULT_DEAL_STATUS_VOCABULARY`. |
| `assembleRfc2822` (`@open-mercato/core/modules/communication_channels/lib/email-mime`) | `0.11.0` | Use the async `composeEmailMessage` (`AssembleRfc2822Input` remains exported because `ComposeEmailMessageInput` extends it). |
| `parseAmountUnits`, `formatAmountUnits`, `CaptureAmounts`, `resolveCaptureAmounts`, `assertCaptureWithinRemaining`, `reserveCaptureAmount`, `settleCapturedAmount`, `releaseCaptureAmount` (`@open-mercato/core/modules/payment_gateways/lib/capture-ledger`) | `0.11.0` | Use the exact-decimal equivalents: `parseDecimal` / `decimalToString` (`@open-mercato/shared/lib/decimal`), `ExactCaptureAmounts`, `resolveCaptureAmountsExact`, `assertCaptureWithinRemainingExact`, `reserveCaptureAmountExact`, `settleCapturedAmountExact`, and `releaseCaptureAmountExact`. |
| `applyDecryptedFields` (`@open-mercato/core/modules/customers/api/interactions/decryptedFields`) | `0.12.0` | Use `createDecryptedFieldsOverlay(fieldsByOrganization)`. |
| `runSyncSchema`, `RunSyncInput` (`@open-mercato/core/modules/data_sync/data/validators`) | `0.12.0` | Use `runSyncRequestSchema` and `RunSyncRequestInput` (leaving `batchSize` optional so adapter defaults apply when omitted). |
| `backfillDealLossReasonDictionary`, `BackfillDealLossReasonDictionaryResult` (`@open-mercato/core/modules/sales/lib/dictionaries`) | `0.12.0` | Import both from `@open-mercato/core/modules/customers/lib/dealLossReasons`. |
| `SanitizeSqlOptions.collapseInLists` (`@open-mercato/telemetry/provider/sanitize-sql`) | `0.12.0` | Use `SanitizeSqlOptions.collapseLists` (which collapses `IN (...)`, `ARRAY[...]`, and multi-row `VALUES` lists). |

**Action for downstream module authors:** Replace all imports and options listed in the table above before upgrading to `0.12.0`. No runtime data migration is required.
