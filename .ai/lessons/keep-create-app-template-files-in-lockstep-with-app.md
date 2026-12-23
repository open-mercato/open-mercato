---
title: "Keep create-app template mirrors in sync, including canonical example tests"
modules: ["create_app","ui","example"]
areas: ["architecture","backend-ui","testing"]
topics: ["template-sync","ui-components","testing"]
---

# Keep create-app template mirrors in sync, including canonical example tests

**Context**: Core app layout behavior was updated in `apps/mercato/src/app/(backend)/backend/layout.tsx`, but equivalent files in `packages/create-app/template/src/app/` were not updated in the same change.

**Problem**: Newly scaffolded apps diverged from monorepo defaults (missing newer navigation/profile/settings wiring and behavior fixes), causing inconsistent UX and harder debugging.

**Context**: A Todo integration-test correction also failed the canonical example-module parity test when only the app copy changed. Template tests are excluded from scaffold output, but their source still must match byte-for-byte.

**Rule**: Any change to shared bootstrap/layout shell behavior in `apps/mercato/src/app/**` must include a sync review and required updates in matching `packages/create-app/template/src/app/**` and dependent template components. The canonical example module includes its tests in that mirror: after changing any file there, run `yarn template:sync:fix`, `yarn template:sync`, and the focused `template-example-module-parity.test.ts` before publishing.

**Applies to**: Root layout, backend layout, global providers, header/sidebar wiring, and related template-only wrapper components, and every file in the canonical example module, including integration and unit tests.

**CI correction (2026-10-27)**: Locator repairs in `apps/mercato/src/modules/example/__integration__/` must also reach `packages/create-app/template/src/modules/example/__integration__/`. Run the existing template example parity test before publishing; a passing Playwright discovery check alone does not verify the scaffold copy.

**CI correction (2026-12-17)**: PR #12854 fixed the calendar booking fixture in TC-EXAMPLE-018 but omitted its template mirror. The required create-app test failed with only that file mismatched, despite native Playwright collection and calendar unit tests passing. The existing sync generator changed exactly the mirror, and the focused four-case parity suite then passed. Always run template parity for example test-only changes, before a CI fix is published.
