# Final Gate Verification — Remove OpenCode Runtime and Legacy Command Palette

- **Date:** 2026-12-24
- **Branch:** `feat/remove-opencode-and-legacy-command-palette`
- **PR:** #14316 (`Refs #14312`)
- **Runner:** local mode (`yarn ...`; no compose `app` container running)

## Ordered Validation Gate (`.ai/agentic.config.json`)

| # | Command | Result | Notes |
|---|---|---|---|
| 1 | `yarn build:packages` | PASS | 135/135 packages built |
| 2 | `OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true yarn generate` | PASS | Clean working tree (0 drift) |
| 3 | `yarn build:packages` | PASS | 135/135 packages built (FULL TURBO) |
| 4 | `yarn i18n:check-sync` | PASS | 105 modules in sync |
| 5 | `yarn i18n:check-values --baseline` | PASS | Baseline matches |
| 6 | `yarn i18n:check-usage` | PASS | Exit 0 (advisory unused count only) |
| 7 | `yarn typecheck` | PASS | 137/137 workspaces (incl. `@open-mercato/app`) |
| 8 | `LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8 yarn test` | PASS | 135/136 workspaces passed in full run; lone failure in `create-mercato-app` `apply-starter-preset.test.ts` (topbar `hasFeature` count 3→2 after `AiAssistantShellIntegration` removal) fixed at `ec1564e9ef2` and verified 28/28 PASS |
| 9 | `NODE_OPTIONS="--max-old-space-size=12288" yarn build:app` | PASS | `@open-mercato/app` built cleanly (`Compiled in 9.6s`, `TypeScript in 84s`, 5/5 static pages) |

## Additional Governance & Audit Checks

- `node scripts/check-upgrade-notes-fragments.mjs`: PASS
- `yarn agents:check-budget`: PASS (`packages/ai-assistant` chain reduced by 27,400 bytes)
- `yarn deprecations:check`: PASS (13,143 files, 0 violations, 0 stale)
- `yarn template:sync`: PASS (shared app/template files + package deps)
- `yarn workspace create-mercato-app harness:validate-source-links`: PASS (8 pinned assets, 136/136 dispositions, 177 topics)
- `git grep -i opencode` & `git grep -E 'submit_outcome|agentRunSession|agent_run_session|ai-assistant/frontend'`: PASS — only spec-approved survivors and negative-guard regression tests remain.
