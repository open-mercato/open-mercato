# Compatible regional CSV export

## TLDR

Keep default comma CSV exports and existing formula neutralization. Add an explicit semicolon CSV option to the shared serializer and audit-log export menu/API for spreadsheet installations using that list separator.

## Overview and problem statement

Source #11951 (3dda0c1840fe73574b1b3968ff28a0e906664a88) correctly quotes semicolons but cannot make a comma table open with semicolon field boundaries. Main's #12769 now neutralizes formula prefixes after regional separators; reverting to the older source neutralizer would regress security. The historical source has no linked issue; its stated security source is GHSA-2mrw-6pr3-c2p6. That advisory's spreadsheet execution was theoretical, not a desktop Excel result.

## Proposed solution and architecture

The shared serializer accepts optional CSV-only delimiter/BOM settings. The default continues to join with commas, without BOM. Semicolon cells are quoted in all CSV modes. Existing neutralization, escaping, header disambiguation, values and non-CSV formats remain intact.

The audit-log route validates a new optional `csvDelimiter=comma|semicolon` query parameter; unknown or repeated values return 400. Semicolon selects `;` and a UTF-8 BOM so regional spreadsheets recognize Unicode. It retains existing authorization, organization/tenant scope, filters, redaction, 1000-record limit and download filename. The existing DataTable export-menu sections expose two localized choices, with the current undoable-only filter. This is a server export, not just the visible page. The menu states the limit and required regional setting.

## Data models

No entity, database, seed, migration or persisted preference changes.

## API contracts

- `serializeExport(prepared, format, options?: CsvExportOptions)`; options have `delimiter?: ',' | ';'` and `utf8Bom?: boolean`. Existing two-argument calls remain valid. Options only affect CSV.
- `GET /api/audit_logs/audit-logs/actions/export`: omitted or `csvDelimiter=comma` retains comma output. `csvDelimiter=semicolon` returns BOM-prefixed semicolon CSV. Invalid/repeated values return 400. Content type and attachment filename remain stable.
- AuditLogsActions receives an optional exporter prop; existing hosts remain unchanged.

## Migration & Backward Compatibility

All additions are opt-in. No endpoint, type member, event, DI key, ACL or import is removed or renamed. The source's quoting addition changes encoded bytes for semicolon cells but preserves their decoded values. Preserve current main's intentional neutralization of dangerous prefixes even when the older source's ordinary-value assertions expected those prefixes unchanged. No deprecation or migration is needed. Default comma files require a comma-aware import when a spreadsheet's regional list separator differs; semicolon mode is intended for installations already configured with semicolons. Do not promise universal Excel autodetection or desktop execution evidence.

## Validation and integration coverage

Unit coverage: default/exact comma bytes, opt-in delimiter/BOM, headers, quote doubling, line breaks, Unicode, formula-leading text, negative numbers, structured values, unchanged non-CSV output; route query validation and retained scope/filter behavior. Preserve source WMS caller regression within current formula policy.

Integration: existing TC-AUD-007 baseline export/filters, plus TC-AUD-CSV-REGIONAL for real auditable fixtures, default and semicolon downloads, English/Polish menu labels, Unicode/quotes/CR/LF/formula payloads, anonymous refusal, explicit restricted role/self-only scope and cleanup. Three real headless native app/API/browser QA rounds must retain screenshots and PR evidence; unit/static/collection results never count as live QA.

## Risks & impact review

| Risk | Severity | Mitigation | Residual risk |
|---|---|---|---|
| Incorrect regional separator splits fields | Medium | Explicit opt-in; known comma/semicolon parser round trips and real export download | Desktop Excel-specific behavior needs actual Excel evidence |
| Formula protection regresses while carrying old source | High | Retain #12769 neutralizer and all current tests | Existing neutralization intentionally changes dangerous text |
| Export leaks another actor/organization | High | Existing scoped route unchanged; restricted-role live negative controls | Existing route security remains governed by its own scope tests |
| Large export surprises users | Low | Existing 1000 cap and clear translated menu description | Export is limited rather than streaming every record |

## Frontend boundary

The existing client page owns only a small memoized export-menu configuration; the server does serialization. AuditLogsActions remains an existing client table. No providers, large libraries, new bundle islands, custom design-system components or client-side data serialization are added. Hydration/menu/download behavior is verified through the native browser.

## Final compliance report

Implemented and verified at `943a6d50aef090135122cf94fa34f96940a5291e`: 133 scoped unit tests, strict shared/API/UI/integration types, changed-file lint, native package/app compilation, three substantive source/autofix passes and three actual native headless API/browser rounds (each 4/4, zero skips or flaky). Screenshots and results are published on #12976. Default comma contracts, formula protection and header disambiguation remain; no new dependencies or database effects. All new visible copy is localized in the five existing module locales. No desktop Excel execution or native self-approval is claimed; human QA remains requested. Native execution used pinned main50a0; fresh main9fc524a3 export-audit instrumentation is retained by a clean read-only merge preview, with the combined main left to hosted CI. Services were stopped through native ownership-aware teardown.

## Changelog

- 2026-12-17: Recorded source-grounded additive regional export contract and verification gates.

- 2026-12-17: Completed implementation and three actual native QA rounds: [1](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808190771), [2](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808252476), [3](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808257008); final [source review](https://github.com/open-mercato/open-mercato/pull/12976#pullrequestreview-6392753859).
