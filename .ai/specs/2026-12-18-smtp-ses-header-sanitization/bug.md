# SMTP and SES email adapters forward caller-supplied `from`, `replyTo` and `subject` with CR/LF intact

## Reproduction
Tests `AC-1` in `packages/channel-smtp/src/modules/channel_smtp/lib/__tests__/adapter.test.ts` and `AC-2` in `packages/channel-ses/src/modules/channel_ses/lib/__tests__/adapter.test.ts` pass channel metadata whose `from`, `replyTo` and `subject` contain `\r\n` followed by an extra header (`Bcc: ...`, `X-Injected: 1`) through `convertOutbound` and `sendMessage`.

Recorded command:

```
cd packages/channel-smtp && npx jest src/modules/channel_smtp/lib/__tests__/adapter.test.ts -t 'header sanitization' && cd ../channel-ses && npx jest src/modules/channel_ses/lib/__tests__/adapter.test.ts -t 'header sanitization'
```

What happens: `convertOutbound` returns the values with the CR/LF intact, and `sendMessage` hands them unchanged to the SMTP transport / nodemailer `sendMail`. What should happen: like `to` in the same adapters and every header-shaped field in the Resend adapter and `channel-imap/lib/convert-outbound.ts`, they are passed through `sanitizeHeaderValue` so no CR/LF reaches the mail composer.

Caller reach: `POST /api/communication_channels/send-as-user` spreads caller `channelMetadata` first and overrides only `to`/`cc`/`bcc`/`subject`/threading keys, so a caller-supplied `from`/`replyTo` reaches these adapters. `POST .../channels/:id/test-send` passes the caller's `subject` straight to `sendMessage`.

Impact is defence in depth: nodemailer itself folds CR/LF out of header values, so no extra header was observed on the wire. The project's own rule is not to rely on the downstream composer for this.

## Root cause
`packages/channel-smtp/src/modules/channel_smtp/lib/adapter.ts` (`sendMessage`: subject, `from`, `replyTo`; `convertOutbound`: subject, `from`, `replyTo`) and `packages/channel-ses/src/modules/channel_ses/lib/adapter.ts` (same places; SES pins the final `from` to the operator sender, so only `subject` and `replyTo` reach nodemailer from `sendMessage`) read these keys with `stringOrUndefined` only, while `to` is mapped through `sanitizeHeaderValue`. The Resend adapter, written from the same template, uses a local `headerOrUndefined` (`stringOrUndefined` + `sanitizeHeaderValue`) for exactly these fields; SMTP and SES never got it.

## Blast radius
Searched with `grep -rnE "(meta|metadata|channelMetadata)\.(from|replyTo|subject|cc|bcc)\b" packages/channel-*/src packages/core/src/modules/communication_channels` and reviewed each email adapter's send path.

- `channel-smtp` adapter (`sendMessage`, `convertOutbound`): affected. Fixed here (AC-1).
- `channel-ses` adapter (`sendMessage`, `convertOutbound`): affected. Fixed here (AC-2).
- `channel-resend` adapter: not affected, uses `headerOrUndefined` for subject/from/replyTo.
- `channel-gmail` `convert-outbound.ts`: not affected; subject/cc/bcc reach the shared MIME builder (`email-mime.ts` `buildMimeMessage`), which applies `sanitizeHeaderValue` to every header.
- `channel-ms365` `convert-outbound.ts`: not affected; values go into a Graph JSON payload, not raw MIME headers.
- `channel-imap` `convert-outbound.ts`: not affected, sanitizes every header field.
- `channel-imap` `adapter.ts` `sendMessage` (lines ~137-147): possibly affected. It forwards `meta.subject`, `meta.cc`, `meta.bcc`, `meta.inReplyTo`, `meta.references`, `meta.messageId` unsanitized; on the delivery path they were sanitized by `convertOutbound`, but test-send calls `sendMessage` directly with the caller's `subject`. Different adapter and more fields; follow-up.
- SMTP/SES attachment `filename`/`contentType`: not affected; nodemailer encodes the filename as an RFC 2231 parameter and strips CR/LF from `Content-Type`.

##### AC-1: SMTP adapter strips CR/LF from from, replyTo and subject
- WHEN SMTP channel metadata carries `from`, `replyTo` or `subject` containing CR/LF
- THEN `convertOutbound` returns them with CR/LF replaced by spaces, and `sendMessage` passes values without CR/LF to the SMTP transport

##### AC-2: SES adapter strips CR/LF from from, replyTo and subject
- WHEN SES channel metadata carries `from`, `replyTo` or `subject` containing CR/LF
- THEN `convertOutbound` returns them with CR/LF replaced by spaces, and `sendMessage` passes values without CR/LF to nodemailer

## Follow-ups
- IMAP adapter `sendMessage` forwards subject/cc/bcc/threading headers from raw metadata without `sanitizeHeaderValue` (reachable via test-send): https://github.com/open-mercato/open-mercato/issues/13184
