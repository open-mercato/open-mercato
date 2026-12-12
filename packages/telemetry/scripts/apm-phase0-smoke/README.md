# APM Phase 0 smoke (poc/apm-phase0, throwaway)

Prereqs: `yarn build:packages && yarn generate && yarn build:packages && (cd apps/mercato && yarn build)`,
two disposable Postgres clusters (app on 55461 after `yarn mercato init`, APM on 55462 with an empty `apm` db),
`/tmp/apm-ed44-env.sh` with DATABASE_URL, secrets and OM_INIT_SUPERADMIN_* (see run-mode.sh), and
`node otlp-sink.mjs 4399 <file>` for the OTel modes. Paths in run-mode.sh point at the original worktree.

    ./run-mode.sh off|otel|apm|otel-apm [outage|hang]

`outage` = `pg_ctl stop` of the APM db for 200 s under load, `hang` = SIGSTOP of the APM postgres (timeout path).
