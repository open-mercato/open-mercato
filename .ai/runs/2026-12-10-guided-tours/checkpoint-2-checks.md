# Checkpoint 2 — steps 2.1..2.5

- **Recorded:** 2026-12-10T13:17:02Z
- **Commits:** 5ea0fa9ec0..f862adad79
- **Touched areas:** packages/guided-tours (config API, runtime core, bootstrap widget), packages/shared (registry-loader), apps/mercato (next.config.ts frame-ancestors, ClientBootstrap + bootstrap-common loader registration, .env.example) mirrored to create-app template

| Check | Result |
|---|---|
| yarn build:packages | pass |
| yarn generate | pass (bootstrap widget in injection-widgets/injection-tables generated) |
| yarn i18n:check-sync | pass |
| yarn template:sync | pass |
| jest packages/shared src/lib/guided-tours | pass (2 suites, 17) |
| jest packages/guided-tours | pass (10 suites, 73) |
| jest apps/mercato frame-security-headers + components/__tests__ | pass (15 suites, 139) |
| tsc --noEmit shared, guided-tours | pass |
| apps/mercato yarn typecheck | pass (raw tsc OOM'd at default heap; the app's own typecheck script passes) |
| UI verification / screenshots | skipped — no runnable browser (chromium missing libnspr4.so, Playwright MCP denied) and no Docker/Postgres for a dev server. Runtime UI is covered by jsdom component tests. |
