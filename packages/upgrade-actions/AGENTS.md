# Upgrade Actions Guidelines

## Always

- Keep the banner opt-in through module registration and use the existing backoffice injection slot.
- Preserve the `configs.manage` permission, the existing enablement flags, and the upgrade action completion contract.
- Follow the [runtime extraction spec](../../.ai/specs/2026-11-30-optional-upgrade-actions-runtime.md). Use the same scoped runner and completion ledger for the API and CLI.
- Keep the optional package out of default starter manifests and registries.

## Never

- Never add a second registration for the legacy Configs URL.
- Never move tenant-scoped execution into the client banner.

## Validation Commands

```bash
yarn workspace @open-mercato/upgrade-actions test
yarn workspace @open-mercato/upgrade-actions typecheck
```
