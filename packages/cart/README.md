# @open-mercato/cart

Cart for Open Mercato. Ships the `cart` module, which used to live in `@open-mercato/core`.

## Install

```bash
yarn add @open-mercato/cart
```

Enable the module in `src/modules.ts`:

```ts
{ id: 'cart', from: '@open-mercato/cart' }
```

Then run `yarn generate` and `yarn db:migrate`. The module id, tables, API routes, events and ACL features are unchanged from the core version.

Imports from `@open-mercato/core/modules/cart/...` are deprecated re-exports of `@open-mercato/cart/modules/cart/...`. See `UPGRADE_NOTES.md`.
