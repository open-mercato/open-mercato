# @open-mercato/starter

The central, cross-platform way to stand up an Open Mercato dev environment. One command, idempotent, platform-aware:

```bash
# Outside a clone (clones the repo into ./open-mercato first):
npx @open-mercato/starter

# Inside a fresh clone, before the first `yarn install`:
node packages/starter/bin/om-start.mjs

# Inside a clone once dependencies are installed:
yarn setup              # same as `yarn om up`: everything from install to a running app
yarn om                 # alias for node packages/starter/bin/om-start.mjs
```

Rerun `yarn setup` after pulling changes, recovering from an interrupted setup or reconnecting a fresh clone to existing services. It applies pending migrations and preserves initialized data in the selected database. Use `yarn setup --clean` to rerun convergence steps when local build artifacts are stale.

Without a service flag `yarn setup` picks the services itself: it reuses those configured in `apps/mercato/.env` when they answer, their credentials verify and they are not another checkout's containers; starts this checkout's Compose services on the configured ports when nothing answers; starts an isolated stack on free ports (and says why) when the configured ports are held by something unusable; and stops with the Docker problem plus the [Without Docker](https://github.com/open-mercato/open-mercato#without-docker) guide when Docker is unusable and nothing usable answers. An interactive terminal shows the choice with that pick as the default; noninteractive runs never prompt. Setup claims the checkout's dev session first, so a second `yarn setup` while one is running stops before changing `.env` or containers. Use `--ephemeral` for disposable PostgreSQL, Redis and Meilisearch managed by Testcontainers, `--random-ports` for a persistent isolated Compose stack on free ports, or `--infra` for Compose on configured ports. `--no-infra` and `--reuse-services` explicitly select reuse. Random and ephemeral modes update the service ports and matching connection URLs together; ephemeral mode restores the previous settings and removes its containers when the foreground session stops. Compose containers and volumes persist. Nothing installs Docker or asks for sudo.

Apps created with `npx create-mercato-app` get the same check: their `yarn setup` (and `yarn infra:up` / `yarn infra:down`) runs this package's preflight from `scripts/dev-infra-preflight.mjs`, a byte-for-byte copy kept in sync by `yarn template:sync`.

No Node yet? The package ships pre-Node bootstraps that install a **portable, checksum-verified Node 24 without admin rights**, then run the CLI:

- **Windows**: double-click `packages\starter\platform\start.cmd`, or `irm https://raw.githubusercontent.com/open-mercato/open-mercato/main/packages/starter/platform/start.ps1 | iex`
- **macOS/Linux**: `./packages/starter/platform/start.sh`, or `curl -fsSL https://raw.githubusercontent.com/open-mercato/open-mercato/main/packages/starter/platform/start.sh | bash`

## Commands

| Command | What it does |
|---------|--------------|
| `up` (default) | Idempotent converge + start: toolchain → container-runtime gate → corporate TLS trust → `.env`/secrets → `yarn install` → infra containers → database → supervised dev runtime. Re-running is always safe; completed steps are skipped. |
| `up --detach` | Same, but the dev runtime keeps running in the background (pidfile-managed). |
| `up --mode docker` | Everything containerized (for machines where host Node workloads are not allowed). Mode is remembered. |
| `stop` | Stop the dev runtime and the infra containers (`--keep-infra`, `--volumes --yes`). |
| `status` | Processes, containers, health, URLs. |
| `logs [--follow]` | Tail the newest dev log. |
| `doctor` | Read-only audit with per-item remediation and a **"hand this to IT" sheet** for admin-gated items. |
| `reset` | Destructive cleanup (containers, volumes, starter state) — asks first. |
| `infra up\|down` | Just the infra containers. |

AI provider configuration is optional: press Enter or choose `0` at the provider prompt to continue without AI. Non-interactive setup also continues without a key. Configure a provider in `.env` later to enable AI chat.

Useful flags: `--verbose`, `--reuse-services`, `--ephemeral` (foreground only), `--random-ports`, `--infra`, `--non-interactive`, `--skip-llm-prompt`, `--skip-db`, `--no-infra` (no Docker calls at all, also passed on to `yarn dev`), `--rebuild`, `--clean`, `--profile <name>`, `-- <args for yarn dev>`.

`up --clean` forces a full re-converge: it clears the completed-step markers (install, build, migrations) and rebuilds the OpenCode service image, without touching any data — the one-time database seed stays done, and `reset` remains the destructive variant. Conversely, a plain `up` now also skips the database step entirely when the database is initialized and no `Migration*.ts` file changed since the last run (new migrations are detected by fingerprint and applied automatically).

## Setup logs

Like `yarn dev`, interactive `yarn setup` and `yarn infra:up` keep routine logs folded behind a dim emoji `[d]` hint without a frame or background. Stage headers, progress, banner text and raw output share a consistent left margin. Original `── Step n/N` headers stay visible; only the `Expected:` label is bold yellow. An animated `⚙️ working…` row shows elapsed time until the completion status replaces it. The spinner pauses while raw logs are shown and never overlaps provider prompts. ✅ / ℹ️ / ❌ summaries stay visible. Press **d** to show newly buffered output and stream new logs; press **d** again to hide them without an extra notice. Already displayed output is not replayed on subsequent toggles or failures. Failures reveal the buffered diagnostics automatically. AI-provider prompts remain interactive, and setup restores the terminal before starting the dev runtime.

Complete setup and infrastructure output is saved to `.mercato/logs/<run>-setup-raw.log` or `<run>-infra-raw.log`; the command prints the path when it starts. The file includes step summaries and full child-process stdout/stderr even while folded; only the last 200 hidden lines are retained for on-screen replay. Provider answers are never captured. These are local diagnostic files and can contain initialization details, so review them before sharing.

Use `yarn setup --verbose` or `yarn infra:up --verbose` for live raw output. CI, redirected output, `--non-interactive`, and `TERM=dumb` also stream directly. The existing dev logging settings apply: `MERCATO_DEV_OUTPUT=verbose`, `OM_DEV_LOG_DIR`, `OM_DEV_RUN_ID`, and `OM_DEV_LOG_TEE=0` (disable log files). `NO_COLOR` disables banner colors.

## Design rules

- **Node stdlib bootstrap, no build step.** The CLI runs from a fresh clone before `yarn install`. Testcontainers is loaded lazily from the checkout only after dependencies are installed and only for an explicit ephemeral service choice.
- **Install nothing system-level.** WSL2, Docker Desktop, and Rancher Desktop are detected and *proposed* (with exact commands and an IT handout), never installed. The starter installs only what it fully owns: portable Node (platform scripts), yarn via corepack, env files, CA bundles, repo state.
- **Corporate TLS interception is a first-class citizen.** `up` probes real egress hosts, captures the interception CA (wire + Windows certificate store + vendor bundles like Netskope's), and provisions one PEM bundle everywhere: `NODE_EXTRA_CA_CERTS` + `--use-system-ca` for host tooling, `docker/certs/` + `docker/opencode/certs/` for image builds and container egress, a Rancher Desktop provisioning script for engine pulls. Prefer handing the starter your official bundle via `starters/company/config.mjs`.
- **Probes use `127.0.0.1`, never `localhost`** (Windows resolves `localhost` to `::1` first).
- **The clone's vendored starter wins.** `npx` defers to `packages/starter` inside the repo it operates on, so the starter version always matches the compose files it drives.

## Company tailoring

Organizations customize behavior (mirrors, CA bundles, extra checks/steps, env defaults) via `starters/company/config.mjs` in the repo — see `starters/company/README.md`. The package stays generic; the repo carries the policy.

## Recovering from setup failure

The starter prints the failed step and a manual path. Check the selected service
URLs in `apps/mercato/.env`, then run `yarn install`, `yarn build:packages`,
`yarn generate`, `yarn build:packages`, `yarn db:migrate`,
`yarn initialize -- --skip-if-initialized`, and `yarn dev --no-infra`.
Alternatively retry `yarn setup --ephemeral`, `yarn setup --random-ports`, or
`yarn setup --infra`. Ephemeral URLs are session-scoped; after failure or exit,
use the restored existing-service URLs or start another ephemeral setup session.

Before database setup, the starter verifies PostgreSQL with `SELECT 1`, every configured Redis consumer with an authenticated `PING`, and Meilisearch with its protected indexes API. Invalid credentials or unreachable services stop setup with the relevant configuration key and a redacted endpoint; passwords and API keys are never printed.


## Setup security boundaries

Plain and noninteractive setup never start services on ports that already
answer and never contact a database held by another project's containers: they
reuse verified services, start Compose on free configured ports, or isolate
themselves on free random ports. Explicit flags keep their exact meaning.

Before any setup/development migration or initialization, the guard resolves the
actual PostgreSQL target (including connection-string overrides). Non-loopback
writes require an exact target acknowledgement, for example
`yarn setup --allow-remote-database=staging.example:5432/app_db`. A bare
`--allow-remote-database` prompts for that exact target only in a terminal;
unattended runs must provide it. Connection snapshots prevent a changed `.env`
from redirecting an already-authorized child command. Local reuse needs no flag.

Isolated modes generate independent random PostgreSQL, Redis and Meilisearch
credentials, never reuse configured remote credentials, and pin their images
(including the Testcontainers cleanup image) by verified multiarch digests.
Random stacks save their owned `OM_SETUP_LOCAL_*` values in ignored `.env` files
and reuse those values on later runs despite ambient remote URL overrides.
The new `mercato-local-v2-*` identity creates separate volumes from earlier
random stacks; old containers/data are retained and are not deleted or migrated.

Development Compose bindings default to `127.0.0.1`. An explicit
`INFRA_BIND_HOST` outside loopback additionally requires a Redis password and
matching Redis URLs. Random mode forces loopback regardless of that ambient
setting. Full application/container deployment Compose files retain their
existing bindings. Optional profiles not started by setup retain their existing
image policy; the setup services and OpenCode defaults are pinned.
