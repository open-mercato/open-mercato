# MS365 inbound sync holds a whole delta/list page of parsed messages in memory with no byte bound

Striga finding c31d284e-afad-4c84-afac-76c842085108 (MEDIUM, CWE-770/CWE-400).

## Reproduction

Test: `packages/channel-ms365/src/modules/channel_ms365/lib/__tests__/adapter.test.ts`, describe `Ms365ChannelAdapter page byte budget` (AC-1..AC-3). The tests lower `OM_CHANNEL_MS365_MAX_PAGE_BYTES` to 1500 and serve ~1.2 KB messages.

Recorded command: `cd packages/channel-ms365 && npx jest src/modules/channel_ms365/lib/__tests__/adapter.test.ts -t 'page byte budget'`

What happens: `fetchHistory` and `importHistory` fetch and normalize every candidate of the Graph page (up to 200, each up to the 50 MB MIME cap) into one array before returning, so a page of large mail can hold gigabytes in the poll worker. What should happen: a call stops once the raw bytes it holds reach a budget, returns what it has with `hasMore: true`, and the next call resumes after the consumed messages without re-fetching them.

## Root cause

`packages/channel-ms365/src/modules/channel_ms365/lib/adapter.ts`, `fetchAndNormalize`: the loop over stubs bounds only the message count (`maxMessages`, unbounded for delta) and pushes every normalized message into `out`. The page size clamp (1..200) and the per-message MIME cap (`OM_CHANNEL_MS365_MAX_MIME_BYTES`) bound each message, but nothing bounds their sum. The delta state also had no way to resume mid-page: the existing transient-failure path pins the incoming link and re-fetches the whole page, which would loop forever if the stop were deterministic.

## Blast radius

Searched: `grep -n "fetchAndNormalize\|out.push" packages/channel-*/src/modules/*/lib/adapter.ts`, and every caller of `fetchAndNormalize` in the ms365 adapter.

- `channel-ms365` `ingestDeltaPage` (fetchHistory, incl. bootstrap and 410 re-bootstrap): affected. Fixed (AC-1, AC-2).
- `channel-ms365` `importHistory`: affected, same helper. Fixed (AC-3); the resume reuses the existing `doneKeys` cursor.
- `channel-gmail` `fetchAndNormalize` (`lib/adapter.ts`): same shape (decoded `format=raw` messages accumulated per history page, no aggregate byte bound), but a different pagination and cursor model (historyId), so a different fix. Follow-up.
- `channel-imap` `fetchUidRange` / adapter: covered by its own Striga finding 82f0ad2f-1c41-4d1b-b3c3-1658a74e6730 (raw RFC822 buffered with no per-message cap either); different cause and fix, left for its own run.

##### AC-1: a delta page stops at the byte budget and resumes after the consumed messages
- WHEN an incremental delta page holds more raw MIME bytes than `OM_CHANNEL_MS365_MAX_PAGE_BYTES`
- THEN `fetchHistory` returns the messages fetched until the budget was reached with `hasMore: true`, keeps the incoming link and watermark, and records the consumed Graph ids
- AND the next call re-reads the same link, skips the consumed ids, and advances the link and watermark (covering the earlier part of the page) once the page is done

##### AC-2: a bootstrap delta page stopped at the byte budget resumes after the consumed messages
- WHEN the first (bootstrap) delta page exceeds the budget
- THEN the next call re-bootstraps, skips the consumed ids, and continues with the page's next link

##### AC-3: an import list page stops at the byte budget and resumes after the consumed messages
- WHEN an import list page exceeds the budget
- THEN `importHistory` returns what it has with `hasMore: true` and the next call continues the same page without re-fetching the consumed messages

## Follow-ups
- Gmail `fetchAndNormalize` accumulates a whole history page of decoded raw messages with no aggregate byte bound: https://github.com/open-mercato/open-mercato/issues/13189
