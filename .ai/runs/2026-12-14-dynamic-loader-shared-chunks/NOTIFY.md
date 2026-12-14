# Notify — 2026-12-14-dynamic-loader-shared-chunks

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T20:55:56Z — run started
- Brief: #8634 step 2 — build the CLI/worker bootstrap entries in one esbuild build with shared chunks so app modules are evaluated once per process.
- External skill URLs: none
- Decision: user chose two PRs and no spec; step 1 is #12612.
