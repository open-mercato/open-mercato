# CRM performance harness — runbook

Repeatable load tests for the CRM (`customers`) and every module a CRM request touches.
Spec: [`.ai/specs/2026-11-26-crm-performance-test-plan.md`](../.ai/specs/2026-11-26-crm-performance-test-plan.md).
Contracts between the seeder, k6 and the scripts: [`docs/contracts.md`](docs/contracts.md). Agent rules: [`AGENTS.md`](AGENTS.md).

The goal is exploration and a baseline, not pass/fail. Thresholds are reference lines; only the safety
aborts (run-wide error rate > 20% for 2 min, or p95 > 30 s) stop a run.

### How this stack differs from a default install

Every number is for this configuration, not for `docker compose -f docker-compose.fullapp.yml up`:
the app, the queue worker and the scheduler run as three containers on BullMQ (`QUEUE_STRATEGY=async`; a default
install runs one process with the local queue), Postgres is tuned (`shared_buffers`, `work_mem`, `random_page_cost=1.1`,
`max_connections`) and loads `pg_stat_statements` and `auto_explain` (plans without per-node timing), OTLP telemetry is on,
vector auto-indexing is off, and a Caddy proxy with an access log sits in front of the app. Name this configuration next to
any number taken from a report.

## Quickstart for a new tester (or the agent guiding them)

**Decided setup:**
- The app runs on **one VPS** (`vps-8c16g`: 8 shared vCPU / 16 GB / 301 GB).
- The load is generated **from the tester's laptop** over the internet. There is no generator VPS.
- Everything is driven from the laptop with `perf/bin/perf`. Commands reach the VPS over SSH, and the tester never works on the VPS by hand except for the one-time provisioning.

**Collect these first.** An agent asks for them before running anything:
1. VPS public IP, the SSH user, and confirmation that the tester's SSH key works (`ssh -o BatchMode=yes <user>@<ip> true`).
2. Whether the vCPUs are dedicated, and the disk type. These go into `config/hardware.md`, row `vps-8c16g`.
3. The tester's public IP (`curl -s https://ifconfig.me`), for the VPS firewall rule.
4. The laptop that will be used for **every** run of the round, and where it will be (wired and no VPN is recommended). This becomes `GENERATOR_LOCATION`.

**Laptop prerequisites:**
- Docker Desktop (or Docker Engine) with the compose plugin,
- Node.js 20+, bash, an SSH client,
- a clone of this branch,
- ~5 GB free for the k6 image and results.

**VPS prerequisites:**
- Ubuntu 24.04, Docker Engine 24+ with the compose plugin, Node.js 20+,
- a `perf` user in the `docker` group,
- this branch cloned at `SUT_REPO_DIR`.

**Order of work.** Do not skip steps; the quickstart is only a map.
1. Phase 0 and 1 below, steps 1–7:
   - confirm the hardware,
   - set the firewall,
   - prepare the VPS,
   - create the target file,
   - generate the secrets, **edit `sut.local.env` and push it again**,
   - open the SSH tunnel,
   - `build` + `up`, then the exposure check.
2. Phase 3, tier S: seed and snapshot.
3. Phases 4–5 on S: smoke, then baseline twice.
4. Phase 3, switch to M: remove S, then seed and snapshot M.
5. Phases 4–9 on M.
6. Phase 10: the round report comparing S and M.

**Same laptop as an earlier local run?** If this laptop ran the Phase 2 local validation before, move its state aside first: `mv perf/.state perf/.state-local && mv perf/config/sut.local.env perf/config/sut.local.env.local`. `perf/bin/perf` refuses to use state that belongs to another target.

Grafana is at http://127.0.0.1:13300 while the SSH tunnel is open.

## Layout

