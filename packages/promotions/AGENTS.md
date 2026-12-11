# @open-mercato/promotions — Agent Guidelines

Ships the `promotions` module, extracted from `@open-mercato/core` without behavior changes.

## Always

- Keep the module id `promotions`, its tables, API routes, event ids, ACL features and DI tokens unchanged.
- Import this module as `@open-mercato/promotions/modules/promotions/...`; `@open-mercato/core/modules/promotions/...` is a deprecated re-export.
- Follow `packages/core/AGENTS.md` for module conventions.
- Module rules: [`src/modules/promotions/AGENTS.md`](src/modules/promotions/AGENTS.md).

## Never

- Never import this package from `@open-mercato/core` runtime code (core depends on it only through optional compatibility re-exports).

## Validation Commands

```bash
yarn workspace @open-mercato/promotions typecheck
yarn workspace @open-mercato/promotions test
```
