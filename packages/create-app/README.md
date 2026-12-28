# create-mercato-app

Create a new Open Mercato application with a single command.

## Quick Start

```bash
npx create-mercato-app my-app
cd my-app
yarn setup
```

`yarn setup` needs Node 24, Yarn 4 (`corepack enable`) and a running Docker engine. It checks Docker, starts PostgreSQL, Redis and Meilisearch from the app's `docker-compose.yml`, waits until they are healthy, then installs dependencies, migrates and initializes the database and starts the dev server. It copies `.env.example` to `.env` only when `.env` is missing and never overwrites it, so re-running is safe. Running PostgreSQL, Redis and Meilisearch yourself? Point `.env` at them and use `yarn setup --no-infra` (no Docker calls at all).

To start from a working app instead of the bare scaffold, create it from an [app template](https://modules.openmercato.com/templates) or from any GitHub repository that holds a standalone app:

```bash
npx create-mercato-app my-crm --template crm
npx create-mercato-app my-portal --template some-agency/b2b-portal#v1.0.0
npx create-mercato-app my-marketplace --app-url https://github.com/some-agency/ready-app-marketplace
```

## Usage

```bash
npx create-mercato-app <app-name> [options]
```

### Arguments

| Argument | Description |
|----------|-------------|
| `app-name` | Name of the application (creates folder with this name) |

### Options

| Option | Description |
|--------|-------------|
| `--app <name>` | Bootstrap an official Open Mercato ready app from `open-mercato/ready-app-<name>` |
| `--app-url <url>` | Bootstrap a ready app from a GitHub repository URL |
| `--template <slug \| owner/repo>[#ref]` | Create the app from an app template: a slug listed at [modules.openmercato.com/templates](https://modules.openmercato.com/templates) or any GitHub repository. See [App Templates](#app-templates) |
| `--keep-name` | With `--template`, keep the template's `package.json` `name` |
| `--preset <id>` | Select the `classic`, `empty`, `crm`, `wms`, or `wms-inventory` starter without prompting |
| `--agents <list>` | Set up `claude-code`, `codex`, `cursor`, a comma-separated subset, `all`, or `none` without prompting |
| `--skip-agentic-setup` | Skip the interactive agentic setup wizard |
| `--modules <list>` | Plan modules from the [Open Mercato Modules](https://modules.openmercato.com/) catalog, verified on this Open Mercato line. Prints the `yarn mercato module add` commands; installs nothing |
| `--module-picker` | Pick catalog modules interactively, with origin, license, level and any catalog warning shown first. Offered by default in a terminal when neither `--preset` nor `--modules` is given |
| `--no-module-picker` | Do not offer the catalog module picker |
| `--init-git` | Initialize a local Git repository after scaffolding |
| `--no-init-git` | Do not prompt for or initialize a local Git repository |
| `--registry <url>` | Custom npm registry URL |
| `--verdaccio` | Use local Verdaccio registry (http://localhost:4873) |
| `--help`, `-h` | Show help |
| `--version`, `-v` | Show version |

### Examples

```bash
# Create a new app using the public npm registry
npx create-mercato-app my-store

# Create an app from a listed app template
npx create-mercato-app my-crm --template crm

# Create an app from a GitHub repository at a tag
npx create-mercato-app my-portal --template some-agency/b2b-portal#v1.0.0

# Create an app from an external GitHub-hosted ready app
npx create-mercato-app my-marketplace --app-url https://github.com/some-agency/ready-app-marketplace

# Create a new app using a local Verdaccio registry
npx create-mercato-app my-store --verdaccio

# Create a new app using a custom registry
npx create-mercato-app my-store --registry http://localhost:4873

# Create a new app without the agentic setup wizard
npx create-mercato-app my-store --skip-agentic-setup

# Create a classic app with every supported AI coding-tool configuration
npx create-mercato-app my-store --preset classic --agents all

# Create a warehouse app with Sales order fulfillment
npx create-mercato-app my-warehouse --preset wms

# Create an inventory app with Catalog and WMS
npx create-mercato-app my-inventory --preset wms-inventory

# Set up only Claude Code and Codex
npx create-mercato-app my-store --agents claude-code,codex

# Opt in to the experimental validation/typecheck hook layer
npx create-mercato-app my-store --agents claude-code,codex --experimental-hooks-validator

# Create a new app and initialize a local Git repository
npx create-mercato-app my-store --init-git
```

## App Templates

An app template is a GitHub repository with a complete standalone app at its root. Listed templates are at [modules.openmercato.com/templates](https://modules.openmercato.com/templates). To save your own app as a template, use [create-mercato-template](https://github.com/open-mercato/create-mercato-template).

```bash
npx create-mercato-app <app-name> --template <slug | owner/repo>[#ref] [--keep-name]
```

- A slug is looked up in the template index (`templates.json`). `owner/repo` also works for a repository that is not listed, and for a private one when `GITHUB_TOKEN` is set. `#ref` is a branch, tag or commit.
- The CLI picks one commit and prints it before anything is downloaded: `Template: owner/repo@<sha> (<state>)`. The state is `verified`, `not verified`, `not listed, not verified` or `catalog status unknown, not verified` (the index could not be read). A `#ref` that points to another commit than the listed one prints `not verified, no catalog facts for <sha>`.
- A template on hold is refused with its reason, and there is no override. An unmaintained template works and prints its reason.
- The CLI warns and continues when the template is built on another Open Mercato line than the latest stable one (both lines are shown), and when it registers `@open-mercato/enterprise` modules on every start, which need an Open Mercato Enterprise license. A dependency on that package with its modules behind a flag such as `OM_ENABLE_ENTERPRISE_MODULES` (as in the stock scaffold) prints nothing; when `src/modules.ts` cannot be read, the CLI says the license may be needed but could not be confirmed.
- `--template` cannot be combined with `--app`, `--app-url`, `--modules`, `--module-picker`, `--agents`, `--experimental-hooks-validator` or a `--preset` other than `classic`. The module picker and the agentic setup wizard are not offered. `--registry` and `--verdaccio` do not apply: the app keeps the registry settings of its own `.yarnrc.yml`.
- The app is copied as it is, with three changes: the `package.json` `name` becomes the app name (unless `--keep-name`), `package.json` gets an `openMercatoTemplate` field with the repository, ref and commit, and the root `mercato-template.json` is removed.
- If the import fails, the CLI removes the directory it created.
- The next steps depend on the scripts in the created app's `package.json`. With `setup` and `infra:up` (apps scaffolded since `yarn setup` starts Docker), they are `yarn setup` and the `yarn setup --no-infra` alternative for your own services, like a normal scaffold; `cp .env.example .env` and the env keys come first only when the template declares keys. With `setup` but no `infra:up`, they are `cp .env.example .env`, the env keys, `docker compose up -d` (or a note to start PostgreSQL, Redis and Meilisearch yourself) and `yarn setup`. With neither, they are `cp .env.example .env`, the env keys, `yarn install`, `yarn initialize` and `yarn dev`.

Set `OM_TEMPLATES_URL` to read another index, for example a local copy. It must be an `https` URL, or `http` on `localhost`, `127.0.0.1` or `[::1]`.

## Ready App Behavior

- `--app <name>` resolves to `open-mercato/ready-app-<name>` and fetches the exact tag `v<create-mercato-app version>`
- `--app-url <url>` only supports GitHub repository URLs in v1 and honors `/tree/<ref>` when present
- `--app` and `--app-url` are mutually exclusive
- `--skip-agentic-setup` skips only the interactive agentic setup wizard
- Imported ready apps are copied as raw source snapshots: the CLI does not rewrite dependency versions, package names, or application source files. `--template` makes the three changes listed under [App Templates](#app-templates)
- Imported ready apps skip the interactive agentic setup wizard; if you want agentic tooling later, run `yarn mercato agentic:init` inside the generated app
- `--agents` is only supported for bare scaffolds; use `yarn mercato agentic:init` after importing a ready app
- Imported ready apps must not contain `.template` files; the scaffold fails closed if template files are found
- When `open-mercato/ready-app-<name>` does not exist, the `--app` error points to app templates
- Every import (`--app`, `--app-url` and `--template`) is inspected before the app directory is created: the download is at most 64 MiB, the archive holds at most 10,000 entries and 128 MiB unpacked, and only files and directories are allowed. A link, a special file, an absolute path or a `..` segment stops the import and names the path

## Standalone AI Harness

A bare scaffold can install a standalone-specific AI development harness for Claude Code, Codex, Cursor, or any selected subset. It combines a compact task router, module/task guides, local skills, an integrity-pinned subset of `open-mercato/skills`, exact installed-framework context, and a reproducible evaluation catalog.

The gate-evidence hooks that record validation outcomes and require a newer passing typecheck after source edits are experimental and disabled by default. Opt in with `--experimental-hooks-validator` during creation or `yarn mercato agentic:init`, or set `OM_HARNESS_EXPERIMENTAL_HOOKS_VALIDATOR=1` before setup. The explicit flag takes precedence over the environment default.

### Install or refresh skills

Agentic setup attempts installation automatically. Re-run it after cloning, after an offline setup, or when selecting another tier:

```bash
yarn install-skills --list
yarn install-skills
yarn install-skills --with automation # opt in to loop/issue/release-maintenance workflows
```

The default is the 13 local core skills plus the 15-skill dependency-closed daily external tier. Advanced loop engines, issue authoring, and upgrade-note maintenance stay opt-in through `--with automation` (or `--all`). `.agents/skills/` is canonical; Claude Code receives compatibility links. The installer downloads the exact pinned `open-mercato/skills` archive, copies only individually hash-attested skill directories, and never executes archive or package-runner code. It activates the selected external set as one transaction: any failure restores the complete previous set before local installation continues. It preserves unknown user-owned skills and quarantines stale or modified installer-owned content.

### Upgrade an existing generated harness

After upgrading Open Mercato, refresh generated harness assets without overwriting local context:

```bash
yarn mercato agentic:init --update-harness
```

The ownership-aware update replaces unchanged generated files, recreates missing owned files, and refreshes the manifest atomically. Modified or unknown files remain in place; exact generated-path conflicts get an adjacent `.incoming` candidate. Managed paths are resolved below the canonical app root and a symlinked ancestor is rejected before publication. Use `--force` only when intentionally replacing known generated targets. External skill installation is a separate retryable phase, so offline installation does not roll back the harness update.

### Resolve installed framework context

Use the escape hatch when the routed guides do not contain an exact contract. It resolves the package versions selected by the app and their source/`AGENTS.md` chain without bulk-loading dependencies:

```bash
yarn framework:context --module customers --query makeCrudRoute
yarn framework:context --package @open-mercato/ui --query CrudForm
yarn framework:context --root
```

Bounded snapshots are written under ignored `.ai/framework-context/`; warnings make degraded dist/type-only context explicit.

### Evaluate and maintain the harness

Use deterministic checks during development:

```bash
yarn harness:validate --case OMH-009
yarn harness:validate --family testing
yarn harness:validate --all
```

`harness:validate --all` is the deterministic catalog gate, not the full release suite. Authenticated `--runner codex` / `--runner claude` live routing uses host filesystem containment on macOS (`sandbox-exec`) and Linux (Bubblewrap). The model gets no shell, process, environment, discovery, browser, or network tool: both CLIs receive only an evaluator-owned, `env -i` MCP server for exact-path reads and case-allowlisted writes. The selected app is intentionally readable through that narrow tool, so use a fresh or otherwise non-sensitive generated app. macOS `sandbox-exec` can enforce network-free lanes but cannot isolate loopback from the host; native macOS and Windows must use a contained Linux VM/container with Bubblewrap for the complete release gate.

Run the full matrix once per Open Mercato release from a fresh scaffold:

```bash
yarn install-skills
yarn harness:release --runner codex --prepare-targets /absolute/empty-release-targets --acknowledge-writes
```

The target directory must be absolute, new or empty, and outside the controller app. Select one blocking primary runner with `--runner codex` or `--runner claude`; it owns all 256 routing cases and every writable/review lane, with no per-case fallback. Optionally add the different authenticated runner through `--portability-runner` for the exact 49-case representative read-only lane. Omitting it is valid and recorded as not requested; once requested, its failures are blocking. Use a fresh, sanitized controller: automatic preparation fails before copying `.env`/`.env.*` local configuration (safe example/sample/template files remain allowed), credential files, or private-key files. The complete gate requires Linux with trusted system Bubblewrap (`bwrap`) and user namespaces because its Playwright API/browser lanes need a loopback namespace isolated from the host. Preflight rejects untrusted/no-op/pass-through executables and proves isolated loopback plus a capability-free payload before target preparation, provider invocation, or writes; native macOS and Windows therefore fail closed. The command also fails closed when a required runner, browser, or test runtime is unavailable. The 256-case catalog includes 93 framework-neutral business prompts and 49 writable implementation/regression cases (19.2%). The release command runs live routing, writable trusted oracles, per-target `generate`/`typecheck`/`lint`/`build`, any declared generated test, and isolated generated-code review for every writable result. Foundation and target validation—including `yarn build`—receive a minimal environment with network access denied, and persisted diagnostics redact sensitive environment values and URL userinfo. Test-authoring coverage executes a Jest unit test plus Linux/Bubblewrap loopback-only Playwright API and browser tests through fixed controller-owned commands against a read-only target; runtime reports must attest at least one passed test and zero skipped, todo, focused, flaky, or expected-failure tests. The suite then writes a schema-valid sanitized mode-`0600` report under `.ai/harness/results/` with the selected primary and optional portability runner policy.

Use the bundled `om-evolve-harness` skill to add a real case: reproduce failure first, select one smallest knowledge owner, run any generated unit/integration tests plus target checks, require code review, and finish with the full release suite. Open Mercato framework maintainers use the monorepo-only `$om-refresh-standalone-harness --from <ref> --to <ref>` workflow for every release range and retain its sanitized maintenance report.

For normal app changes, describe the business outcome directly or use the installed spec workflow for multi-phase work. Before handoff, run `yarn generate`, the smallest affected unit/integration tests, `yarn typecheck`, `yarn lint`, and `yarn build` as appropriate; applying migrations still requires explicit approval.

## Git And GitHub

Interactive scaffolds ask whether to initialize a local Git repository after the app is created. Non-interactive scaffolds skip Git initialization unless `--init-git` is passed.

To publish the generated app to GitHub after creation:

```bash
cd my-app
git add -A
git commit -m "Initial commit"
gh repo create --source=. --remote=origin --push
```

If you did not initialize Git during scaffolding, run this first:

```bash
git init -b main
```

Without GitHub CLI, create an empty repository on GitHub and connect it manually:

```bash
git remote add origin https://github.com/<owner>/<repo>.git
git push -u origin main
```

The standalone dev splash also exposes a GitHub publishing panel after `yarn dev` when `gh` is installed.

## After Creating A Bare Scaffold

1. Navigate to your app directory:
   ```bash
   cd my-app
   ```

2. Fast path:
   ```bash
   yarn setup
   ```
   It first checks the Docker CLI, the Compose v2 plugin and the engine, refuses ports that another process already holds (PostgreSQL `5432`, Redis `6379`, Meilisearch `7700`; change them with `POSTGRES_PORT`, `REDIS_PORT`, `MEILISEARCH_PORT` in `.env`, and keep the port in `DATABASE_URL` in step), starts the containers and waits for their healthchecks. Only then does it install dependencies, generate, migrate, initialize (the first run seeds data and prints the admin credentials; later runs keep the existing database) and start the dev server. When something is missing it stops before any database step and says what to fix. It never installs Docker or asks for sudo.

   If you need to reset and initialize from scratch instead (deletes local data):
   ```bash
   yarn setup --reinstall
   ```
   Alias:
   ```bash
   yarn setup:reinstall
   ```

   To run several persistent local apps against the same PostgreSQL server, pass an optional database-name override. The flag is purely additive — omitting it preserves existing behavior.

   ```bash
   # explicit name; .env is updated by default after a confirmation prompt
   yarn setup --database-name=client_a

   # bare flag derives the database name from the current directory name
   yarn setup --database-name

   # one-off run that only injects DATABASE_URL into the current child env
   yarn dev --database-name=review_1720 --no-update-env
   ```

3. Using your own PostgreSQL, Redis and Meilisearch instead of Docker:
   ```bash
   cp .env.example .env
   # Point DATABASE_URL (and the Redis/Meilisearch settings) at your services
   yarn setup --no-infra
   ```
   `--no-infra` makes no Docker calls and keeps the URLs from your `.env`. It also works with `setup:classic`, `setup:reinstall` and `setup:reinstall:classic`.
   `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` stays empty in the copied `.env`: on a fresh, empty database `yarn setup` (or `yarn initialize`) generates a key into `.env`. Keep that key — data encrypted with it is unreadable without it.

4. Local infrastructure on its own:
   ```bash
   yarn infra:up                    # start the containers and wait until they are healthy
   yarn infra:down                  # stop them; data volumes are kept
   yarn infra:down --volumes --yes  # stop them and DELETE the local database and search data
   ```

5. Day to day:
   ```bash
   yarn dev
   ```
   Run `yarn infra:up` first if the containers were stopped. On native local runs, `yarn dev` opens the standalone splash screen on `http://localhost:4000` by default, shows live startup progress, and keeps routine logs folded. While the app is still starting, the `Start building with Cezar` button opens [Cezar](https://github.com/open-mercato/cezar) for the project by running `npx cezar-run` in a new terminal. Once the app is ready, the splash can also:
   - launch supported coding tools by hovering `Start building with Cezar` or using its dropdown toggle
   - create or publish a GitHub repository through `gh` when `OM_DEV_CREATE_GIT_REPO_FLOW` is enabled and GitHub CLI is installed

6. Manual alternative (the steps `yarn setup` runs for you, against services you started yourself):
   ```bash
   cp .env.example .env
   yarn install
   yarn generate
   yarn db:migrate
   yarn initialize
   yarn dev
   ```
   `yarn initialize` generates `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` into `.env` when the copied key is empty and the database is fresh. Keep that key: data encrypted with it is unreadable without it.

7. Full Docker stack (the app runs in a container too):
   ```bash
   cp .env.example .env
   yarn install
   docker compose -f docker-compose.fullapp.dev.yml up --build
   ```
   Or for the production-style stack:
   ```bash
   cp .env.example .env
   yarn install
   docker compose -f docker-compose.fullapp.yml up --build
   ```
   The production-style stack never generates a key: set `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` (for example `openssl rand -hex 32`) or `VAULT_ADDR` and `VAULT_TOKEN` in `.env` first.
   Run `cp .env.example .env` and `yarn install` before either Docker command. Skipping those preparation steps can cause the stack to fail during startup.

## After Importing A Ready App

For an app created with `--template`, follow the next steps the CLI prints. They match the scripts the app has: `yarn setup` for an app with `setup` and `infra:up`, the services first and then `yarn setup` for an older `setup`, otherwise the steps below. The env keys the template declares are listed with them.

1. Navigate to your app directory:
   ```bash
   cd my-app
   ```

2. Install dependencies:
   ```bash
   yarn install
   ```

3. Initialize the application:
   ```bash
   yarn initialize
   ```

4. Start the development server:
   ```bash
   yarn dev
   ```

5. If you want standalone agentic tooling later:
   ```bash
   yarn mercato agentic:init
   ```

## Requirements

- Node.js 24 or later
- PostgreSQL database
- Yarn (recommended) or npm
- GitHub CLI (`gh`) is strongly recommended if you want to use the splash-based GitHub repository publish flow

## Recommended Local Tooling

The standalone dev splash works best when you install the recommended Git and AI tooling up front.

### Required for GitHub publish from the splash

- GitHub CLI (`gh`) lets the standalone splash create or publish a GitHub repository once the app is ready.
- Install docs: <https://cli.github.com/>
- After installation, authenticate once with:

```bash
gh auth login
```

### Recommended AI coding tools

- Codex CLI is the recommended OpenAI terminal workflow for the splash agent dropdown.
  - Install guide: <https://developers.openai.com/codex/cli>
  - Install command:

```bash
npm i -g @openai/codex
```

- Claude Code is the recommended Anthropic terminal workflow for the splash agent dropdown.
  - Install guide: <https://code.claude.com/docs/en/setup>
  - Native installer:

```bash
curl -fsSL https://claude.ai/install.sh | bash
```

- Visual Studio Code is the recommended general-purpose editor for standalone Open Mercato apps.
  - Download and install: <https://code.visualstudio.com/Download>

- Cursor is a recommended AI-first editor if you prefer an IDE workflow over a terminal-only CLI workflow.
  - Download and install: <https://cursor.com/download>

## Dev Splash Environment Variables

The standalone compact dev runtime supports these splash-related environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `OM_DEV_SPLASH_PORT` | `4000` | Port used by the splash page. Use `random` or `0` for an ephemeral free port. |
| `OM_DEV_AUTO_OPEN` | `1` | Set to `0` to keep the splash from opening automatically in a browser. |
| `OM_DEV_CREATE_GIT_REPO_FLOW` | `true` | Enables the standalone splash GitHub publish panel. Set to `false` to hide it. |
| `OM_ENABLE_CODING_FLOW_FROM_SPLASH` | `true` | Enables the `Start coding with AI` splash menu and the `Start building` (Cezar) button. Set to `false` to hide both. |
| `OM_DEV_SPLASH_VSCODE_PATH` | auto-detect | Optional path override for the VS Code CLI used by the splash coding menu. |
| `OM_DEV_SPLASH_CURSOR_PATH` | auto-detect | Optional path override for the Cursor CLI used by the splash coding menu. |
| `OM_DEV_SPLASH_CLAUDE_CODE_PATH` | auto-detect | Optional path override for the Claude Code CLI used by the splash coding menu. |
| `OM_DEV_SPLASH_CODEX_PATH` | auto-detect | Optional path override for the Codex CLI used by the splash coding menu. |

## Test Locally From The Monorepo

If you are developing `create-mercato-app` inside the Open Mercato monorepo, use a local Verdaccio registry to validate the standalone scaffold. Both paths below use Verdaccio.

Optional one-time setup if you want npm auth stored for Verdaccio:

```bash
yarn registry:setup-user
```

### Fast path via root scripts

Use the root scripts when you want the quickest repeatable flow.

### Scaffold-only smoke test

From the monorepo root:

```bash
yarn test:create-app
```

What it does:
- starts Verdaccio if needed
- republishes the current branch packages to Verdaccio
- scaffolds a fresh standalone app configured for that local registry
- installs dependencies in the generated app
- opens a shell in the generated app directory when run interactively
- prints the generated app path so you can continue there manually or rerun non-interactively

If you want to keep the smoke test non-interactive:

```bash
yarn test:create-app --no-shell
```

### Full standalone integration parity

To run the same ephemeral standalone integration flow used for CI-style parity checks:

```bash
yarn test:create-app:integration
```

What it does:
- starts Verdaccio if needed
- republishes the current branch packages to Verdaccio
- scaffolds a temporary standalone app configured for that registry
- installs the standalone app from Verdaccio, including enterprise for the parity run
- runs the standalone app's ephemeral integration suite via `yarn test:integration:ephemeral`

This command requires Docker because the ephemeral integration environment boots the standalone app and its services.

### Manual Verdaccio workflow

Use this path when you want to keep a standalone app around and iterate on it directly.

```bash
docker compose up -d verdaccio
yarn registry:publish
node packages/create-app/dist/index.js /tmp/my-test-app --verdaccio
cd /tmp/my-test-app
yarn install
yarn setup
```

To rerun against newly published packages in an existing standalone app:

```bash
cd /tmp/my-test-app
rm -rf node_modules .mercato/next
yarn install
yarn dev
```

## Privacy and GDPR

Before deploying an Open Mercato app that processes personal data, review the [GDPR deployment guides](https://docs.openmercato.com/deployment/gdpr/). The guides cover production hardening, data subject requests, retention, backup restore, breach response, and tenant offboarding.

## Learn More

For more information about Open Mercato, visit:
- [GitHub Repository](https://github.com/open-mercato/open-mercato)
- [Documentation](https://docs.openmercato.com)
