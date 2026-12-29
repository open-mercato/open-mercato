# @open-mercato/ecommerce — Agent Guidelines

Ships the `ecommerce` module, extracted from `@open-mercato/core` without behavior changes.

## Always

- Keep the module id `ecommerce`, its tables, API routes, event ids, ACL features and DI tokens unchanged.
- Import this module as `@open-mercato/ecommerce/modules/ecommerce/...`; `@open-mercato/core/modules/ecommerce/...` is a deprecated re-export.
- Follow `packages/core/AGENTS.md` for module conventions.

## Never

- Never import this package from `@open-mercato/core` runtime code (core depends on it only through optional compatibility re-exports).

## Validation Commands

```bash
yarn workspace @open-mercato/ecommerce typecheck
yarn workspace @open-mercato/ecommerce test
```
