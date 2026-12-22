# @open-mercato/customer-groups — Agent Guidelines

Ships the `customer_groups` module, extracted from `@open-mercato/core` without behavior changes.

## Always

- Keep the module id `customer_groups`, its tables, API routes, event ids, ACL features and DI tokens unchanged.
- Import this module as `@open-mercato/customer-groups/modules/customer_groups/...`; `@open-mercato/core/modules/customer_groups/...` is a deprecated re-export.
- Follow `packages/core/AGENTS.md` for module conventions.

## Never

- Never import this package from `@open-mercato/core` runtime code (core depends on it only through optional compatibility re-exports).

## Validation Commands

```bash
yarn workspace @open-mercato/customer-groups typecheck
yarn workspace @open-mercato/customer-groups test
```
