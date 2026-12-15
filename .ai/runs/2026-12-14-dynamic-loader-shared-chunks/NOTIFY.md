# Notify — 2026-12-14-dynamic-loader-shared-chunks

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T20:55:56Z — run started
- Brief: #8634 step 2 — build the CLI/worker bootstrap entries in one esbuild build with shared chunks so app modules are evaluated once per process.
- External skill URLs: none
- Decision: user chose two PRs and no spec; step 1 is #12612.

## 2026-12-14T22:46:17Z — run complete
- Commits: ce6123af217, cfe4334aae7, 1362181baab, fa1f150af09, f27450a92ee, fac618865fd, ea46f3987f7.
- Review 5719f416 (changes): lazy chunk pruned under a running worker -> fixed in fac618865fd (touch-on-load, 7-day window, buildId).
- Re-review 069d8142 (changes, test only): lazy-chunk test did not exercise the touch -> fixed in ea46f3987f7.
- QA e8abec8e on f27450a92ee: M2, S1, S2, S3, S4 (60 min, 14600/14600 events, RSS plateau), S5 (no timing regression) PASS. M2/S1–S5 were not re-run on fac618865fd; that delta is covered by unit tests and by the QA lazy-chunk repro on fac618865fd.
