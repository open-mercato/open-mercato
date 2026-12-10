# Preserve CSV fields containing semicolons

## Goal

Keep semicolons in exported text fields so compatible spreadsheet imports retain field boundaries.

## Scope

Use the existing shared CSV escaping path for headers and values. Protect spreadsheet text when an importer chooses the regional separator. Preserve the comma-delimited format, ordinary text, and numeric rendering.

## Non-goals

CSV import, new export options, and dependency updates are outside scope.

## Implementation Plan

1. Add focused regression cases for CSV cell and file output.
2. Quote semicolons in the existing CSV escaper.
3. Run targeted verification and the ordered repository validation gate.

## Risks

The exporter is shared by server and browser callers. Keep the change limited to standard CSV quoting and verify the existing consumers.

## Progress

PR: #11951

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: CSV export

- [x] 1.1 Add CSV quoting regression cases — 87564e5823
- [x] 1.2 Quote semicolons in exported cells — 9ab36f2f25
- [x] 1.3 Run repository validation — 7a6b397324
