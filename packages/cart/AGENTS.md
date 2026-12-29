# @open-mercato/cart — Agent Guidelines

Ships the `cart` module, extracted from `@open-mercato/core` without behavior changes.

## Always

- Keep the module id `cart`, its tables, API routes, event ids, ACL features and DI tokens unchanged.
- Import this module as `@open-mercato/cart/modules/cart/...`; `@open-mercato/core/modules/cart/...` is a deprecated re-export.
- Follow `packages/core/AGENTS.md` for module conventions.
- Module rules: [`src/modules/cart/AGENTS.md`](src/modules/cart/AGENTS.md).

## Never

- Never import this package from `@open-mercato/core` runtime code (core depends on it only through optional compatibility re-exports).

## Validation Commands

```bash
yarn workspace @open-mercato/cart typecheck
yarn workspace @open-mercato/cart test
```
