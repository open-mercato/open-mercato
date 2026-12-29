# @open-mercato/assisted-selling — Agent Guidelines

Ships the `assisted_selling` module, extracted from `@open-mercato/core` without behavior changes.

## Always

- Keep the module id `assisted_selling`, its tables, API routes, event ids, ACL features and DI tokens unchanged.
- Import this module as `@open-mercato/assisted-selling/modules/assisted_selling/...`; `@open-mercato/core/modules/assisted_selling/...` is a deprecated re-export.
- Follow `packages/core/AGENTS.md` for module conventions.

## Never

- Never import this package from `@open-mercato/core` runtime code (core depends on it only through optional compatibility re-exports).

## Validation Commands

```bash
yarn workspace @open-mercato/assisted-selling typecheck
yarn workspace @open-mercato/assisted-selling test
```
