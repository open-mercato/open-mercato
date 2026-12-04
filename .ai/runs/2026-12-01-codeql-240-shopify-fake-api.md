# Match Shopify QA requests by hostname

Source doc: .ai/specs/2026-10-06-shopify-import.md

## Goal

Match Shopify requests in the opt-in QA fixture by their parsed hostname and route by pathname for CodeQL alert 240.

## Scope

Change the request classification in the fake Shopify Admin API and add focused tests. Keep the production Shopify client, credentials, fixture payloads, and deployment settings outside this change.

## Implementation Plan

### Phase 1: Update fixture routing

1.1 Parse and match the request hostname. Cover Shopify OAuth and GraphQL fixture requests and delegation to the supplied fetch function.

### Phase 2: Verify the change

2.1 Run the configured validation gate and obtain independent review. Run the Shopify unit tests and the applicable fake Admin API integration coverage.

## Risks

The fixture serves import integration tests. Keep request input forms and supported Shopify API versions working, and verify non-Shopify requests still reach the supplied fetch function.

## Progress

PR: #11393

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Update fixture routing

- [x] 1.1 Parse and match the request hostname — b98897996280ff71e42a9f85aeeab317f2e27bfd

### Phase 2: Verify the change

- [ ] 2.1 Run the configured validation gate and obtain independent review
