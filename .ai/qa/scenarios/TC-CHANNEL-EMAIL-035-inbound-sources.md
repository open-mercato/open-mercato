# Test Scenario: Channel Inbound Sources (IMAP folders, Gmail labels)

## Test ID
TC-CHANNEL-EMAIL-035

## Category
Communications Hub / Channel-IMAP / Channel-Gmail

## Priority
High — the setting decides which private mail reaches the platform (#11160).

## Description
A mailbox owner chooses the IMAP folders or Gmail labels the channel reads (`.ai/specs/2026-11-29-channel-inbound-sources.md`). The route, validation, versioning and the profile dialog are automated in `packages/core/src/modules/communication_channels/__integration__/TC-CHANNEL-EMAIL-035-inbound-sources.spec.ts` against the test-seed adapter. This scenario covers the live provider behaviour, which needs a real IMAP account and a real Gmail grant.

## Prerequisites
- One IMAP channel and one Gmail channel connected in `/backend/profile/communication-channels`, both `connected`.
- IMAP: a folder `Offers` and a server-side rule "from `@supplier.example` → `Offers`". Gmail: a user label `Offers` and a filter "from `@supplier.example` → apply label `Offers`, skip the inbox".
- Two external senders: `buyer@supplier.example` and `private@other.example`.
- `yarn dev` running with workers (`AUTO_SPAWN_WORKERS=true`). For Gmail push, `OM_GMAIL_PUBSUB_TOPIC` configured and push registered (`Push active`).

## Test Steps

| Step | Action | Expected Result |
|---|---|---|
| 1 | Before changing anything, send one mail from each sender and poll both channels. | Both mails appear in Messages (default INBOX scope; the Gmail one from `@supplier.example` is NOT ingested because the filter skips the inbox). |
| 2 | Open the IMAP row menu → `Inbound folders`. | The dialog lists INBOX (checked), `Offers`, and shows `Sent`, `Drafts`, `Trash` / `Spam` disabled with "Holds sent or discarded mail". |
| 3 | Select only `Offers`, save with `⌘ + Enter`. | Flash "Inbound sources saved."; reopening the dialog shows only `Offers` checked. |
| 4 | Send one mail from each sender, poll the IMAP channel. | Only the `@supplier.example` mail (filed into `Offers`) is ingested; the `private@other.example` mail stays in INBOX and creates no `external_messages` / `message_channel_links` row and no Messages entry. |
| 5 | In the mail client, move an older INBOX mail into `Offers`, then poll. | The moved mail is ingested once. |
| 6 | Reply from the platform to the `Offers` thread; have the supplier reply again (it lands in `Offers`). | The reply threads into the same conversation; the outbound copy in `Sent` is not ingested as inbound. |
| 7 | Rename `Offers` on the server to `Offers-old`, then poll. | The channel row shows "Source not found or unreadable: Offers. Update the inbound sources."; other selected folders keep syncing. Opening the dialog lists `Offers (unavailable)`. |
| 8 | Gmail row menu → `Inbound labels`; select `Offers`, save. | Saved; with push active, the watch is re-registered (`Push active` stays) and `channel_state.historyId` is unchanged by the save. |
| 9 | Send one mail from each sender to the Gmail account. | Only the `@supplier.example` mail (labelled `Offers`, not in INBOX) is ingested, via push within seconds. |
| 10 | In Gmail, apply `Offers` to an older conversation that contains your own reply. | The supplier's messages in it are ingested; your own reply (SENT) and drafts are not. |
| 11 | Run `Import history` (30 days) on both channels. | Only mail in `Offers` (IMAP folder / Gmail label) is imported; already ingested mail is not duplicated. |
| 12 | Restore INBOX only in both dialogs and save. | Both channels return to the default; mail from `private@other.example` arriving afterwards is ingested again; no previously stored message is re-ingested. |

## Pass Criteria
- Steps 4 and 9: mail outside the selected sources is never persisted.
- Steps 5, 9 and 10: mail delivered to, moved into or labelled with a selected source is ingested once; the user's own SENT/DRAFT copies are not.
- Step 7: a missing source shows an actionable warning without stopping the other sources.
- Steps 8 and 12: changing the setting skips no mail that arrived in a still-selected source and re-ingests nothing.

## Fail Criteria
- An INBOX-only private mail appears in Messages while only `Offers` is selected.
- A renamed or deleted source makes the channel stop syncing entirely or flip to `error`.
- Saving the Gmail setting moves `channel_state.historyId` forward without fetching the history in between.
