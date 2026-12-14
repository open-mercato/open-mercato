# @open-mercato/availability — Agent Guidelines

Ships the `availability` module, extracted from `@open-mercato/core` without behavior changes.

## Always

- Keep the module id `availability`, its tables, API routes, event ids, ACL features and DI tokens unchanged.
- Import this module as `@open-mercato/availability/modules/availability/...`; `@open-mercato/core/modules/availability/...` is a deprecated re-export.
- Follow `packages/core/AGENTS.md` for module conventions.

## Never

- Never import this package from `@open-mercato/core` runtime code (core depends on it only through optional compatibility re-exports).

## Validation Commands

```bash
yarn workspace @open-mercato/availability typecheck
yarn workspace @open-mercato/availability test
```
