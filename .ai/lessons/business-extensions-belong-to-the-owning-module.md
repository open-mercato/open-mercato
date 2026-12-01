---
title: "Business extensions belong to the owning module"
modules: ["customers", "example", "sales", "shared", "ui"]
areas: ["architecture", "backend-ui", "testing"]
topics: ["module-boundaries", "testing", "template-sync", "public-contracts", "module-coupling"]
---

# Business extensions belong to the owning module

**Context**: Calendar extensions introduced business-specific props and metadata into shared forms, widget loading, and override dispatch. Independent review also found regressions when picker configuration became a blanket restriction on existing command callers.

**Rule**: Compose business behavior in its owning module through existing generic fields, widget payloads, and optional DI services. Keep shared contracts module neutral. Preserve existing callers when adding selection or applicability rules: picker visibility is separate from internal command availability, and empty configuration must retain legacy custom-field behavior. Optional integrations must distinguish absent modules from failed installed services; warn and skip absent capabilities while keeping installed-service authorization and data checks.

**Applies to**: Customers calendar extension contracts, optional example integrations, shared UI components, and their standalone templates and harness guides.

Shared form value projection must use declared injected fields to identify owned namespaces, rather than treating every underscore-prefixed host value as contributed data. Tests for contributor retry/version baselines must declare the owning field namespace and retain assertions that native submissions exclude it. Public event hooks must preserve full rendered-widget return types while accepting typed headless participants. Evidence: PR #6931 independent review and `CrudForm.resourceIdentity`, `CrudForm.injectionLifecycle`, and `InjectionSpot.features` regressions.

Headless picker contributions must stay within the persistence API's accepted discriminators. An open-ended string in a new descriptor does not extend the server validator, and a host that only reads registry data must not advertise visual widget rendering. Evidence: #8802 independent review caught both mismatches in the schedule-link host before publication; the host retains the existing link kinds and declares headless registry capabilities.

CI repair validation must include `yarn check:module-coupling --fail` against the current base after package builds. Focused tests and typechecks do not cover that earlier CI gate. Integration specs must declare optional API peers in `integrationMeta.dependsOnModules`, and synthetic links should stay within their owning module. Evidence: #11332 passed focused tests but stopped before unit execution on undeclared AI/perspectives requirements and an unrelated notification fixture URL.
