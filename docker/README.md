# Docker Setup for Open Mercato

This directory contains Docker configuration for running **local development services** (PostgreSQL with pgvector and Redis) alongside your local Open Mercato installation.

> **Note:** The compose files now live in [`starters/docker/`](../starters/docker/) — this directory keeps the Dockerfiles, entrypoints, and supporting assets they reference.

> **Looking to run the full application stack with Docker?**
> - **Prod:** `docker compose --project-directory . -f starters/docker/compose.fullapp.yml up --build`
> - **Dev (mounted source + watch):** `docker compose --project-directory . -f starters/docker/compose.fullapp.dev.yml up --build`
>
> See the [Docker Deployment guide](https://docs.openmercato.com/installation/setup#docker-deployment-full-stack) for full-stack instructions.

The infra compose file (`starters/docker/compose.infra.yml`, wrapped by `yarn infra:up` / `yarn infra:down`) is ideal when you want to run the database and Redis in containers but develop the application locally with `yarn dev`.

### Full app in dev mode (with watch)

Run the entire stack in Docker with live reload. Set a fresh OpenCode password and your portal base URL in the repository-root `.env` or export them in your shell before starting:

```bash
export OPENCODE_PASSWORD="$(openssl rand -hex 32)"
export PLATFORM_PORTAL_BASE_URL="http://localhost:3000"
docker compose --project-directory . -f starters/docker/compose.fullapp.dev.yml up --build
```

Every published development port binds to `127.0.0.1` by default. `INFRA_BIND_HOST` explicitly overrides that host binding for all published services. OpenCode requires HTTP Basic authentication as user `opencode`; the compose stack passes `OPENCODE_PASSWORD` to the app and as `OPENCODE_SERVER_PASSWORD` to the server. Missing or empty passwords stop compose before containers start. For a local probe, use `curl -u "opencode:$OPENCODE_PASSWORD" http://127.0.0.1:4096/global/health`. The same authentication applies to the production and hybrid agent services. The hybrid starter generates a local credential for the app and its OpenCode container. For direct Compose use and standalone agent profiles, set `OPENCODE_PASSWORD` before starting OpenCode.

The app container mounts the repo, runs `yarn dev` (packages watch + Next.js dev server), and does init/migrate + generate on start. Named volumes keep `node_modules` and `.next` in the container.

### AI assistant services in the fullapp stacks (mcp + opencode)

Both fullapp compose files run the complete agentic stack as three wired services:

| Service | Port (host) | Role |
|---------|-------------|------|
| `app` | 3000 (+ splash 4000 in dev) | Next.js app; talks to OpenCode via `OPENCODE_URL=http://opencode:4096` |
| `mcp` | 3001 (dev only; internal in prod) | MCP Streamable HTTP server (`mcp:serve-http`); reaches the app via `APP_URL=http://app:3000` |
| `opencode` | 4096 (dev only; internal in prod) | OpenCode agent; reaches MCP via `OPENCODE_MCP_URL=http://mcp:3001/mcp` |

The `mcp` service reuses the app image and (in dev) the app's named volumes — it never runs `yarn install` or builds. Its entrypoint (`docker/scripts/mcp-entrypoint.sh`) waits until the app answers HTTP, then provisions the MCP API key idempotently via `yarn mercato ai_assistant mcp:ensure-api-key` into the shared `mcp_shared` volume; the OpenCode entrypoint waits for MCP `/health` and reads the key file. **Leave `MCP_SERVER_API_KEY` unset in `.env` for these stacks** — a set env value overrides the auto-provisioned file and breaks OpenCode → MCP auth unless it is itself a valid `omk_` key.

Wiring smoke test from the host (dev stack):

```bash
curl http://localhost:3001/health          # {"status":"ok","tools":N}
curl -u "opencode:$OPENCODE_PASSWORD" http://localhost:4096/global/health
curl -u "opencode:$OPENCODE_PASSWORD" http://localhost:4096/mcp
```

Two operational notes: OpenCode reads the key **once at startup** — after a DB reset, `mcp:ensure-api-key --rotate`, or anything else that rotates the key, run `docker compose --project-directory . -f starters/docker/compose.fullapp.dev.yml restart opencode` (swap in the fullapp file for the prod stack). And after restarting only the `app` container (which re-runs install/build in the shared volumes), restart `mcp` too once the app is back up.

### Updating existing deployments

- Rebuild and recreate the OpenCode service and app so both use the same `OPENCODE_PASSWORD`. Keep the OpenCode listener internal to the trust boundary. If an unauthenticated agent listener was reachable, review its logs and rotate the MCP integration key and any provider credentials exposed to that runtime.
- Recreate LocalStack from the updated full-app Compose file. The host mapping now uses loopback. Services in the same Compose network can continue to use the internal endpoint.
- Fresh production Compose, Railway, and standalone-template boots run `yarn mercato init --no-examples --no-demo-users`, creating only the requested bootstrap operator and required module defaults (no module example data, sample portal accounts, or derived `admin@`/`employee@` demo accounts). Existing deployments are not modified automatically; audit and disable or remove previously seeded example portal or demo staff accounts and revoke their active sessions. To opt into demo data in a dedicated local or demo installation, run `yarn mercato init` (or `yarn initialize`) without `--no-examples --no-demo-users`; when `NODE_ENV=production`, also supply `OM_INIT_PORTAL_DEMO_PASSWORD` with a unique random secret of at least 24 characters and at most 72 UTF-8 bytes to seed sample portal accounts (production rejects the public example credentials and omits them from the admin demo-account view).
- The bundled Traefik HTTPS routers send a host-scoped HSTS policy. On deployments that terminate TLS elsewhere, configure HSTS at that proxy.
- The full-app Compose files (`compose.fullapp.yml` and `compose.fullapp.dev.yml`) no longer default `PLATFORM_PORTAL_BASE_URL` or `PLATFORM_DOMAINS` to `openmercato.com`, and the Traefik overlay (`compose.fullapp.traefik.yml`) no longer defaults `PLATFORM_PRIMARY_HOST` to `openmercato.com`. Set `PLATFORM_PORTAL_BASE_URL` (and `PLATFORM_PRIMARY_HOST` when using the Traefik overlay) in the Compose `.env` before recreating containers.

## Quick Start

```bash
# Start all services
yarn infra:up

# Stop all services
yarn infra:down

# View logs
docker compose --project-directory . -f starters/docker/compose.infra.yml logs -f

# Restart services
docker compose --project-directory . -f starters/docker/compose.infra.yml restart
```

## Services

- **PostgreSQL 17** with pgvector extension (port 5432)
- **Redis 7** for caching and event persistence (port 6379)

## Database Initialization

The `postgres-init.sh` script automatically:
1. Creates the vector extension in the default database (`open_mercato`)
2. Creates the vector extension in `template1` so all future databases inherit it automatically

This means:
- ✅ The `open_mercato` database has pgvector enabled
- ✅ Any new database you create will automatically have pgvector enabled
- ✅ No manual intervention needed after container restart

If you're using an existing database volume (from before this setup), you may need to manually enable the extension:

```bash
docker exec mercato-postgres psql -U postgres -d open_mercato -c "CREATE EXTENSION IF NOT EXISTS vector;"
```

## Running Several Stacks Side by Side

Every container, volume, and network name in `docker-compose.yml` is prefixed
with `${MERCATO_STACK:-mercato}`. Leave the variable unset and every name keeps
its historical value (`mercato-postgres`, `mercato-postgres-data`,
`mercato-network`, ...), so existing stacks and volumes are unaffected.

Set it to run a second, fully independent stack alongside the first — useful
when you keep two checkouts of the repo:

```bash
# .env in the second checkout's repo root (the compose interpolation channel)
MERCATO_STACK=mercato2
```

**`MERCATO_STACK` renames things; it does not remap host ports.** A second stack
also needs its own ports, or it will collide with the first on `5432`, `6379`,
and friends:

```bash
MERCATO_STACK=mercato2
POSTGRES_PORT=5433
REDIS_PORT=6380
MEILISEARCH_PORT=7701
OPENCODE_PORT=4097
LOCALSTACK_PORT=4567
VERDACCIO_PORT=4874
```

Because the volume names are prefixed too, each stack gets its own database,
cache, and search index — switching `MERCATO_STACK` points at different data,
it does not migrate the old data across.

Note that the `docker-compose.fullapp*.yml` stacks use a different scheme: a
`${DEPLOY_ENV:-local}` **suffix** (`mercato-postgres-local`). `MERCATO_STACK`
applies to the base `docker-compose.yml` services only.

## Data Persistence

Data is stored in named Docker volumes (prefixed by `${MERCATO_STACK:-mercato}`,
shown here at the default):
- `mercato-postgres-data` - PostgreSQL data
- `mercato-redis-data` - Redis data

To completely reset and start fresh:

```bash
docker compose --project-directory . -f starters/docker/compose.infra.yml down -v  # This will DELETE all data
yarn infra:up
yarn mercato init
```

## Environment Variables

Copy `.env.example` to `.env` and adjust as needed:

```bash
cp .env.example .env
```

`TENANT_DATA_ENCRYPTION_FALLBACK_KEY` stays empty in the copy. On a fresh, empty database `yarn mercato init` generates a key into `apps/mercato/.env`; keep it, because data encrypted with it is unreadable without it. The production-style `docker-compose.fullapp.yml` never generates a key and refuses to start without one: set the key (for example `openssl rand -hex 32`) or `VAULT_ADDR` and `VAULT_TOKEN` first.

The infra stack (`starters/docker/compose.infra.yml`) publishes Postgres, Redis,
Meilisearch, OpenCode, Keycloak, LocalStack and Verdaccio on `127.0.0.1` only.
They use dev-default credentials, and on Linux Docker-published ports bypass
ufw/iptables `INPUT` rules, so binding to all interfaces would expose them on a
VPS. To reach them from another machine, opt in explicitly with
`INFRA_BIND_HOST` (a non-loopback value also requires a Redis password, see
`packages/starter/README.md`; Verdaccio has its own `VERDACCIO_HOST`, below):

```bash
INFRA_BIND_HOST=0.0.0.0
```

### Local Verdaccio for standalone fullapp builds on native Linux

A standalone app scaffolded with `--verdaccio` builds and runs its fullapp
containers against `host.docker.internal:4873` (the template Dockerfile and
dev entrypoint rewrite `localhost` registry URLs to that host). On Docker
Desktop that reaches the loopback-bound registry. On native Linux,
`host.docker.internal` maps to the Docker bridge gateway, which a `127.0.0.1`
binding does not serve.

Bind only the registry to the bridge gateway, and make Verdaccio advertise
that address in package metadata. Verdaccio builds every `dist.tarball` URL
from `VERDACCIO_PUBLIC_URL` (it overrides the request host), and Yarn downloads
tarballs from that URL, so a `localhost` value would send a container's
install to the container itself. The bridge address is reachable from the host
and from containers, and is not published on public interfaces:

```bash
# Docker bridge gateway address, usually 172.17.0.1
ip -4 -o addr show docker0 | awk '{print $4}' | cut -d/ -f1
```

Put the overrides in the `.env` at the **repository root**. `yarn infra:up`
and the `docker compose --project-directory . -f starters/docker/compose.infra.yml`
command above read the root `.env`, not one next to the compose file:

```bash
# <repo root>/.env
VERDACCIO_HOST=172.17.0.1
OM_VERDACCIO_PUBLIC_URL=http://172.17.0.1:4873
```

Host-side registry commands (`yarn registry:setup-user`, `yarn registry:publish`,
`yarn test:create-app`, `yarn test:create-app:integration`) read `VERDACCIO_URL`
from the process environment, not from `.env`. Export it in the shell that
runs them:

```bash
export VERDACCIO_URL=http://172.17.0.1:4873
yarn registry:publish
```

Scaffold with `--registry http://172.17.0.1:4873` instead of `--verdaccio` so
the generated `.yarnrc.yml` already points at an address containers can reach.
Recreate the registry container after changing `OM_VERDACCIO_PUBLIC_URL`
(`docker compose ... up -d verdaccio`); Verdaccio rewrites tarball URLs when it
serves metadata, so packages published earlier pick up the new address.
The registry config allows anonymous publish of `@open-mercato/*`, so do not
bind it to `0.0.0.0` on a machine reachable from the internet.

Run the live route regression on a native-Linux Docker host:

```bash
OM_RUN_VERDACCIO_LINUX_SMOKE=1 node --test scripts/__tests__/verdaccio-linux-registry.test.mjs
```

It creates a separate registry, network and storage volume, checks the loopback
default and explicit bridge binding, publishes a disposable fixture, and verifies
advertised tarball download plus a cold Yarn 4.17.1 install from a container.
It removes its own containers and volumes afterwards. The normal script suite
skips this opt-in Docker check; it does not replace the standalone fullapp build.

## Windows + Docker Developer Command Cookbook

Windows users who develop through Docker can run any monorepo command using the `docker:*` wrapper scripts. These scripts detect the active container automatically and execute the command inside it — no WSL required.

### Prerequisites

1. Start the dev stack (detached):
   ```
   yarn docker:dev:up
   ```
2. Keep it running. All `docker:*` exec commands route into the running container.
3. When done: `yarn docker:dev:down`

For host development, `yarn setup` prepares the environment and starts the app. For the fully containerized workflow, `yarn docker:dev:up` handles startup through `docker/scripts/dev-entrypoint.sh`.

### Command Reference

#### Compose lifecycle (start / stop stacks)

| Goal | Command | Notes |
|------|---------|-------|
| Start dev stack (detached) | `yarn docker:dev:up` | `starters/docker/compose.fullapp.dev.yml`; mounted source + hot reload |
| Stop dev stack | `yarn docker:dev:down` | Stops and removes dev containers |
| Start production-like stack (detached) | `yarn docker:up` | `starters/docker/compose.fullapp.yml`; built image, no source mount |
| Stop production-like stack | `yarn docker:down` | Stops and removes production containers |
| Start ephemeral environment | `yarn docker:ephemeral` | Fresh DB on every restart; port 5000 |
| Stop ephemeral environment | `yarn docker:ephemeral:down` | Tears down preview stack (all data lost) |

#### Exec commands (1:1 mirrors of native scripts, require stack running)

| Native command | Docker equivalent | Notes |
|---------------|------------------|-------|
| `yarn dev` | `yarn docker:dev` | Dev profile: restarts existing `app` service and tails main process logs (prevents duplicate port-3000 servers). Use `yarn docker:dev --skip-rebuilt` to skip install/build/generate for that restart only. |
| `yarn build:packages` | `yarn docker:build:packages` | Builds all packages inside container |
| `yarn generate` | `yarn docker:generate` | Dev profile only; fullapp fails fast because monorepo tooling is unsupported there |
| `yarn initialize` | `yarn docker:initialize` | Dev profile only; fullapp fails fast because monorepo tooling is unsupported there |
| `yarn reinstall` | `yarn docker:reinstall` | Dev profile only; fullapp fails fast because monorepo tooling is unsupported there |
| `yarn db:migrate` | `yarn docker:db:migrate` | Applies database migrations |
| `yarn db:generate` | `yarn docker:db:generate` | Dev profile only; fullapp fails fast because monorepo tooling is unsupported there |
| `yarn lint` | `yarn docker:lint` | Dev profile only; fullapp fails fast because monorepo tooling is unsupported there |
| `yarn typecheck` | `yarn docker:typecheck` | Dev profile only; fullapp fails fast because monorepo tooling is unsupported there |
| `yarn test` | `yarn docker:test` | Dev profile only; fullapp fails fast because monorepo tooling is unsupported there |
| `yarn install-skills` | `yarn docker:install-skills` | Dev profile only; fullapp fails fast because monorepo tooling is unsupported there |
| `yarn mercato <cmd>` | `yarn docker:mercato <cmd>` | Full CLI passthrough — all subcommands forwarded into container |

**CLI passthrough examples:**
```
yarn docker:mercato init
yarn docker:mercato eject currencies
yarn docker:mercato test:integration
```

> **Tip — custom compose file**: If you run a personalised stack (e.g. `starters/docker/compose.fullapp.dev.local.yml`),
> the `docker:*` commands discover it automatically **without any extra configuration**, as long as the file name
> matches `compose.*dev*.local.yml` and lives in `starters/docker/` (legacy root `docker-compose.*dev*.local.yml`
> files are still discovered). Add it to `.gitignore` to keep it local.
>
> You can also force a specific compose file at any time with `DOCKER_COMPOSE_FILE`:
> ```
> DOCKER_COMPOSE_FILE=starters/docker/compose.fullapp.dev.local.yml yarn docker:typecheck
> ```

### Script Compatibility Matrix

| Root script | Native host | Docker dev (`fullapp.dev`) | Docker fullapp | Notes |
|-------------|-------------|---------------------------|----------------|-------|
| `dev` | works | `yarn docker:dev` | — | |
| `dev:greenfield` | works | unsupported-by-design | unsupported-by-design | Not available as a Docker exec command — use `yarn docker:dev:up` instead (entrypoint handles the full init sequence automatically) |
| `dev:ephemeral` | works | `yarn docker:ephemeral` | unsupported-by-design | Uses `starters/docker/compose.preview.yml`; fresh DB, port 5000 |
| `build:packages` | works | `yarn docker:build:packages` | unsupported-by-design | |
| `generate` | works | `yarn docker:generate` | unsupported-by-design | Monorepo-only; not in runtime image |
| `initialize` | works | `yarn docker:initialize` | unsupported-by-design | Monorepo-only |
| `reinstall` | works | `yarn docker:reinstall` | unsupported-by-design | Monorepo-only |
| `db:migrate` | works | `yarn docker:db:migrate` | works | Available in both Docker profiles |
| `db:generate` | works | `yarn docker:db:generate` | unsupported-by-design | Monorepo-only |
| `lint` | works | `yarn docker:lint` | unsupported-by-design | Dev deps not in production image |
| `typecheck` | works | `yarn docker:typecheck` | unsupported-by-design | Dev deps not in production image |
| `test` | works | `yarn docker:test` | unsupported-by-design | Dev deps not in production image |
| `install-skills` | works (Unix) | `yarn docker:install-skills` | unsupported-by-design | Requires bash + symlinks; external skills need network (`npx skills add`, skip with `--no-external`); use container |
| `clean:generated` | works (Unix) | manual | unsupported-by-design | Bash script; run natively on Unix or in container shell |
| `clean:packages` | works (Unix) | manual | unsupported-by-design | Bash script; run natively on Unix or in container shell |
| `mcp:serve` | works | dedicated `mcp` service | dedicated `mcp` service | The fullapp stacks run the MCP server as their own container (port 3001 in dev); no manual start needed |
| `registry:*` / `release:*` | works (Unix) | unsupported-by-design | unsupported-by-design | CI/release pipeline scripts |

### Troubleshooting

**"No running Open Mercato app container found"**

The helper checks for a running `app` service. Ensure the stack is up:
```
docker compose --project-directory . -f starters/docker/compose.fullapp.dev.yml ps
```

If you started the stack with a **custom compose file**, either name it `starters/docker/compose.*dev*.local.yml`
(auto-discovered, as are legacy root `docker-compose.*dev*.local.yml` files) or set `DOCKER_COMPOSE_FILE` before the command:
```
DOCKER_COMPOSE_FILE=starters/docker/compose.fullapp.dev.local.yml yarn docker:typecheck
```

**Compose file fails to parse / probe warning**

If you see `[docker-exec] Warning: skipping "…" — compose probe failed`, the compose file has a
configuration or interpolation error. Fix the file, or point directly to a working one via `DOCKER_COMPOSE_FILE`.

**Command times out or hangs**

Some commands (e.g. `db:generate`) write files back to the repo via mounted volumes. This is expected — wait for completion.

**`docker:dev` fails with `EADDRINUSE: 3000`**

This happens when a second `yarn dev` process is started inside the same container. Use `yarn docker:dev` (reload+tail wrapper) or `yarn docker:dev:up` instead of manually running `yarn dev` via `docker compose exec`.

**`docker:dev` runs install/build/generate but you want a quick restart**

Use:
```
yarn docker:dev --skip-rebuilt
```
This skips install/build/generate on the next container restart only, then returns to normal behavior.

**Force a specific compose file**

```
DOCKER_COMPOSE_FILE=starters/docker/compose.fullapp.dev.yml yarn docker:generate
```

---

## Troubleshooting

**Check if vector extension is installed:**
```bash
docker exec mercato-postgres psql -U postgres -c "SELECT * FROM pg_extension WHERE extname = 'vector';"
```

**Access PostgreSQL directly:**
```bash
docker exec -it mercato-postgres psql -U postgres
```

**Access Redis CLI:**
```bash
docker exec -it mercato-redis redis-cli
```

**Image builds fail with TLS/certificate errors (corporate proxy):**
Your network intercepts HTTPS with a corporate root CA that containers do not
trust. Drop the CA as a PEM file into `docker/certs/` — both the app and
opencode image builds pick it up. The starter used by `yarn setup` can detect
and provision the corporate CA. See `docker/certs/README.md`.

## Production storage privilege smoke test

Run `node docker/tests/storage-init-smoke.mjs` with Docker available. The test builds an isolated runtime fixture using the production Dockerfile's package installation and user/sudo configuration plus the real storage and Railway scripts. Yarn is stubbed, so no database is migrated and no application dependencies are installed.

The only runtime sudo command is the root-owned `/usr/local/sbin/om-init-storage`, with no arguments. It changes ownership of the storage mount directory alone. Existing data must already be provisioned for UID/GID `1001:1001`; see the Railway deployment documentation for backup migration. Deployment maintainer review is required before releasing this startup change.

## Enterprise recovery maintenance

See [RECOVERY.md](RECOVERY.md) for the opt-in non-root maintenance profile, supported PostgreSQL clients and owner-private persistent recovery volume. It does not start application writers, weaken database TLS, repair volume ownership or grant commercial rights.
