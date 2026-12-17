# Upgrade actions

This optional Open Mercato module discovers module-owned release actions and runs them through the banner, HTTP API or operator CLI. Applying an action records completion in the existing tenant and organization history.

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

The module mounts the banner in the backoffice layout. Remove any manually mounted legacy banner when enabling the module. Use `GET` and `POST` at `/api/upgrade_actions/actions` with `configs.manage`. During the compatibility window the old Configs URL forwards authorized requests to the same handlers.

From a deployment shell, run `yarn mercato upgrade_actions actions --help` for the list, apply and revert commands. Disabling the module removes the banner, canonical API and CLI and preserves completion history.
