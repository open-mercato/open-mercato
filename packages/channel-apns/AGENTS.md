# `@open-mercato/channel-apns` — Agent Guidelines

Apple Push Notification service provider for the Communications Hub (`communication_channels`). Registers a `push` `ChannelAdapter` (providerKey `apns`) consumed by the `push_notifications` delivery strategy/worker.

- **Package**: `@open-mercato/channel-apns` ⇒ **module id**: `channel_apns`
- **Provider key**: `apns` · **channelType**: `push`
- Transport: `@parse/node-apn` (native HTTP/2, token-based `.p8` auth) — keep all APNs-specific logic here.

## Transitive `node-forge` pin

`@parse/node-apn@6.5.0` declares `node-forge` as an **exact** version (`node-forge: "npm:1.3.1"`), not a range, so a normal install can never pick up a patched `node-forge` — even one published to fix a vulnerability. The root `package.json` therefore carries a `resolutions` entry lifting the whole monorepo to a patched `node-forge` (see that entry for the version), alongside the other security-hygiene pins in that block.

Do not remove the pin while this package depends on `@parse/node-apn`: dropping it silently reverts every workspace to the exact 1.3.1 the SDK hard-codes. It can be dropped once `@parse/node-apn` relaxes the constraint to a caret range, or once this package moves off that transport. `yarn why node-forge` confirms the pin is applied.

## Key Files (`src/modules/channel_apns/`)

| File | Purpose |
|------|---------|
| `integration.ts` | `IntegrationDefinition` (credentials fields, `healthCheck.service`) |
| `di.ts` / `setup.ts` | Register the adapter + `channelApnsHealthCheck`; `defaultRoleFeatures` |
| `acl.ts` | `channel_apns.view`, `channel_apns.configure` |
| `lib/adapter.ts` | `ApnsChannelAdapter`; `setApnsSenderFactory` test seam isolates `@parse/node-apn` |
| `lib/credentials.ts` | Zod schema: `{ p8Key, keyId, teamId, bundleId, production? }` |
| `lib/health.ts` | `channelApnsHealthCheck` liveness probe |

## Adapter Contract

Implements the shared push-adapter contract (see `channel-fcm` AGENTS.md). Only `Unregistered` or a bare HTTP 410 maps to `device_unregistered`. Keep the device on `BadDeviceToken` (400) because a valid token can be sent to the wrong APNs environment. One HTTP/2 `apn.Provider` is cached per credentials hash. The `ApnsSender` seam isolates node-apn in tests.

A visible push with `pushOptions.image` sets `mutable-content: 1` and sends the URL as a top-level `imageUrl` key beside `aps` (it overrides a `data.imageUrl` key), so the app's Notification Service Extension can download and attach it. Silent pushes ignore `image`. Treat the `imageUrl` key name as a client contract.

## Credentials

Tenant-level credentials on `IntegrationCredentials` for provider `channel_apns`: `{ p8Key (PEM contents), keyId, teamId, bundleId (APNs topic), production }`. Connect via the existing `communication_channels` credentials-connect flow. Device tokens live in `devices.UserDevice.push_token`, never here.
