# Inbound IMAP fetch buffers whole RFC822 messages with no byte cap

Striga finding 82f0ad2f (MEDIUM, CWE-770 / CWE-400). A user who connects an IMAP channel to a server they control can make the poll worker download and parse messages of any size: one poll pulls up to 200 full message bodies into memory and runs `mailparser.simpleParser` over each, so memory and CPU scale with what the remote server chooses to send.

## Reproduction

Test: `packages/channel-imap/src/modules/channel_imap/lib/__tests__/fetch-byte-budget.test.ts` drives the real `ImapflowClient` (and the adapter on top of it) over a mocked `imapflow` that serves a mailbox of messages with known sizes. The byte limits are lowered through `OM_CHANNEL_IMAP_MAX_MIME_BYTES=2000` and `OM_CHANNEL_IMAP_MAX_PAGE_BYTES=2500`.

Recorded command: `cd packages/channel-imap && npx jest src/modules/channel_imap/lib/__tests__/fetch-byte-budget.test.ts`

On the unfixed code all seven cases fail: the oversized message is downloaded and parsed, every message of the range is held in one call, `fetchHistory` returns `hasMore: false` with everything at once, and imports return every message in one page. Expected: oversized bodies are never fetched, and one call holds at most the page budget with the rest resumed by the next call.

## Root cause

`packages/channel-imap/src/modules/channel_imap/lib/imap-client.ts`, `ImapflowClient.fetchUidRange`: it issues `UID FETCH <range> (BODY[] ...)` (`source: true`) and pushes every returned buffer into one array. The only bound is the message count (`opts.limit`). `openConnection` passes no `maxLiteralSize` / `maxResponseSize` to imapflow, whose defaults are 1 GB per literal and 2 GB per response. The adapter (`adapter.ts`, `fetchHistory`, `fetchHistoryFromSources`, `importHistory`, `importHistoryFromSources`) then normalizes every buffer with `simpleParser`, which parses the whole message in memory. The post-parse attachment caps in `email-mime.ts` run too late to help.

## Blast radius

Searched with `grep -rn -e "source: true" -e "imapflow'" --include='*.ts' packages apps external` and `grep -rln simpleParser --include='*.ts' packages external` (excluding tests and `dist`).

- `channel-imap/lib/imap-client.ts` `fetchUidRange`: affected; the one place that downloads IMAP bodies. Fixed here.
- `channel-imap/lib/adapter.ts`, the four callers of `fetchUidRange` (INBOX poll, selected-mailboxes poll, INBOX import, selected-mailboxes import): affected through the client; each must resume what the byte budget leaves behind instead of dropping it. Fixed here.
- `channel-imap/lib/adapter.ts` `normalizeInbound(raw)`: not affected; it parses a payload the hub already stored (dead-letter replay), not bytes from the remote server.
- `channel-ms365` (`getMessageMime` + `simpleParser`): same class of problem, already handled by its per-message cap and by draft PR #13190 (page byte budget). Not touched.
- `channel-gmail` (`simpleParser` over fetched raw messages): same class, different cursor model; tracked by #13189. Not touched.
- `__integration__/TC-CHANNEL-EMAIL-036.spec.ts` imports `ImapFlow` as a test fixture: not affected.

##### AC-1: An oversized message is never downloaded
- WHEN a mailbox holds a message whose `RFC822.SIZE` is over `OM_CHANNEL_IMAP_MAX_MIME_BYTES` (default 50 MB)
- THEN `fetchUidRange` does not fetch its body, logs a warning, returns it in `skippedUids`, and the imapflow connection refuses any literal over that size

##### AC-2: One fetch holds at most the page budget
- WHEN the messages of a range add up to more than `OM_CHANNEL_IMAP_MAX_PAGE_BYTES` (default 100 MB)
- THEN `fetchUidRange` downloads only the leading messages that fit (at least one) and returns the rest in `deferredUids`

##### AC-3: The INBOX poll resumes deferred mail
- WHEN an INBOX poll goes over the page budget
- THEN it returns `hasMore: true` with the cursor just past the last message it returned, and the next poll returns the rest

##### AC-4: The INBOX poll steps over an oversized message
- WHEN the only new message is over the size cap
- THEN the poll returns no message, does not download it, and moves the cursor past it

##### AC-5: An INBOX history import keeps deferred UIDs
- WHEN an import page goes over the page budget
- THEN the deferred UIDs stay in the import cursor and the next page imports them

##### AC-6: A selected-mailboxes poll shares one budget
- WHEN several selected mailboxes have new mail that together goes over the page budget
- THEN the poll stops fetching once the budget is used, returns `hasMore: true`, keeps the untouched mailboxes' cursors, and the next poll returns the rest

##### AC-7: A selected-mailboxes import keeps deferred UIDs
- WHEN a multi-mailbox import page goes over the page budget
- THEN the deferred UIDs stay in the cursor and the following pages import every message

## Follow-ups

- None
