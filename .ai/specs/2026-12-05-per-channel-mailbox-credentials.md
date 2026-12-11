# One credentials row per mailbox channel

Issue: #11702. Related: #4866 (organization-shared mailboxes).

## TLDR

Mailbox credentials were stored once per (provider, tenant, organization, user), so a second mailbox of the same provider overwrote the first. Each user-owned channel now has its own row, and `CommunicationChannel.credentialsRef` is the only way to reach it.

## Problem

Connect and the OAuth callback saved `channel_<provider>` by scope. Every reader resolved by the same scope and used `credentialsRef` only as a flag. The first mailbox polled with the second mailbox's credentials and silently stopped receiving.

## Design

- `integration_credentials.credential_key uuid null`. `NULL` is the scope row; a value marks an instance row. For channels the key is the channel id.
- Unique indexes: `integration_credentials_user_lookup_idx` now covers only rows with `credential_key is null`; `integration_credentials_key_uq` covers live keyed rows.
- Credentials service: `saveInstance` (create or overwrite by key, returns the row id), `resolveById` and `saveById` (exact row in the tenant, organization and user scope; no tenant-row or bundle fallback). Scope-based methods ignore instance rows.
- Connect chooses the channel to heal or insert first, under the owner connection lock, then writes that channel's row. A rejected duplicate mailbox writes nothing.
- Polling, history import, push, delivery, reactions, webhook verification, test send and token refresh of user-owned channels go through `credentialsRef`.
- Tenant-wide channels and the OAuth client app configuration keep the scope rows.

## Out of scope

Deleting credentials rows on disconnect or delete, organization-owned channels (#4866), tenant-wide providers and the integrations admin editor.

## Migration & Backward Compatibility

- Schema: one nullable column and one index are added. `integration_credentials_user_lookup_idx` keeps its name and gets a narrower predicate. Existing rows keep `credential_key = null`, and existing `credentialsRef` values keep working.
- Data (one-time): for each user and provider that ever had two different mailboxes (disconnected and deleted channels count), every channel still holding a `credentials_ref` goes to `requires_reauth` with the reference cleared. Disconnect clears the reference, so current sharing alone would miss a survivor holding the other mailbox's secrets. Some reconnects are precautionary. Superseded duplicates are not counted. The migration also clears missing or out-of-scope references. Disconnect undo requires reconnect if its saved reference cannot be verified as the channel’s own instance row.
- Service: three methods are added. Scope-based reads no longer return credentials of mailboxes connected after the upgrade; third-party readers move to `resolveById`. A DI replacement of the service must add the new methods.
- Rolling upgrade is unsupported: stop previous processes before migrating, because previous code can overwrite and blank rows across mailboxes. Rollback needs the SQL in `UPGRADE_NOTES.md` first, which also moves affected channels to `requires_reauth`.
- Known limits: a second mailbox rejected by the cross-provider duplicate guard may already have overwritten the shared row.
- The credential write inside the connect transaction runs in a savepoint, so a failed statement ends in `requires_reauth` instead of aborting the connect.
- Discord channels are user-owned and read through `credentials_ref`; interaction jobs carry it, and jobs queued earlier look it up on the channel.
- Operator and module author steps: `UPGRADE_NOTES.md`.

## Integration coverage

- `POST /api/communication_channels/channels/connect/credentials` twice for one user: distinct `credentialsRef`, first row untouched, reconnect keeps the other row.
- Poll and send of each channel use that channel's credentials.

## Changelog

- 2026-12-05: Initial version.
