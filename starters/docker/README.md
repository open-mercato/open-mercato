# Docker starter (enterprise / fully containerized)

Compose files for every containerized way to run Open Mercato, plus the hardened Windows launcher under [`windows/`](windows/).

> **Invocation rule — always anchor the project directory at the repo root:**
>
> ```bash
> docker compose --project-directory . -f starters/docker/compose.<x>.yml <command>
> ```
>
> `--project-directory .` keeps `.env` interpolation, relative build contexts/bind mounts, and the compose project name identical to when these files lived at the repo root. A bare `-f starters/docker/...` would silently read `starters/docker/.env` (which doesn't exist) and fall back to insecure defaults. The `yarn docker:*` / `yarn infra:*` scripts pass it for you.

## Compose file matrix

| File | Stack | Used by |
|------|-------|---------|
| `compose.infra.yml` | OpenCode + postgres/redis/meilisearch (published ports); app + MCP run on the **host** | The default [hybrid starter](../hybrid/), `yarn infra:up` |
| `compose.fullapp.dev.yml` | Everything containerized, app in watch mode (dev bind mounts, keycloak, file-watch limits) | `yarn docker:dev:up`, the Windows launcher |
| `compose.fullapp.yml` | Everything containerized, production build | `yarn docker:up` |
| `compose.fullapp.no-meilisearch.yml` | Disables Meilisearch and switches plaintext search to SQL `ILIKE` — layer with `-f` on top of `compose.fullapp.yml` | Low-RAM VPS (4–8 GB) deployments |
| `compose.fullapp.traefik.yml` | Traefik overlay (ports 80/443, ACME) — layer with `-f` on top of a fullapp file | Self-hosted deployments |
| `compose.fullapp.traefik.dev.yml` | Flips Traefik ACME to Let's Encrypt staging — third `-f` layer | Deployment testing |
| `compose.preview.yml` | Ephemeral preview runner (testcontainers) | `yarn docker:ephemeral`, QA deployments |

Optional profiles on `compose.infra.yml`: `--profile storage-s3` (localstack), `--profile registry` (verdaccio for standalone-app/package workflows).

The bundled Traefik overlay requires **Docker Compose 2.24.4+** and removes
the app and optional Documents collaboration host-port mappings, including
the dev splash port. Traefik reaches the app internally; public app access
uses HTTPS. Base files without the overlay retain their port mappings for
external proxies or deliberate direct access. Existing installations must
recreate affected containers and migrate direct-port probes/collaboration
URLs. See [private ports, overrides, WSS, and deployment checks](../../docker/traefik/README.md#private-application-ports-and-migration).

## Running without Meilisearch (low-RAM VPS)

Meilisearch remains enabled by default in `compose.fullapp.yml` (with a mandatory `service_healthy` dependency for `app` and `mcp`). On smaller single-host deployments (4–8 GB RAM), omit the `meilisearch` container on a fresh install with the `compose.fullapp.no-meilisearch.yml` overlay:

```bash
MEILISEARCH_MASTER_KEY=unused docker compose --project-directory . \
  -f starters/docker/compose.fullapp.yml \
  -f starters/docker/compose.fullapp.no-meilisearch.yml up -d
```

Stack it with `compose.fullapp.traefik.yml` by adding another `-f` flag.

- **Switching an existing running default stack:** moving `meilisearch` onto an inactive profile does not stop an already-running `meilisearch` container when you run `up -d`, so it would otherwise stay running and keep consuming RAM. Stop and remove the running `meilisearch` container first using the original Compose project (`--project-directory .`), then apply the overlay (omit `-v` so the `meilisearch_data` volume stays intact if you later switch back):

  ```bash
  # Keep MEILISEARCH_MASTER_KEY in .env (or prefix MEILISEARCH_MASTER_KEY=unused if already removed)
  docker compose --project-directory . -f starters/docker/compose.fullapp.yml stop meilisearch
  docker compose --project-directory . -f starters/docker/compose.fullapp.yml rm -f meilisearch

  MEILISEARCH_MASTER_KEY=unused docker compose --project-directory . \
    -f starters/docker/compose.fullapp.yml \
    -f starters/docker/compose.fullapp.no-meilisearch.yml up -d
  ```

  Omitting `-v` retains the `meilisearch_data` named volume so rolling back to the default stack does not lose it; once you are sure you no longer need Meilisearch and want to reclaim disk space, remove that volume explicitly (`docker volume ls --filter name=meilisearch_data`, then `docker volume rm <volume_name>`). For root backwards-compatibility invocations, use `-f docker-compose.fullapp.yml` and `-f docker-compose.fullapp.no-meilisearch.yml` in the same order.
- **What changes:** the overlay moves `meilisearch` onto an inactive profile (`meilisearch-disabled`), relaxes the `depends_on.meilisearch` requirement on `app` and `mcp` (`required: false`) without relaxing the default stack, sets `MEILISEARCH_HOST=""` and `MEILISEARCH_API_KEY=""` on `app` and `mcp`, and defaults `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=true`. PostgreSQL `search_tokens` (including encrypted fields) and per-word SQL `ILIKE` on plaintext columns remain active; only Meilisearch's global fuzzy/typo-tolerant search is traded off.
- **Why `MEILISEARCH_MASTER_KEY` is still set for Compose:** Docker Compose interpolates every `-f` file independently before merging overlays, so `compose.fullapp.yml` still enforces `${MEILISEARCH_MASTER_KEY:?...}` at parse time to stay fail-closed when Meilisearch is enabled. Passing a non-empty placeholder (such as `MEILISEARCH_MASTER_KEY=unused` in `.env` or inline) satisfies YAML parsing; the overlay clears `MEILISEARCH_API_KEY` and never starts `meilisearch`, so the placeholder is not passed to any container.
- **Custom dedicated workers:** if you add a separate `worker` service in a local override, also set `MEILISEARCH_HOST=""`, `MEILISEARCH_API_KEY=""`, and `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=true` on that service.
- **Sizing guidance:** see the [Deployment Sizing Guide](../../apps/docs/docs/deployment/sizing.mdx) for Minimal, Standard, and Scale-out / Enterprise topologies.

## Production encryption configuration

Production full-app stacks require an operator-supplied unique encryption key or
configured HashiCorp Vault before app initialization or sidecars start. Env examples
contain no reusable key. Keep existing keys unchanged until ciphertext and keyed
lookup hashes are migrated. Read the [configuration, migration and rollback guide](encryption-migration.md)
before upgrading an existing database; it explains the current rotation CLI's gaps.

## Root duplicates (temporary backwards compatibility)

Deployments that predate this directory invoke the compose files by their old repo-root names (`docker-compose.yml`, `docker-compose.fullapp*.yml`, `docker-compose.preview.yaml`). Those names exist again at the repo root as byte-identical duplicates of the files here (plus a header pointing back). The files in this directory stay canonical — edit them, then copy the change into the root duplicate; `scripts/__tests__/root-compose-backcompat.test.mjs` fails CI on any drift. The duplicates (and the test) go away once existing deployments migrate to the `starters/docker/` paths.

## Windows launcher (`windows/`)

One-command fully containerized stack for clean or locked-down Windows machines — installs Git/WSL2/a container runtime, handles reboots, corporate proxies and TLS interception, generates `.env` secrets, and waits for health:

- `start-windows.bat` — auto-detects Docker Desktop vs Rancher Desktop
- `start-windows-docker.bat` / `start-windows-rancher.bat` — force a runtime
- `check-windows.bat` — read-only machine preflight (run this first on corporate machines)
- `stop-windows.bat` — stop the stack (data preserved)

Image/config details for the app and OpenCode containers live in [`../../docker/README.md`](../../docker/README.md) (Dockerfiles and entrypoints stayed in `docker/`).
