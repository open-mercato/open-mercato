# Catalog product kind presets

[Issue #11668](https://github.com/open-mercato/open-mercato/issues/11668) · Documentation and integration coverage

## Problem and scope

The create and edit forms offer six product types. The API validates the same enum. A separate label alone leaves variant behavior unchanged. Document the mapping option requested in the issue using the existing form extension host. No runtime, schema, ACL, pricing or public contract changes.

## Design

1. Register a select field in its own group on `crud-form:catalog.product:fields`. Use a module namespace to avoid collisions.
2. On selection, update both `productType` and `hasVariants` through field change side effects. Clear the preset on manual overrides. The built-in type determines the submitted `isConfigurable` flag.
3. Reuse the same mapping for API clients. Fail closed on unknown kinds. Persist only native behavior, since the mapping need not be reversible. Billing, redemption and bundle processing remain out of scope.

## Integration coverage

`TC-CAT-11668.spec.ts` exercises the shared create/edit injection event, both directions of the variant toggle, native overrides and unknown values. Check the create and update validators against mapped and raw input. Round-trip a mapped product via POST, GET and PUT on `/api/catalog/products`, then DELETE the fixture. The example runs inside the test and requires no production fixture module.

## Compatibility and rollback

Existing clients and installed modules keep their behavior. A customizer can remove the widget registration without migrating product records.

## Changelog

- 2026-12-20 · Document the existing extension route and add regression coverage.
