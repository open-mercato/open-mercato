# IMAP channel set to STARTTLS sends the mailbox password in cleartext when the upgrade does not happen

## Reproduction
Test: `packages/channel-imap/src/modules/channel_imap/lib/__tests__/imap-client-starttls.test.ts`. Its `imapflow` fake follows imapflow 1.7.6 (`startSession` → `upgradeToSTARTTLS` → `authenticate`): with `doSTARTTLS` left undefined, a server (or an on-path attacker) that does not advertise STARTTLS gets an opportunistic no-op upgrade, and LOGIN is sent over the plain socket.

Recorded command: `yarn workspace @open-mercato/channel-imap jest src/modules/channel_imap/lib/__tests__/imap-client-starttls.test.ts`

What happens: `connectAndValidate` does reject, but only after `LOGIN user pass` was sent in cleartext. What should happen: the connection fails before authentication and no credentials leave the process unencrypted.

## Root cause
`packages/channel-imap/src/modules/channel_imap/lib/imap-client.ts`, `openConnection`: for `transport: 'starttls'` the client is built with `secure: false` and no `doSTARTTLS`, so imapflow treats STARTTLS as optional. `await client.connect()` runs the whole session start, authentication included, and the `secureConnection === true` check after it only detects the downgrade after the password crossed the wire. The fix passes `doSTARTTLS: true` for the `starttls` transport, which makes imapflow throw `Server does not support STARTTLS` before `authenticate()`. The post-connect check stays as a second guard.

## Blast radius
Searched `grep -rln "new ImapFlow\|createTransport(\|nodemailer" packages apps` (excluding build output) and `grep -n "requireTLS\|secure:" ` in the hits.
- `packages/channel-imap/src/modules/channel_imap/lib/imap-client.ts` (`new ImapFlow`): affected; the only ImapFlow construction in the repo. Fixed here.
- `packages/channel-imap/src/modules/channel_imap/lib/smtp-client.ts`: not affected; nodemailer gets `requireTLS: transport === 'starttls'`, which refuses to authenticate without the upgrade.
- `packages/channel-smtp/src/modules/channel_smtp/lib/transport.ts`: not affected; same `requireTLS: tls === 'starttls'`.
- `packages/channel-ses`, `packages/core/.../email-mime.ts`: not affected; they use nodemailer only for MIME building / SES, no SMTP/IMAP auth.
- `transport: 'none'` keeps imapflow's default (opportunistic) behavior; it is an explicit, env-gated cleartext opt-in, so out of scope.

##### AC-1: STARTTLS transport never authenticates over cleartext
- WHEN an IMAP channel with transport `starttls` connects to a server that does not advertise STARTTLS (or has it stripped)
- THEN the connection fails before LOGIN/AUTHENTICATE and no credentials are sent in cleartext

##### AC-2: STARTTLS transport still works against a server that supports it
- WHEN an IMAP channel with transport `starttls` connects to a server that advertises STARTTLS
- THEN the connection is upgraded and succeeds

## Follow-ups
- None
