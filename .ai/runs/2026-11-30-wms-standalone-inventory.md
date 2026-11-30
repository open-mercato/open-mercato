# Standalone WMS inventory

Source doc: .ai/specs/2026-11-30-wms-standalone-inventory.md

## Goal

Run warehouse inventory with Catalog and the platform kernel. Make Sales fulfillment an optional WMS integration, and support that integration when Customers is absent.

## Scope

WMS inventory and vendor lookup, Sales customer lookups and snapshots, the optional Sales–WMS module, existing-app compatibility, standalone configurations, and regression coverage.

## Implementation Plan

1. Document the supported configurations and compatibility of fulfillment contracts.
2. Extract Sales integration behavior and make WMS vendor lookup optional.
3. Make the Customers-dependent paths in Sales optional and declare direct consumers' requirements.
4. Wire application configurations and exercise the standalone and integrated paths.
5. Run the configured gate, review the combined diff, and update the single PR.

## Risks

Existing warehouse assignments, order events, route authorization, Sales document snapshot behavior, migration ownership, and generated starter configuration must remain compatible. Verify initialization and API behavior in disposable environments.

## Progress

PR: #11280

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Contract and design

- [x] 1.1 Record supported configurations and compatibility — f168583034

### Phase 2: Runtime boundaries

- [x] 2.1 Extract the optional Sales fulfillment integration and Customers vendor lookups — e3b430c63c
- [x] 2.2 Make Sales work without Customers — e3b430c63c

### Phase 3: Adoption and verification

- [ ] 3.1 Wire app configurations and prove all supported combinations
- [ ] 3.2 Pass the validation gate and review the PR
