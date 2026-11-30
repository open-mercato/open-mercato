# Upgrade Actions Guidelines

## Always

- Keep the banner opt-in through module registration and use the existing backoffice injection slot.
- Preserve the `configs.manage` permission, the existing enablement flags, and the upgrade action completion contract.
- Follow [Core Configs guidance](../core/AGENTS.md#upgrade-actions) for action execution and the [compatibility plan](../../.ai/specs/2026-11-30-optional-upgrade-actions.md) for the deprecated route.
- Keep the optional package out of default starter manifests and registries.

## Never

- Never register a second handler for `/api/configs/upgrade-actions` while Configs owns the compatibility route.
- Never move tenant-scoped execution into the client banner.

## Validation Commands

```bash
yarn workspace @open-mercato/upgrade-actions test
yarn workspace @open-mercato/upgrade-actions typecheck
```