| Path | What |
|---|---|
| `bin/perf` | Entrypoint (bash → `scripts/cli.mjs`, Node ≥ 20, no npm dependencies) |
| `config/` | `target.example.env`, `sut.example.env`, `hardware.md`, `tiers.json`, `workload.json` |
| `sut/compose.perf.yml` | Overlay on `docker-compose.fullapp.yml`: async queue, `worker` + `scheduler` containers, Postgres flags, Caddy `tls`, Mailpit |
| `monitoring/` | Prometheus, Grafana (6 provisioned dashboards), node-exporter, cAdvisor, postgres/redis exporters, OTLP collector |
| `generator/` | Pinned `grafana/k6:1.8.2-with-browser` compose service |
| `k6/` | Journeys and scenarios (`smoke`, `baseline`, `mixed`, `interference`, `browser`) |
| `scripts/` | Orchestration, `provision-users`, `calibrate`, `pg-snapshot`, `report`, `compare`, `build-dashboards` |
| `data/<tier>/` | `manifest.json` + `catalog.json` from the seeder (gitignored) |
| `.state/` | Tenant, user pool, snapshot and restore markers (gitignored, mode 700) |
| `results/<run-id>/` | `run.json`, `report.md`, `report.json` committed; `raw/` gitignored |

Compose project `om-perf`, `DEPLOY_ENV=perf`, network `mercato-network-perf-v2`. Files, in order:
`docker-compose.fullapp.yml`, `perf/sut/compose.perf.yml`, `perf/monitoring/compose.monitoring.yml`, env file `perf/config/sut.local.env`.

### Deviation from the spec: TLS

TLS is terminated by a small Caddy service `tls` (in `sut/compose.perf.yml`), not by the Traefik overlay.
The stock overlay needs Let's Encrypt plus a customer-domain forward-auth middleware that adds a request
per request. Caddy uses `tls internal` (its own local CA; `up` copies the root to `perf/.state/caddy-root.crt` and the Node scripts verify TLS against it; k6, which cannot load a custom CA, runs with `INSECURE_TLS=1` and browser VUs with
`ignoreHTTPSErrors`) or, with `PERF_TLS_CADDYFILE=Caddyfile.domain`, an ACME certificate for `PERF_TLS_DOMAIN`.
The `app` port is never published; Caddy publishes `PERF_TLS_BIND:PERF_TLS_PORT` (default `127.0.0.1:8443`).
Caddy also exports server-side request durations (`caddy_http_request_duration_seconds`) to Prometheus, and writes a JSON
access log (one line per request, headers and client addresses removed) that carries the k6 endpoint tag from the
`X-Perf-Tag` request header. The report builds the server-side per-endpoint durations from that log.

## Prerequisites

- Docker Engine 24+ with the compose plugin 2.24+ (`!reset`/`!override` tags), Node.js 20+, bash. Secrets are generated with `node:crypto` (no openssl needed).
- Disk on the SUT, measured at S (see `config/hardware.md` → Disk budget). Only one tier is kept on disk at a time:

  | Tier | Disk needed | Note |
  |---|---|---|
  | S | ~45–50 GB | |
  | M (100k) | ~70 GB | |
  | L | ~540 GB | **does not run on `vps-8c16g`** (301 GB disk) |
- Local laptop validation: Docker Desktop with ≥ 8 vCPU, ≥ 16 GB RAM and ≥ 40 GB free in its virtual disk.
- VPS: SSH key access from the tester's laptop, reachable non-interactively (`ssh -o BatchMode=yes`).

## Safety rules (read first)

1. Only targets in `perf/config/target.local.env`. The first state-changing command on a new target needs `--yes-this-is-a-perf-target`.
2. Never point the harness at a shared, staging or production stack. It seeds, mutates and overloads it.
3. Phases run one at a time. Restore before every load phase (`run` refuses otherwise).
4. Secrets live only in `perf/config/sut.local.env` and `perf/.state/` (gitignored). Reports redact env values.

## Phase 2 — local validation (tier S, laptop) — done on 2026-11-26

This phase checks the harness, not the app. Its numbers are not baseline numbers, and every report is marked `local-validation`.
It was completed once; repeat it only after changing the harness. The sequence is kept here for that purpose.

**It has to be repeated now.** The harness changed on 2026-12-03 (index coverage at snapshot time, restore checks and the
database marker, image revision label, run-wide safety watchdog, per-request step tags, proxy access log, server-side
durations in the report). These changes passed unit tests and local checks of the k6 tagging, the Caddy log and the k6
stop signal, but **no seed, snapshot, restore or run has used them on a stack yet**.

