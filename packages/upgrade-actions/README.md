# Upgrade actions

This optional Open Mercato module displays the first pending release action to backoffice operators with `configs.manage`. Applying an action records completion in the existing tenant and organization history.

## Enable

Install the package at the same version as the rest of Open Mercato:

```sh
yarn add @open-mercato/upgrade-actions
```

Register it in the app's `src/modules.ts` with `configs` and `directory` enabled:

```ts
{ id: 'upgrade_actions', from: '@open-mercato/upgrade-actions' },
```

Set `UPGRADE_ACTIONS_ENABLED=true` to enable the server handler. Set `NEXT_PUBLIC_UPGRADE_ACTIONS_ENABLED=true` in the app's build environment to show the banner. Run `yarn generate` and rebuild the app.

The module mounts the banner in the backoffice layout. Remove any manually mounted legacy banner when enabling the module. During the compatibility bridge, Configs continues to serve both methods at `/api/configs/upgrade-actions` for existing clients. The HTTP route keeps the existing permissions and completion records, so activation does not require a data migration. The route transfer follows after at least one minor release.
