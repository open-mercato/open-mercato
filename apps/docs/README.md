# Open Mercato Documentation Site

This directory contains the standalone documentation site powered by [Docusaurus 3](https://docusaurus.io/). It can be developed locally and hosted on any static-site provider.

## Getting started

From the monorepo root:

```bash
yarn docs:dev
```

Or from within this directory:

```bash
yarn install
yarn dev
```

The docs will be available at `http://localhost:3000`. Content lives under `docs/` and is authored in MDX (Markdown + React components).

## Useful commands

- `yarn dev` – start the local dev server with hot reload.
- `yarn build` – generate the static site into `build/`.
- `yarn serve` – preview the static build locally.
- `yarn clean` – delete generated artefacts.

## Deployment

The site runs as a Cloudflare Worker that serves only static assets. It is configured in `wrangler.jsonc` and published at `https://docs.openmercato.com`.

`.github/workflows/docs-deploy.yml` builds the site and deploys it on every push to `main` that changes any of these:

- `apps/docs/**`
- the workflow file
- `package.json`, `yarn.lock` or `.yarnrc.yml` in the repository root

You can also start it by hand from *Actions → Docs Deploy → Run workflow*. The job deploys only from `main`, so a run started on any other branch is skipped.

- Files in `build/` are served directly. Unknown paths return `404.html` with status 404.
- Pages are served without a trailing slash, matching the canonical URLs Docusaurus emits. A URL ending in `/` redirects to the same URL without it.
- `wrangler` is a devDependency of this workspace, so the workflow deploys with the version locked in `yarn.lock`.

Local check of the deployed setup:

```bash
yarn build && yarn wrangler dev   # http://localhost:8787
```

The `Dockerfile` still builds a self-hosted image. It is not the production path.

### One-time setup (repository owner)

1. **Cloudflare API token and Account ID.**
   1. In the Cloudflare dashboard, go to *avatar → My Profile → API Tokens → Create Token*. Start from the **Edit Cloudflare Workers** template.
   2. Set these permissions:
      - *Account › Workers Scripts › Edit*
      - *Zone › Workers Routes › Edit*
      - *Zone › DNS › Edit*
      - *Zone › Zone › Read*
   3. Set the resources:
      - Account Resources: the Open Mercato account.
      - Zone Resources: *Specific zone › openmercato.com*.
   4. Create the token and copy it. Cloudflare shows it only once.
   5. Find the **Account ID** on the *openmercato.com zone → Overview* page, in the right sidebar under *API*.
2. **1Password.** In the `open-mercato-docs` vault, store the token as `cloudflare/api-token` and the Account ID as `cloudflare/account-id`. Then copy both to the 1Password Environment `open-mercato-docs-production` with `node scripts/ci/sync-1password-environments.mjs --environment open-mercato-docs-production --write`, see [CONTRIBUTING.md](../../CONTRIBUTING.md#one-time-setup-maintainers).
3. **Domain cutover.** Cloudflare refuses to attach the custom domain while another DNS record exists for that hostname.
   1. In the *openmercato.com* zone, go to *DNS → Records* and delete the existing `docs` record, which points to the previous host.
   2. Right after that, merge the PR that introduces the workflow, or run *Docs Deploy* by hand. The site is unavailable between deleting the record and the end of the first deploy.
   3. Watch *Actions → Docs Deploy*. When it finishes, check these URLs:
      - `https://docs.openmercato.com/` returns 200.
      - `https://docs.openmercato.com/installation/prerequisites` returns 200.
      - The same URL with a trailing `/` redirects to the URL without it.
      - An unknown path returns 404.

To rotate the token, replace `cloudflare/api-token` in 1Password, copy it with the command from step 2 and run the workflow again.