```bash
cp perf/config/target.example.env perf/config/target.local.env   # defaults target the local stack
perf/bin/perf init-secrets                                        # writes perf/config/sut.local.env (mode 600)
perf/bin/perf build                                               # docker compose build app (15–40 min)
perf/bin/perf up --yes-this-is-a-perf-target                      # first boot runs mercato init: 1–15 min
perf/bin/perf tenant                                              # measured tenant via `mercato auth setup --json` + `mercato seed:defaults`
perf/bin/perf users                                               # 200 users + staff team members: ~1 min
perf/bin/perf seed --background --tier S                          # 2 background tenants × 5%: ~2 min
perf/bin/perf seed --tier S                                       # seed-perf + reindex + Meilisearch + VACUUM: ~25 min
perf/bin/perf snapshot --tier S                                   # ~1 min
perf/bin/perf lint                                                # k6 inspect of every scenario

perf/bin/perf restore --tier S && perf/bin/perf run smoke --label local
perf/bin/perf restore --tier S && perf/bin/perf run baseline --samples 20 --label local
perf/bin/perf restore --tier S && perf/bin/perf run step --profile mini --label local
perf/bin/perf restore --tier S && perf/bin/perf run browser --label local
```

UIs (loopback only):

| UI | Address |
|---|---|
| Grafana | http://127.0.0.1:3300 (anonymous viewer; admin password in `sut.local.env`) |
| Prometheus | http://127.0.0.1:9090 |
| Mailpit | http://127.0.0.1:8025 |
| App | https://localhost:8443 |

## Phase 0 and 1 — VPS provisioning (laptop → VPS)

The load comes from the tester's laptop over the internet, so plan for these four things:
- **Network time in every sample.** Every k6 latency includes the laptop → VPS round-trip time and its jitter.
  - `run` measures that round-trip time before and after each run.
  - The report shows **server-side durations per endpoint** from the proxy access log (measured on the VPS, no generator network in them), next to the k6 numbers. Compare rounds on these. The Prometheus row "Proxy latency histogram p95 (all traffic, 10 s cap)" is a coarse cross-check only.
  - The report flags the run when the network was noisy: RTT p95 > 1.5 × p50 + 10 ms, the p50 moved by more than max(3 ms, 10%) between the two calibrations, the p95 doubled, or a calibration request failed.
  - Subtracting the RTT from k6 latencies is **not** a correction. `compare` counts a tag as changed only when both agree, and uses the server-side column once both runs have it.
- **One generator location per round.** Use the same laptop, from the same place, over the same connection (wired and no VPN is recommended; round 1 used Wi-Fi through a VPN exit node), with no sleep. Keep `GENERATOR_LOCATION` identical; `compare` refuses runs from different locations.
- **The laptop is the generator's ceiling.** About 200 protocol VUs are fine. Keep browser VUs at 2–5.
  - If k6 reports `dropped_iterations`, or the laptop's CPU stays above 70%, that step is invalid.
  - Close heavy applications during a run.
- **Long runs.** The soak (4–8 h) needs the laptop awake, plugged in and connected for the whole time.

Steps:

1. **Confirm the hardware.** Fill the `vps-8c16g` row of `config/hardware.md`: whether the vCPUs are dedicated, the disk type, the OS.
2. **Set the firewall** in the provider's cloud firewall. Docker bypasses `ufw`, so `ufw` rules do not protect published ports.
   - Allow SSH from the tester's IP.
   - Allow `PERF_TLS_PORT` (8443) **from the tester's public IP only**.
   - Nothing else is reachable. Grafana, Prometheus and Mailpit stay on the VPS loopback and are reached through SSH tunnels.
3. **Prepare the VPS:** install Docker and Node.js, create the `perf` user in the `docker` group, and clone this branch at the chosen commit into `SUT_REPO_DIR`.
4. **Create the target file on the laptop:** `cp perf/config/target.laptop-vps.example.env perf/config/target.local.env` and fill in the `<...>` values.
   On a Linux laptop, set `GENERATOR_NETWORK=host` and `PROM_RW_URL=http://127.0.0.1:19090/api/v1/write` instead.
