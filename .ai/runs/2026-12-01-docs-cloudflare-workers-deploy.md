# Execution plan: deploy the docs to Cloudflare Workers static assets

Source doc: .ai/specs/briefs/2026-12-01-docs-cloudflare-workers-deploy.md

## Goal

Every push to `main` that changes the docs builds `apps/docs` (Docusaurus) and deploys it to Cloudflare Workers. The Worker serves only static assets and runs on the custom domain `docs.openmercato.com`. The setup copies `open-mercato/cezar-landing` (`wrangler.jsonc`, `.github/workflows/deploy.yml`, README "One-time setup").

## Scope

- New `apps/docs/wrangler.jsonc`:
  - assets only from `./build`
  - `not_found_handling: 404-page`
  - `custom_domain` route
- New `.github/workflows/docs-deploy.yml`:
  - triggers: push to `main` filtered by paths, plus `workflow_dispatch`
  - installs with Node 24 and `yarn workspaces focus`, then builds
  - deploys with `cloudflare/wrangler-action@v4` using the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets
- `apps/docs/README.md`: add a Deployment section and the one-time setup: secrets, token permissions, cutover order.
- Unit test in `apps/docs/__tests__/` that pins the wrangler config and the workflow contract. It uses `node --test`, like the existing docs tests, and is wired into `apps/docs` `test`.

## Non-goals

- PR preview deploys.
- Decommissioning Dokploy, or removing `apps/docs/Dockerfile` or `vercel.json`.
- Changing the Docusaurus config or docs content.
- Running the docs test suite inside the deploy workflow. CI already builds the docs.
- Any Worker script.

## Resolved unknowns (from brief)

| Question | Answer |
|----------|--------|
| Pages or Workers? | Workers static assets, 1:1 with cezar-landing |
| Domain cutover | `custom_domain` route in this PR. Delete the old DNS record before merge. |
| Secrets | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |
| Trigger paths | `apps/docs/**`, the workflow file, `yarn.lock`, `package.json`, `.yarnrc.yml`, plus `workflow_dispatch` |
| Dockerfile / Dokploy | Untouched |

## Deviations from the brief

- **`wrangler` is now an `apps/docs` devDependency (`^4.168.0`, locked at 4.168.0), the same as cezar-landing.** The brief said to let `wrangler-action` install it. The action source shows it would run `npm i wrangler@…` inside `apps/docs`, and that folder sits in a Yarn 4 workspaces monorepo. So the workflow sets `packageManager: yarn` and runs the locked binary. The cost: the yarn cache gets the wrangler tree (+134 MiB fetched, including workerd).
- **`assets.html_handling: drop-trailing-slash`.** With the default `auto-trailing-slash`, `wrangler dev` answered the slash-less canonical Docusaurus URLs with a 307 redirect to `/…/`. `drop-trailing-slash` serves the canonical URLs with 200, which is also what `serve` did before.

- **`cloudflare/wrangler-action` is pinned to the v4.1.3 commit SHA**, because it receives the Cloudflare token (review autofix 9bb3595b9).

## Risks

- If the old `docs.openmercato.com` DNS record still exists, the first deploy fails. Mitigation: the README documents the cutover order.
- If the secrets are missing at merge time, the first run on `main` fails. Mitigation: the README says to add the secrets before merge.
- Behavior change: unknown URLs now return a real 404. The previous `serve -s` SPA fallback returned 200. This is intended and noted in the PR.
- Unknown: a real deploy can't be exercised from the PR. The repo has no secrets and the domain has not been cut over yet.

## Implementation Plan

### Phase 1: Cloudflare config and workflow

1. Add `apps/docs/wrangler.jsonc`.
2. Add `.github/workflows/docs-deploy.yml`.
3. Add a contract test `apps/docs/__tests__/cloudflare-deploy.test.mjs` and register it in the `test` script.

### Phase 2: Documentation

1. Document the deployment and one-time setup in `apps/docs/README.md`.

## Progress

PR: #11447

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Cloudflare config and workflow

- [x] 1.1 Add apps/docs/wrangler.jsonc — 16b1d3baf
- [x] 1.2 Add .github/workflows/docs-deploy.yml — ec15467d3
- [x] 1.3 Add deploy contract test and register it — 2632111bb

### Phase 2: Documentation

- [x] 2.1 Document deployment and one-time setup in apps/docs/README.md — 7e2d74444
