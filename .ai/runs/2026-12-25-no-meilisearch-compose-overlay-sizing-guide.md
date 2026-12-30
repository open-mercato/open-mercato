# Execution Plan: Optional no-meilisearch Docker Compose overlay and deployment sizing guide

Subject issue: #14365
Engine: om-auto-create-pr (steps: 6, --loop: no)

## Goal

Add a backward-compatible optional `no-meilisearch` Docker Compose overlay (`starters/docker/compose.fullapp.no-meilisearch.yml` + root duplicate) and a topology-based deployment sizing guide (`apps/docs/docs/deployment/sizing.mdx`), while keeping default `compose.fullapp.yml` behavior 100% unchanged and making zero runtime TypeScript or env-var changes.

## Scope

- **Base Compose wiring (`starters/docker/compose.fullapp.yml` and root duplicate `docker-compose.fullapp.yml`):**
  - Keep `meilisearch` enabled by default with fail-closed `MEILISEARCH_MASTER_KEY` enforcement.
  - On `app` and `mcp` (the two services in `compose.fullapp.yml` that reference `meilisearch`), change `MEILISEARCH_HOST` to `${MEILISEARCH_HOST-http://mercato-meilisearch-${DEPLOY_ENV:-local}:7700}` so empty overrides work without breaking the default, while keeping `depends_on.meilisearch` mandatory (`condition: service_healthy`) in the base stack.
- **Optional `no-meilisearch` overlay (`starters/docker/compose.fullapp.no-meilisearch.yml` and root duplicate `docker-compose.fullapp.no-meilisearch.yml`):**
  - Assign `meilisearch` to an inactive profile (`meilisearch-disabled`) so it is omitted from active services, and relax `depends_on.meilisearch` (`required: false`) on `app` and `mcp` only inside the overlay.
  - Set `MEILISEARCH_HOST: ""`, `MEILISEARCH_API_KEY: ""`, and `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS: "${OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS:-true}"` on `app` and `mcp`.
  - Document `MEILISEARCH_MASTER_KEY` Compose parse-time interpolation handling clearly (the base file preserves fail-closed validation, so Compose evaluates `${MEILISEARCH_MASTER_KEY:?...}` before merging overlays; passing a non-empty placeholder such as `MEILISEARCH_MASTER_KEY=unused` satisfies YAML parsing while the overlay strips `MEILISEARCH_API_KEY` and omits `meilisearch`).
  - Register `docker-compose.fullapp.no-meilisearch.yml` in `scripts/__tests__/root-compose-backcompat.test.mjs` and add Compose rendering tests in `scripts/__tests__/fullapp-compose-no-meilisearch.test.mjs`.
- **Documentation:**
  - Update `starters/docker/README.md` with the new overlay in the matrix and usage instructions.
  - Add `apps/docs/docs/deployment/sizing.mdx` covering Minimal (4–8 GB RAM), Standard Production (8–32 GB RAM), and Scale-out / Enterprise (64–500+ GB RAM / multi-node) topologies, and link it in `apps/docs/sidebars.ts`.
  - Checked `packages/create-app/template/`: `starters/docker/` overlays (such as `compose.fullapp.traefik.yml`) are intentionally not mirrored into `packages/create-app/template/` per `packages/create-app/AGENTS.md` (known deferred drift).
- **Non-goals:**
  - No runtime TypeScript changes and no new `OM_RESOURCE_PROFILE` or other runtime env vars.
  - No breaking change to default `compose.fullapp.yml` (Meilisearch stays on by default).
  - No Redis container split inside `compose.fullapp.yml`.

## Implementation Plan

### Phase 1: Compose wiring, overlay, and regression tests

1. **1.1** Update `starters/docker/compose.fullapp.yml` and sync `docker-compose.fullapp.yml` for overridable `MEILISEARCH_HOST` and optional `depends_on.meilisearch` (`required: false`) on `app` and `mcp`.
2. **1.2** Add `starters/docker/compose.fullapp.no-meilisearch.yml` and root duplicate `docker-compose.fullapp.no-meilisearch.yml`.
3. **1.3** Register the new overlay in `scripts/__tests__/root-compose-backcompat.test.mjs` and add `scripts/__tests__/fullapp-compose-no-meilisearch.test.mjs` verifying default fail-closed behavior and overlay rendering.

### Phase 2: Documentation

4. **2.1** Document the `no-meilisearch` overlay and `MEILISEARCH_MASTER_KEY` interpolation note in `starters/docker/README.md`.
5. **2.2** Add `apps/docs/docs/deployment/sizing.mdx` covering Minimal, Standard, and Scale-out/Enterprise topologies and add it to `apps/docs/sidebars.ts`.

### Phase 3: Verification

6. **3.1** Run `docker compose config` verification on both default and overlay stacks (both `starters/docker/` and root duplicates), run Compose tests and Docusaurus docs build/tests, and complete the validation gate.

## Risks

- Docker Compose evaluates `${MEILISEARCH_MASTER_KEY:?...}` in `compose.fullapp.yml` before merging overlay files. Weakening the base file would break fail-closed protection and existing `scripts/__tests__/fullapp-compose-encryption.test.mjs` assertions, so we keep fail-closed validation intact and explicitly document passing a non-empty placeholder (e.g. `MEILISEARCH_MASTER_KEY=unused`) when using the `no-meilisearch` overlay.
- `compose.fullapp.yml` defines `app` and `mcp` (no separate `worker` service). Both `app` and `mcp` must have `depends_on.meilisearch.required: false` and cleared `MEILISEARCH_*` vars in the overlay so `docker compose config` and `docker compose up` succeed cleanly.

## Progress

PR: #14366

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Compose wiring, overlay, and regression tests

- [x] 1.1 Update base fullapp Compose files for overridable Meilisearch wiring — acafd258a9f
- [x] 1.2 Add optional no-meilisearch Compose overlay and root duplicate — e8a9ed6404d
- [x] 1.3 Add root parity entry and Compose config regression tests — f64c1c97107

### Phase 2: Documentation

- [x] 2.1 Document no-meilisearch overlay in starters/docker/README.md — 48304cbea4f
- [x] 2.2 Add deployment sizing guide and sidebar entry — b10b7c6175b
- [x] Post-review fix: use compose service hostname `redis` for `REDIS_URL` in `sizing.mdx` — 59c8f6a13e8
- [x] Post-review fix: restore mandatory `depends_on.meilisearch` in base compose files (relaxing it only in the overlay) with unhealthy-dependency probe tests, document existing-stack transition and volume retention, and use persistent `QUEUE_REDIS_URL` for Standard Production async queues in `sizing.mdx`

### Phase 3: Verification

- [x] 3.1 Verify Compose rendering, tests, and docs build — verified (docker compose config 4/4, Compose tests 71/71 + encryption suite 99/99, apps/docs build + tests 43/43)