5. **Generate the secrets.** `perf/bin/perf init-secrets` on the laptop generates them and pushes `sut.local.env` to the VPS.
   - Edit `perf/config/sut.local.env` on the laptop: copy the `vps-8c16g` column of `config/hardware.md`.
   - Set `PERF_TLS_BIND=0.0.0.0`, `PERF_TLS_HOST=<sut-public-ip>`, `APP_URL=https://<sut-public-ip>:8443` and `PERF_APP_ALLOWED_ORIGINS=https://<sut-public-ip>:8443`.
   - Run `init-secrets` again to push the edited file.
6. **Open the tunnel** for the whole session, in a second terminal on the laptop. It carries k6 remote write and the report queries:
   `ssh -N -L 19090:127.0.0.1:9090 -L 13300:127.0.0.1:3300 perf@<sut-public-ip>`.
   - Grafana is then at http://127.0.0.1:13300.
   - Leave this tunnel open whenever you `run`, `report` or `compare`. During a run the safety watchdog reads k6's metrics through it; when it cannot read them for 4 minutes it stops the run.
7. **Check exposure.** `perf/bin/perf build`. **Then free the build cache on the VPS:** `ssh perf@<sut-public-ip> docker builder prune -af`. The cache takes 10–20 GB, and the M tier needs that space on a small disk (the 301 GB disk of `vps-8c16g` has room, but the cache is never needed again). Then run `perf/bin/perf up --yes-this-is-a-perf-target`. Then, from a host other than the tester's laptop, run `nmap -Pn -p- <sut-public-ip>`: it must show only SSH. From the laptop, `curl -sk https://<sut-public-ip>:8443/api/healthz` must return 200.

### Generator on a VPS (optional, instead of the laptop)

A VPS can run k6 in place of the laptop. It removes the Wi-Fi and VPN noise that every round 1 report flagged. Nothing in the harness changes except the target file and where the commands run.

- **Requirements.** 4 vCPU and 8 GB RAM are enough for protocol load (about 200 VUs are fine; the profiles go to about 46). Linux with Docker Engine, the compose plugin and Node.js (the prerequisites below say 20+; every round so far ran on 24.22.3 and nothing older was tried, so install 24.x like the repo root requires). Keep browser VUs at 2–5. Prefer dedicated vCPUs; with shared ones read the generator CPU and steal in the report. It must be a different machine from the SUT.
- **Candidate.** Row `vps-4c8g` of `config/hardware.md` (4 vCPU EPYC-Milan, 8 GB, 100 GB NVMe). Round trip to the SUT measured with `ping -c 100`: avg 44.6 ms, jitter 0.27 ms, no loss.
- **Setup on the generator.**
  1. Clone this branch, then `cp perf/config/target.laptop-vps.example.env perf/config/target.local.env` and fill in the `<...>` values.
  2. Set `GENERATOR_NETWORK=host` and `PROM_RW_URL=http://127.0.0.1:19090/api/v1/write`.
  3. Set `GENERATOR_LOCATION` to a fixed name for this machine (for example `vps-4c8g-<provider>`) and never change it within a round.
  4. Give the generator its own SSH key for the `perf` user on the SUT. Do not copy the laptop key.
  5. In the SUT's cloud firewall allow `PERF_TLS_PORT` and SSH from the **generator's** public IP instead of the laptop's.
  6. Open the tunnel from the generator: `ssh -N -L 19090:127.0.0.1:9090 -L 13300:127.0.0.1:3300 perf@<sut-public-ip>`. Run it in `tmux` or `screen` so a dropped SSH session does not kill a long run.
- **Comparability.** `compare` refuses runs from different generator locations, from different snapshots, and any run that did not exit cleanly, so round 1 (laptop) cannot be compared with runs from the VPS. Repeat the baseline (and smoke) from the VPS first, and compare later runs against that.
- **Check after the first run.** `dropped_iterations` is 0, the generator CPU stays under 70% and its steal is low. Otherwise the step is invalid.

