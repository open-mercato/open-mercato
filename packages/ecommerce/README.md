# @open-mercato/ecommerce

eCommerce storefront for Open Mercato. Ships the `ecommerce` module, which used to live in `@open-mercato/core`.

## Install

```bash
yarn add @open-mercato/ecommerce
```

Enable the module in `src/modules.ts`:

```ts
{ id: 'ecommerce', from: '@open-mercato/ecommerce' }
```

Then run `yarn generate` and `yarn db:migrate`. The module id, tables, API routes, events and ACL features are unchanged from the core version.

Imports from `@open-mercato/core/modules/ecommerce/...` are deprecated re-exports of `@open-mercato/ecommerce/modules/ecommerce/...`. See `UPGRADE_NOTES.md`.
