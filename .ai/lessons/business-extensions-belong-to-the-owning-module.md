---
title: "Business extensions belong to the owning module"
modules: ["customers", "example", "sales", "shared", "ui"]
areas: ["architecture", "backend-ui", "testing"]
topics: ["module-boundaries", "template-sync", "public-contracts", "module-coupling", "custom-fields", "i18n", "native-fixtures"]
---

# Business extensions belong to the owning module

**Context**: Calendar extensions introduced business-specific props and metadata into shared forms, widget loading, and override dispatch. Independent review also found regressions when picker configuration became a blanket restriction on existing command callers.

**Rule**: Compose business behavior in its owning module through existing generic fields, widget payloads, and optional DI services. Keep shared contracts module neutral. Preserve existing callers when adding selection or applicability rules: picker visibility is separate from internal command availability, and empty configuration must retain legacy custom-field behavior. Optional integrations must distinguish absent modules from failed installed services; warn and skip absent capabilities while keeping installed-service authorization and data checks.

**Applies to**: Customers calendar extension contracts, optional example integrations, shared UI components, and their standalone templates and harness guides.

Shared form value projection must use declared injected fields to identify owned namespaces, rather than treating every underscore-prefixed host value as contributed data. Tests for contributor retry/version baselines must declare the owning field namespace and retain assertions that native submissions exclude it. Public event hooks must preserve full rendered-widget return types while accepting typed headless participants. Evidence: PR #6931 independent review and `CrudForm.resourceIdentity`, `CrudForm.injectionLifecycle`, and `InjectionSpot.features` regressions.

Headless picker contributions must stay within the persistence API's accepted discriminators. An open-ended string in a new descriptor does not extend the server validator, and a host that only reads registry data must not advertise visual widget rendering. Evidence: #8802 independent review caught both mismatches in the schedule-link host before publication; the host retains the existing link kinds and declares headless registry capabilities.

Database execution extensions follow the same ownership rule: modules declare their own identity providers, binding checks and retained storage tables through neutral discovery contracts. Shared or enterprise runtime code must not maintain lists of business modules or import their services. Integration probes that query a business table belong to that table's module and use the neutral execution-context API. Inventory must include explicitly declared non-ORM storage because old migrations can retain tables absent from current entity metadata. Evidence: PR #9424 module-boundary correction and live catalog rejection of retained option storage.
CI repair validation must include `yarn check:module-coupling --fail` against the current base after package builds. Focused tests and typechecks do not cover that earlier CI gate. Integration specs must declare optional API peers in `integrationMeta.dependsOnModules`, and synthetic links should stay within their owning module. Evidence: #11332 passed focused tests but stopped before unit execution on undeclared AI/perspectives requirements and an unrelated notification fixture URL.

Opt-in native QA routes are production module code: their runtime imports load even when every fixture flag is off. `integrationMeta.dependsOnModules` declares test prerequisites and does not make an application route's entity import optional. Use canonical optional DI, fail closed before writes when the service is absent, and run the actual scoped coupling gate before expensive native qualification. Evidence: PR #12999's third source pass found `R1:example:audit_logs` despite three passing native rounds; the hard audit entity import required repair and fresh qualification.


Custom-field localization must cover list headers, column choosers and filter definitions as well as detail/edit forms. Localize query observer results with the existing entity-and-field keys, retain untranslated configured labels and provider-free callers, and keep cached API definitions locale-neutral. Verify language switching and the real list consumer. Evidence: PR #9801 runtime QA found the Polish Birth date list header still English after detail/edit passed.