## Phase 3 — datasets on the VPS (S first, then M)

**One tier is seeded at a time:** run the S phases first, then switch to M (round 1 kept the S backups on the 301 GB disk of `vps-8c16g`). **Tier L cannot run on `vps-8c16g`** (≈ 540 GB of disk; see `config/hardware.md`).

1. **Tier S.** Run `build` (it labels the image with the checkout revision; a run on an unlabelled image records `gitShaSource: checkout`), then `tenant`, `users`, `seed --background --tier S`, `seed --tier S`, `snapshot --tier S`.
   - `snapshot` needs every background tenant of the tier, an idle queue, and a passing index coverage check for all tenants (each record has an `entity_indexes` row; the searchable types have `search_tokens`). It runs `VACUUM (ANALYZE)` itself, so the planner statistics travel inside the copy. It prints the sizes of `entity_indexes` and `search_tokens`; record them.
   - Record the seed, snapshot and restore durations in `config/hardware.md`.
   - Verify a restore round trip: `restore --tier S`, then compare row counts against the `seed-perf` manifest and the catalog.
2. **Run Phases 4–5 on S** (smoke, then baseline twice). These give the S-versus-M comparison on the same hardware.
3. **Switch to M:** `perf/bin/perf down --volumes --purge-secrets`, `ssh perf@<sut-public-ip> docker volume rm meili_s_template`, then `up`, `tenant`, `users`, `seed --background --tier M`, `seed --tier M`, `snapshot --tier M`.
   M seeding takes about an hour. Run it inside `tmux` on the laptop, or keep the laptop awake.
4. **Verify the M restore round trip** the same way as for S.

## Phases 4–9 — measurement runs

Every phase is `restore` then `run`. Phases never overlap. `<T>` is the tier currently on disk: S during the S pass (Phases 4–5 only), then M (Phases 4–9).

| Phase | Command | Duration | Exit criteria |
|---|---|---|---|
| 4 smoke (S, then M) | `perf/bin/perf restore --tier <T> && perf/bin/perf run smoke --tier <T>` | ~10 min (5 min load + restore and report) | 0 unexpected errors; every journey and tag has samples |
| 5 baseline (S, then M) | `perf/bin/perf restore --tier <T> && perf/bin/perf run baseline --tier <T> --label r1` (twice per tier; `r2` for the second run) | 30–60 min | ≥ 50 samples per tag after warmup; server-side p50 of the two runs within 10% (`compare`; raw k6 p50 cannot carry this rule when the RTT moved) |
| 6 step (M) | `perf/bin/perf restore --tier M && perf/bin/perf run step --tier M` | ~65 min | saturation step identified (its **target** VUs are the knee), or 200 VUs reached |
| 7 interference (M) | `perf/bin/perf restore --tier M && perf/bin/perf run interference --tier M --knee <VUs>` | ~35 min | read p95 delta vs control, bulk completion time, queue backlog reported |
| 8 stress (M) | `perf/bin/perf restore --tier M && perf/bin/perf run stress --tier M --knee <VUs>` | ~35 min | recovery to the Phase 6 25-VU values within 5 min, or the failure mode documented |
| 9 soak (M) | `perf/bin/perf restore --tier M && perf/bin/perf run soak --tier M --knee <VUs>` | 4–8 h | heap, RSS, connections, queue depth, Redis memory flat or the leak quantified |

`--knee` is the target VU count of the saturation step from the Phase 6 report (omit it when no knee was found; the profiles fall back to 300/400/600 and 50 VUs).
`--exclude-journeys a,b` removes journeys from the mix (recorded in `run.json`; `compare` flags runs whose parameters differ).
Each run writes `perf/results/<date>-<tier>-<scenario>-<label>/` with `run.json`, `report.md`, `report.json` and `raw/`.

