# Execution plan: frontend module page generateMetadata (#12484)

Issue: https://github.com/open-mercato/open-mercato/issues/12484

## Goal

A public frontend module page that exports `generateMetadata` gets its dynamic document metadata applied by the frontend catch-all, without leaking metadata of protected pages.

## Scope

- CLI generator: emit an optional lazy `loadMetadata` on a frontend route manifest entry only when the page module exports `generateMetadata` (AST detection, frontend only).
- `@open-mercato/shared` registry: add optional `loadMetadata?` to `FrontendRouteManifestEntry` (additive).
- `apps/mercato` frontend catch-all `generateMetadata`: for a matched, unprotected route, call the page's `generateMetadata({ params, searchParams }, parent)` and merge it over the static title. Mirror into the create-app template (`yarn template:sync:fix`).
- Docs: routes-and-pages frontend section.

## Non-goals

- Backend catch-all metadata (backend pages keep static titles).
- Running the auth/RBAC gate inside `generateMetadata`.
- Changing manifest shards or metadata-only manifests.

## Decision: protected routes

Skip page `generateMetadata` for any guarded route (`requireAuth`, `requireCustomerAuth`, `requireRoles`, `requireFeatures`, `requireCustomerFeatures`). Next.js resolves metadata independently of the page render, where the auth gate runs; duplicating the gate (staff RBAC, portal org binding, middleware) in metadata would double the work and risk drift. Protected pages are not crawled, so static titles are sufficient there.

## Risks

- Generated-file contract: additive optional field only; pages without `generateMetadata` emit byte-identical entries.
- Page `generateMetadata` errors propagate like native Next.js metadata errors.

## Progress

PR: #13297

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Generator and manifest contract

- [x] 1.1 Add optional loadMetadata to FrontendRouteManifestEntry and emit it from the generator with tests — 8a57c611ec
- [x] 1.2 Track generateMetadata presence in the dev watcher page fingerprint — df2f1972c3

### Phase 2: Catch-all and template

- [x] 2.1 Call page generateMetadata in the frontend catch-all for unprotected routes, mirror template, add tests — 6816cbe4fc
- [x] 2.2 Document dynamic frontend page metadata — 67488196b0
- [x] 2.3 Add integration coverage for the example blog page title — 9204b2a42d
