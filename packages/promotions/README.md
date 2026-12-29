# @open-mercato/promotions

Promotions for Open Mercato. Ships the `promotions` module, which used to live in `@open-mercato/core`.

## Install

```bash
yarn add @open-mercato/promotions
```

Enable the module in `src/modules.ts`:

```ts
{ id: 'promotions', from: '@open-mercato/promotions' }
```

Then run `yarn generate` and `yarn db:migrate`. The module id, tables, API routes, events and ACL features are unchanged from the core version.

Imports from `@open-mercato/core/modules/promotions/...` are deprecated re-exports of `@open-mercato/promotions/modules/promotions/...`. See `UPGRADE_NOTES.md`.