What `run` does: checks the target confirmation, the restore marker, the same marker stored in the database, and that the
snapshot passed its index coverage check (`--allow-unverified-index` overrides and is recorded) → writes `run.json` (git SHA
from the image label, image id of the running container, modules read from the container, env hash, migration head, dataset
age, hardware facts, k6 version, the load plan) → calibrates RTT with 30 × `GET /api/healthz` (again after k6, to detect
network drift) → resets `pg_stat_statements` → marks the restore as used, locally and in the database → runs k6 (CSV +
Prometheus remote write) under the safety watchdog → resets `pg_stat_statements` once more when the first measured request
arrives, so the database section excludes warm-up → captures `pg-snapshot.json` (top statements, generic plans, which are
not the plans the app ran, auto_explain plans, which are, lock waits, temp files) and service logs → generates the report.

How a run ends: exit 0 is a complete run. Exit 105 with `safetyAbort` in `run.json` means the watchdog stopped it (run-wide
error rate over the limit for a full window, or Prometheus unreadable for two windows). Exit 99 is a k6 threshold. Exit 108
is a script abort: the per-VU rule, used only when Prometheus is not configured, or a setup failure.

## Phase 10 — round analysis

```bash
perf/bin/perf report perf/results/<run-id>             # regenerate a report (Prometheus must still hold the window)
perf/bin/perf compare perf/results/<a> perf/results/<b> [--force] [--out perf/results/<a>-vs-<b>.md]
```

`compare` refuses runs whose scenario, tier, profile, hardware profile, generator location, module set or
snapshot differ, and any run with a non-zero k6 exit code (`--force` overrides). It prints both runs' build, image, env hash,
snapshot, exit code, RTT and index coverage, flags differences in them (and a git SHA that was read from the checkout
instead of the image), flags a migration-head difference, datasets older than 7 days and marks
time-relative tags (summary, stuck/needs-attention, dashboard, calendar, planned interactions) as not
comparable when dataset ages differ by more than 7 days. Fill section 7 of each report with ranked
findings (`file:line`, mechanism, P1/P2/P3). Issues and fix PRs only on human request.

## Command reference

`perf/bin/perf help` lists every command. State files are documented in `docs/contracts.md`.

