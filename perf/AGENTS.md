# perf/ — Agent Rules

Performance harness for the CRM. Runbook: [`README.md`](README.md). Contracts: [`docs/contracts.md`](docs/contracts.md).
Spec: `.ai/specs/2026-11-26-crm-performance-test-plan.md`.

## Guiding a tester

- Start from `README.md` → "Quickstart for a new tester". Collect the four inputs it lists (SSH access, hardware facts, the tester's public IP, the fixed laptop and location) before running any command.
- Walk the phases in README order. Explain each command before running it and what its exit criteria are, and show the report path after each run.
- Before every load phase, check that the SSH tunnel is open (the safety watchdog reads Prometheus through it), the laptop is on the agreed connection (wired and no VPN where possible), and nothing heavy runs locally. Stop and re-run when the report says "Network was noisy".
- Compare runs on the server-side durations from the proxy access log. Never subtract the RTT from k6 latencies and call it a correction.
- Fill in `config/hardware.md` (row `vps-8c16g`, measured durations) as facts become known.

## Always

- Drive everything through `perf/bin/perf`; follow the README phase by phase.
- Run phases serially, one load phase per SUT at a time, and `restore` before every load phase.
- Change `docs/contracts.md` first when a shared format changes, then every consumer.
- Run `node --test scripts/__tests__/perf-*.test.mjs` after touching `perf/scripts/`.
- Stop and report when a run does not exit 0: 105 with `safetyAbort` in `run.json` = the watchdog (run-wide error rate > 20% for 2 min, or Prometheus unreadable for 4 min); 99 = a k6 threshold (cumulative error rate, p95 > 30 s); 108 = a script abort (per-VU rule without Prometheus, or setup failure).
- Name the configuration with every number: split app + worker + scheduler on BullMQ, tuned Postgres, OTLP on (README → "How this stack differs from a default install").
- Rebuild with `perf/bin/perf build` (never plain `docker compose build`), so the image carries its revision label.
- Repeat README Phase 2 on a local stack after changing `perf/scripts`, `perf/k6` or `perf/sut`; unit tests do not exercise seed, snapshot, restore or run.

## Ask First

- Ask before re-seeding or deleting a snapshot, changing `tiers.json`/`workload.json` profiles, or raising load beyond the profile.
- Ask before filing issues or opening fix PRs; findings go into the report.

## Never

- Never target a host that is not in `perf/config/target.local.env`, and never a shared, staging or production stack.
- Never commit secrets, `*.local.env`, `.state/`, `data/` or `results/**/raw/`; never print secret values.
- Never edit `.state/last-restore.json` by hand to skip a restore.
- Never pass `--allow-unverified-index` or `--allow-migrations` to make a refusal go away; they are for a run whose report will say so.
- Never edit the `perf-v1` profile in place once a round used it; add `perf-v2`.

## Validation Commands

```bash
bash -n perf/bin/perf
node --test scripts/__tests__/perf-*.test.mjs
perf/bin/perf lint
```
