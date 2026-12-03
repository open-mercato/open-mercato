# Deploy the Docusaurus docs (apps/docs) to Cloudflare Workers static assets, 1:1 with cezar-landing

- Date: 2026-12-01
- Category: feature
- Priority signal: medium — hosting move requested by the team; current Dokploy deploy still works
- Risk signal: medium — touches production hosting and DNS cutover of docs.openmercato.com; no app code changes
- Routing: Next: om-auto-create-pr "Deploy Docusaurus docs (apps/docs) to Cloudflare Workers static assets via a dedicated GitHub workflow, 1:1 with cezar-landing — brief: .ai/specs/briefs/2026-12-01-docs-cloudflare-workers-deploy.md"

> **Superseded during implementation (PR #11447).** Three points below were reversed on purpose:
> - `wrangler` is now an `apps/docs` devDependency, run with `packageManager: yarn`. The brief said not to add it.
> - The workflow does not set `wranglerVersion`.
> - `assets.html_handling` is `drop-trailing-slash`. The brief said to keep the default.
>
> The reasons are in the *Deviations from the brief* section of `.ai/runs/2026-12-01-docs-cloudflare-workers-deploy.md`.

## Problem

The docs site (`apps/docs`, Docusaurus, served at `https://docs.openmercato.com`) is deployed on Dokploy. The team wants to host it on Cloudflare. A GitHub workflow should deploy it after each merge to `main` that changes the docs. The reference implementation is `open-mercato/cezar-landing`: `wrangler.jsonc`, `.github/workflows/deploy.yml` and the README "Deployment / One-time setup" section. Copy it 1:1 where it applies. Ship it as one PR.

## Agreed direction

- **Platform: Cloudflare Workers with static assets, not Pages.** This is what cezar-landing uses and what Cloudflare recommends. The docs are fully static, so the Worker has no `main` script and serves assets only.
- **`apps/docs/wrangler.jsonc`:**
  - `name: "open-mercato-docs"`
  - `compatibility_date` set
  - `assets.directory: "./build"`
  - `assets.not_found_handling: "404-page"` (Docusaurus emits `build/404.html`)
  - `observability.enabled: true`
  - `routes: [{ "pattern": "docs.openmercato.com", "custom_domain": true }]`
  - Keep the default `html_handling` (auto-trailing-slash). Docusaurus emits `foo/index.html`.
- **New workflow `.github/workflows/docs-deploy.yml`:**
  - Triggers: `push` to `main` with `paths: apps/docs/**`, the workflow file itself, `yarn.lock`, `package.json` and `.yarnrc.yml`. Add `workflow_dispatch` for manual runs.
  - Concurrency group: `deploy-docs`, with `cancel-in-progress: false`.
  - Permissions: `contents: read`.
  - Steps:
    1. Checkout.
    2. `setup-node` on Node 24 (the repo pins `24.x` and `.nvmrc`).
    3. `corepack enable`.
    4. `yarn workspaces focus open-mercato-docs` (same as `apps/docs/Dockerfile`).
    5. `yarn build` in `apps/docs` with `NODE_OPTIONS=--max-old-space-size=4096`.
    6. `cloudflare/wrangler-action@v4` with `apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}`, `accountId: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}`, `workingDirectory: apps/docs`, `wranglerVersion: "4.x"`, `command: deploy`.
- **Do not add `wrangler` to `apps/docs/package.json`.** The action installs it, and adding it would change `yarn.lock`, which the Dockerfile and CI use.
- **Document it in `apps/docs/README.md`** (Deployment + One-time setup, modelled on cezar-landing):
  - **Secrets:** `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
  - **Token template:** "Edit Cloudflare Workers", with these permissions:
    - Account › Workers Scripts › Edit
    - Zone › Workers Routes › Edit
    - Zone › DNS › Edit
    - Zone › Zone › Read
  - **Token resources:** zone `openmercato.com`.
  - **Where to find the Account ID.**
  - **Local check:** `yarn build && npx wrangler dev`.
  - **Cutover order:**
    1. Add the secrets.
    2. Delete the existing `docs.openmercato.com` DNS record (Dokploy). A `custom_domain` route fails while a record exists.
    3. Merge, which triggers the first deploy.
    4. Watch *Actions → Docs Deploy*.
    5. Spot-check a few URLs: `/`, a nested doc page with and without a trailing slash, and an unknown path that must return 404.
- **Rejected alternatives:**
  - **Cloudflare Pages** (`wrangler pages deploy` or the Git integration): it would not match landing, and with the Git integration the monorepo build would run on Cloudflare with less control.
  - **Deploy to `*.workers.dev` first and attach the domain later:** the user chose to put `custom_domain` in this PR.
  - **Build nothing / stay on Dokploy:** the user wants the move.

## Resolved unknowns

| Question | Answer (from the conversation) |
|----------|--------------------------------|
| Pages or Workers? | Workers static assets, 1:1 with cezar-landing |
| How is the domain cut over? | `custom_domain` route in this PR. Delete the old DNS record before merge (short downtime accepted), and document the order in the README. |
| Which secrets? | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` (repository secrets) |
| What triggers a deploy? | Push to `main` touching `apps/docs/**`, root yarn files or the workflow, plus `workflow_dispatch` |
| Is the zone on Cloudflare? | Yes. The `openmercato.com` NS are Cloudflare, and `docs.openmercato.com` is currently proxied to Dokploy. |
| What happens to the Dockerfile and Dokploy? | Keep `apps/docs/Dockerfile` as a fallback, since `ci.yml` builds it. Make no Dokploy changes in this PR. |
| Do the docs build depend on other workspaces? | No. `yarn workspaces focus open-mercato-docs` is enough. |
| Do asset limits fit? | Yes. No static file is over 10 MB, and the file count is far below 20k. |

## Non-goals

- PR preview deployments.
- Decommissioning Dokploy, or removing `apps/docs/Dockerfile` / `vercel.json`.
- Changing Docusaurus config (`url`, `trailingSlash`, plugins) or docs content.
- Running the docs test suite in the deploy workflow. CI already covers docs builds.
- Worker scripts or API endpoints. The deploy is static assets only.

## Affected areas (if known)

- `apps/docs/wrangler.jsonc` (new)
- `.github/workflows/docs-deploy.yml` (new)
- `apps/docs/README.md` (Deployment section)
- Behavior change to note in the PR: unknown URLs now return a real 404. The old `serve -s` SPA fallback returned `index.html` with 200.
