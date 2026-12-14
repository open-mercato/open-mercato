# @open-mercato/availability

Availability for Open Mercato. Ships the `availability` module, which used to live in `@open-mercato/core`.

## Install

```bash
yarn add @open-mercato/availability
```

Enable the module in `src/modules.ts`:

```ts
{ id: 'availability', from: '@open-mercato/availability' }
```

Then run `yarn generate` and `yarn db:migrate`. The module id, tables, API routes, events and ACL features are unchanged from the core version.

Imports from `@open-mercato/core/modules/availability/...` are deprecated re-exports of `@open-mercato/availability/modules/availability/...`. See `UPGRADE_NOTES.md`.
