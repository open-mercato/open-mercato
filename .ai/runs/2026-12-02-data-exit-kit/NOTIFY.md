# Notify — 2026-12-02-data-exit-kit

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-02T10:51:42Z — run started
- Brief: Implement the Data Exit Kit spec (Enterprise `data_exit`), issue #10671, spec PR #10669.
- External skill URLs: none
- Decision: engine routed to om-auto-create-pr-loop (24 Steps > threshold 20).
- Decision: Q2/Q3/Q4 implemented with recommended defaults; PR kept draft under the assumptions guard.

## 2026-12-02T11:07:05Z — checkpoint 1
- Steps 1.1..2.5 verified (typecheck shared/cli/enterprise, targeted jest, build, generate, i18n, template sync).
- Decision: no ZIP dependency available; writing an internal streaming ZIP64 writer on node:zlib to avoid an Ask-First production dependency.
- Decision: added explicit parent rules (messages/forms child tables) and a global-table registry so every snapshot table resolves to a tenant rule.

## 2026-12-02T11:24:42Z — checkpoint 2
- Steps 2.6..2.8 verified (enterprise typecheck, data_exit jest, ZIP validated with zipfile/unzip, CLI estimate + plain export smoke on a real initialized database).
- Decision: reconcile ORM inventory with information_schema so pre-existing schema drift cannot fail an export (missing tables/columns hold no data).
- Decision: CLI ships as `mercato data_exit` because the CLI resolves modules by id.

## 2026-12-02T11:53:50Z — checkpoint 3
- Steps 3.1..3.4 verified (typecheck enterprise/core/storage-s3, targeted jest, generate, build, real kill -9 / resume on the throwaway database).
- Decision: an abandoned run (status running, heartbeat older than 60 s) is resumable and is re-queued by the dispatch sweep; after the max attempts it fails with worker_lost.
- Decision: the dispatch sweep also re-queues runs left queued for more than 10 minutes (lost queue jobs).

## 2026-12-02T16:22:21Z — checkpoint 4
- Steps 4.1..5.3 verified (typecheck, data_exit jest, core declaration tests, Playwright 002/004/005, HTTP verification of 001/003 flows, UI screenshots).
- Decision: API URLs follow the module-id prefix (`/api/data_exit/*`), not the spec's `/api/data-exit`.
- Decision: entities, sales and audit_logs keep the default table strategy; only derived/operational tables are excluded (query_index, attachments quota reservations).

## 2026-12-02T17:00:31Z — final gate
- Full validation.commands passed after fixing five repo-wide guard tests the new module tripped; TC-DATAEXIT-001..005 pass.
- Note: an external process keeps intent-to-add staging the untracked spec file; one commit (df415ae239) picked it up and the next removed it.

## 2026-12-02T17:53:42Z — run end
- Review pass done (om-auto-review-pr --autofix): main merged, 4 majors + minors fixed in 71b3db1e58; full gate and TC-DATAEXIT re-run green.
- PR stays draft under the assumptions guard (Q2/Q3/Q4). https://github.com/open-mercato/open-mercato/pull/11515