| Command | Notes |
|---|---|
| `init-secrets` | Generates missing secrets only; existing values are kept. Pushes the file to the SUT when `SUT_SSH` is set |
| `up [--build]` | Refuses default/placeholder secrets; waits for `/api/healthz` through TLS; creates `pg_stat_statements` |
| `down [--volumes] [--purge-secrets]` | `--purge-secrets` deletes the user pool and tenant credentials; keys stay (snapshots need them) |
| `seed --tier T` | Requires `tenant` and `users`. Exit codes of `seed-perf`: 2 usage, 3 verification failed, 4 resumable (`--resume`). If the seeder finished but a later step failed, re-run with `--resume --skip-query-index` (the seeder no-ops on a completed checkpoint). A seed is verified only when a sample search returns hits and, for people, companies, deals and comments, the Meilisearch document counts equal the database rows |
| `build` | `compose build app` with the SUT checkout's revision and dirty state as image labels |
| `snapshot --tier T` | Only after a verified seed (`.state/seed-<T>.json`), with all background tenants present and an idle queue; `VACUUM (ANALYZE)`; index coverage of every tenant must pass; stops app/worker/scheduler; `CREATE DATABASE … STRATEGY FILE_COPY` |
| `restore --tier T [--allow-migrations]` | Refuses when the encryption-key fingerprint differs; pushes `sut.local.env`; flushes Redis; **fails when the app start applies migrations to the copy** (the dataset would no longer be the snapshot; seed and snapshot with that build instead, or accept it with `--allow-migrations`); waits until the worker runs and the queue is idle (up to 20 min); does not run `ANALYZE` (statistics come from the snapshot); writes the restore marker to `.state` and into the database |
| `run <scenario>` | `smoke`, `baseline`, `step`, `stress`, `soak`, `interference`, `browser`; `--profile mini` for Phase 2; `--exclude-journeys`, `--allow-unverified-index` |
| `lint` | `k6 inspect` of every `k6/scenarios/*.js` in the pinned image |

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Login 429 for many VUs | Login IP rate limit. `RATE_LIMIT_LOGIN_IP_POINTS` (10000) must reach the app: `docker compose … exec app env \| grep RATE_LIMIT`; restart after editing `sut.local.env` |
| k6 `dropped_iterations` > 0 or generator CPU > 70% | The laptop is the bottleneck; that step is invalid. Close other applications, use fewer browser VUs, or stop at the previous step |
| Pool exhaustion: `om_db_pool_pending_requests` > 0, timeouts after 6 s | `DB_POOL_MAX` too small for the step, or slow statements hold connections. Check section 6 of the report before raising the pool |
| `restore` fails with "source database is being accessed by other users" | Something still connects to the template or the DB. `restore` terminates backends, but a manual `psql` session or a running `mcp`/`opencode` profile can hold one. Stop it and retry |
| `run` says a load phase already ran since the last restore | Expected: restore first. Never edit `last-restore.json` by hand |
| `run` says the database carries no restore marker, or another restore | The database was restored by an older harness, by hand, or from another checkout. Run `restore` |
| `run` says the snapshot was taken before the coverage check existed, or failed it | Seed and snapshot again with this harness. `--allow-unverified-index` runs anyway and marks the report |
| `snapshot` prints `index coverage FAIL …` | Records without `entity_indexes` rows or search tokens. Check the output of both reindex commands in the seed log and the `worker` logs; re-run the seed with `--resume`. Do not work around it |
| `restore` fails with "the app applied migrations on start" | The image is newer than the snapshot. Seed and snapshot with this build, or pass `--allow-migrations` and read the run as "migrated copy" |
| Run stopped with `SAFETY ABORT … could not read k6 metrics` | The SSH tunnel or Prometheus went away for 4 minutes. Reopen the tunnel, restore, run again |
| `up` refuses to start | A secret is unset, a placeholder, or still the compose default. Run `init-secrets` |
| Browser VUs cannot log in | Cookies are `Secure`; the browser must use `https://`. Check `PERF_APP_ALLOWED_ORIGINS` contains the origin k6 uses |
| Meilisearch count never settles during `seed` | The `worker` service must run the fulltext-indexing queue: `docker compose … logs worker`. The wait times out after 4 h |
| `seed` ends NOT verified with a `search count FAIL` line | The full-text index differs from the database for that record type. Check the `worker` logs for failed indexing batches, fix the cause, then re-run the seed as described in the `seed --tier T` row above. Do not take a snapshot of this data |
| No OM runtime metrics in Grafana | `TELEMETRY_BACKEND=otlp` must reach the app; the OTLP reader exports every 60 s, so wait two minutes; check `otel-collector` logs |
| Empty BullMQ panels | Queue keys use the `bull:<queue>:<state>` prefix; check with `redis-cli --scan --pattern 'bull:*' \| head` |
| cAdvisor shows no containers | Older cAdvisor cannot read the containerd image store (default in Docker Desktop and fresh Docker Engine 29). The pinned `ghcr.io/google/cadvisor:v0.60.6` with the docker/containerd socket mounts handles it; check `docker logs mercato-cadvisor-perf` for `failed to identify the read-write layer ID` |
| Report says "Network was noisy" | The generator → VPS round-trip time rose or jittered during the run (rule in "Network time in every sample"). Check Wi-Fi/VPN/other traffic and re-run; compare on the server-side durations from the access log |
| k6 cannot reach `host.docker.internal:19090` | The SSH tunnel is not open, or (Linux laptop) use `GENERATOR_NETWORK=host` with `PROM_RW_URL=http://127.0.0.1:19090/api/v1/write` |
| App never becomes healthy after a restart, log says `Another Open Mercato production server is already running` | Stale `.mercato/server-start.lock` after an unclean stop. `restore` recreates the containers; otherwise `docker compose … up -d --force-recreate app worker scheduler` |
| `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` / `self-signed certificate` from a perf command | The Node scripts verify TLS against Caddy's local CA. Run `perf/bin/perf up` again (it refreshes `perf/.state/caddy-root.crt`, e.g. after `down --volumes` recreated the CA), and run scripts through `perf/bin/perf` so `NODE_EXTRA_CA_CERTS` is set. With `Caddyfile.domain` no CA file is needed |
| Template database missing after `down --volumes` | Templates live inside the Postgres volume. Re-seed and re-snapshot |
