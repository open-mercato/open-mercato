# @open-mercato/assisted-selling

Assisted selling for Open Mercato. Ships the `assisted_selling` module, which used to live in `@open-mercato/core`.

## Install

```bash
yarn add @open-mercato/assisted-selling
```

Enable the module in `src/modules.ts`:

```ts
{ id: 'assisted_selling', from: '@open-mercato/assisted-selling' }
```

Then run `yarn generate` and `yarn db:migrate`. The module id, tables, API routes, events and ACL features are unchanged from the core version.

Imports from `@open-mercato/core/modules/assisted_selling/...` are deprecated re-exports of `@open-mercato/assisted-selling/modules/assisted_selling/...`. See `UPGRADE_NOTES.md`.
