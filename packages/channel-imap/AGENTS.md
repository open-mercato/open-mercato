# `@open-mercato/channel-imap` — Agent Guidelines

IMAP + SMTP email channel provider for the Communications Hub (`communication_channels`). Connects any IMAP-capable mailbox (Fastmail, Proton Bridge, generic IMAP host) for inbound polling and outbound SMTP delivery.

- **Package**: `@open-mercato/channel-imap` ⇒ **module id**: `channel_imap`
- **Provider key**: `imap` (registered in the hub's channel adapter registry)
- This is an integration provider package — keep all IMAP/SMTP-specific logic here. Do NOT add it to `packages/core`.

## Key Files (`src/modules/channel_imap/`)

| File | Purpose |
|------|---------|
| `integration.ts` | `IntegrationDefinition` (IMAP/SMTP credential fields, `healthCheck.service`, detail widget spot) |
| `di.ts` | `register(container)` — registers the adapter AND `channelImapHealthCheck` under the exact `healthCheck.service` name |
| `setup.ts` | Registers the adapter at import time; declares `defaultRoleFeatures` |
| `acl.ts` | `channel_imap.view`, `channel_imap.configure` |
| `lib/adapter.ts` | `ImapChannelAdapter` — implements the `ChannelAdapter` contract |
| `lib/credentials.ts` | Zod schemas: IMAP/SMTP credentials (+ SSRF host guard) + channel sync state |
| `lib/validate-credentials.ts` | Live LOGIN validation; rejects cleartext transport by default (M5) |
| `lib/imap-client.ts` | `ImapClient` (`imapflow`-backed: LIST, STATUS, per-mailbox fetch/search); `credentialsToConnection(credentials)` |
| `lib/inbound-sources.ts` | Selected-mailbox helpers: selectable mailboxes, per-folder cursors, cursor rebase on change |
| `lib/smtp-client.ts` | `SmtpClient` (`nodemailer`-backed); `credentialsToSmtpConnection(credentials)` |
| `lib/health.ts` | `channelImapHealthCheck` liveness probe (real IMAP LOGIN) |
| `lib/convert-outbound.ts` / `lib/normalize-inbound.ts` | RFC2822 outbound build / inbound MIME normalization |
| `lib/capabilities.ts` | `ChannelCapabilities` (`realtimePush: false`) |

## Adapter Contract

`lib/adapter.ts` implements `ChannelAdapter` from `@open-mercato/core/modules/communication_channels/lib/adapter`. Key methods: `sendMessage`, `normalizeInbound`, `convertOutbound`, `validateCredentials`, `fetchHistory`, `importHistory`, `resolveContact`.

- Credentials are a plain IMAP/SMTP blob on `IntegrationCredentials` (per-user scoped). No OAuth.
- `fetchHistory` is cursor-driven via UIDVALIDITY + UIDNEXT on `channelState`. Bootstrap persists the cursor and fetches zero messages; backlog import is explicit via `importHistory`. Each poll is bounded by `HARD_CAP` (`hasMore: true` re-enqueues).
- Optional `inboundSources` (mailbox paths, `.ai/specs/2026-11-29-channel-inbound-sources.md`): without it (or with exactly INBOX) the adapter makes the same calls and writes the same cursor as before. With it, INBOX keeps the top-level `uidValidity` / `uidNext` and other mailboxes live in `channelState.folders`; one `STATUS` round trip per tick skips idle mailboxes, `HARD_CAP` covers the whole tick with a rotating start (`folderRotation`), and an unreadable mailbox is reported in `HistoryPage.sourceIssues` without blocking the others. On the selected-mailboxes paths, fetches and searches that act on UIDs read under a known epoch pass `expectedUidValidity` (the default INBOX path does not); the built-in client compares it with the selected mailbox and throws `ImapUidValidityChangedError` on a mismatch, so a mailbox rebuilt after its STATUS is skipped instead of mapping old UIDs to new messages. A message without `Message-ID` outside INBOX gets `imap:<encoded path>:<uidValidity>:<uid>@<account>`. `prepareInboundSourcesChange` captures `STATUS` starts for added mailboxes; `applyInboundSourcesChange` rebases the cursor under the hub's row lock. Special-use `\Sent` / `\Drafts` / `\Trash` / `\Junk` / `\All`, a literal `Sent` without SPECIAL-USE, and `\Noselect` mailboxes cannot be selected.
- The clients are swappable via `setImapClient` / `setSmtpClient` (test-only hooks).

## Security Rules (MUST)

- **Reject cleartext transport.** `imapTls`/`smtpTls: 'none'` is rejected by `validateImapCredentials` unless `OM_CHANNEL_IMAP_ALLOW_INSECURE_TRANSPORT` is truthy. STARTTLS/implicit TLS always allowed.
- **SSRF guard.** Host strings are attacker-controlled; `credentials.ts` rejects private/loopback hosts unless `OM_CHANNEL_IMAP_ALLOW_INTERNAL_HOSTS` is truthy.
- Never log credential values.

## Health Check

`lib/health.ts` exports `channelImapHealthCheck`, registered in `di.ts` under the name declared in `integration.ts` (`healthCheck.service`). IMAP credentials carry everything needed for a real probe, so it does a cheap IMAP LOGIN (`connectAndValidate`) and skips the SMTP round-trip to stay within the hub's 10s budget. Invalid creds or a failed LOGIN ⇒ `unhealthy`.

## Env Vars

| Var | Default | Purpose |
|-----|---------|---------|
| `OM_CHANNEL_IMAP_ALLOW_INSECURE_TRANSPORT` | `false` | Permit `'none'` (cleartext) TLS mode in credential validation |
| `OM_CHANNEL_IMAP_ALLOW_INTERNAL_HOSTS` | `false` | Permit private/loopback IMAP/SMTP hosts (bypasses SSRF guard) |
| `OM_CHANNEL_IMAP_HARD_CAP_PER_POLL` | `200` | Max UIDs fetched per `fetchHistory` poll (across all selected mailboxes) |
| `OM_CHANNEL_IMAP_MAX_MIME_BYTES` | 50 MB | Largest message downloaded (by `RFC822.SIZE`, read before the body); larger ones are skipped and logged. Also the imapflow `maxLiteralSize` backstop |
| `OM_CHANNEL_IMAP_MAX_PAGE_BYTES` | 100 MB | Raw bytes one sync/import call holds; the rest is returned in `deferredUids` and resumed by the next call |

## After Changes

- Run `yarn generate` after adding/modifying module files (DI, setup, acl, integration).
- Run unit tests: `yarn test` (jest specs live under `lib/__tests__/`).
- If you change the `healthCheck.service` name, update both `integration.ts` AND `di.ts` so the hub can resolve it.
