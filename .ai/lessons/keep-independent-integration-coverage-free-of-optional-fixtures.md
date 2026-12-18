---
title: "Keep independent integration coverage free of optional fixtures"
modules: ["customer_accounts", "cli", "auth"]
areas: ["testing", "integration"]
topics: ["module-dependencies", "integration-discovery", "fixtures"]
---

# Keep independent integration coverage free of optional fixtures

Adding a fixture from an optional module changes an integration spec's runtime dependencies even when production code remains decoupled. Keep the existing independent scenario runnable without that module. Place the cross-module variant in a separate spec with supported `integrationMeta.dependsOnModules` metadata; do not gate the entire original suite and lose its reduced-module coverage.

Check discovery with the optional module disabled and enabled: the independent spec must remain selected in both configurations, while the cross-module variant is selected only when its dependencies are available. Run both variants against the native integration environment. The invitation regression review exposed this when a Customers company fixture was added to the otherwise independent Customer Accounts re-invitation suite; the metadata-gated company browser suite already covered the linked-account variant.

An API-only spec also depends on every business module whose route or feature it probes. Declare those dependencies when authoring the spec, before pushing, and run `yarn check:module-coupling --fail`. In PR #13005, an Auth dispatcher diagnostic test calling Customers routes produced `R4:auth:customers` and broke reduced-module presets until it declared `integrationMeta = { dependsOnModules: ['customers'] }`. Keep the dependency on the spec; do not broaden Auth module requirements or add a coupling baseline exemption.
