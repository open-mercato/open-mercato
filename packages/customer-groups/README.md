# @open-mercato/customer-groups

Customer groups and B2B terms for Open Mercato. Ships the `customer_groups` module, which used to live in `@open-mercato/core`.

## Install

```bash
yarn add @open-mercato/customer-groups
```

Enable the module in `src/modules.ts`:

```ts
{ id: 'customer_groups', from: '@open-mercato/customer-groups' }
```

Then run `yarn generate` and `yarn db:migrate`. The module id, tables, API routes, events and ACL features are unchanged from the core version.

Imports from `@open-mercato/core/modules/customer_groups/...` are deprecated re-exports of `@open-mercato/customer-groups/modules/customer_groups/...`. See `UPGRADE_NOTES.md`.
