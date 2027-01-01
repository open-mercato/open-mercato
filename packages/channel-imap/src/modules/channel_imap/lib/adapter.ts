import type {
  ApplyInboundSourcesChangeInput,
  ChannelAdapter,
  InboundSourceIssue,
  InboundSourceOption,
  InboundSourcesChangePlan,
  ListInboundSourcesInput,
  PrepareInboundSourcesChangeInput,
  ConvertOutboundInput,
  ChannelNativeContent,
  FailedInboundMessage,
  FetchHistoryInput,
  GetMessageStatusInput,
  HistoryPage,
  ImportHistoryInput,
  ImportHistoryPage,
  InboundMessage,
  MessageStatus,
  NormalizedInboundMessage,
  ResolveContactInput,
  ContactHint,
  SendMessageInput,
  SendMessageResult,
  ValidateCredentialsInput,
  ValidateCredentialsResult,
  VerifyWebhookInput,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { imapCapabilities } from './capabilities'
import { imapCredentialsSchema, imapChannelStateSchema, type ImapCredentials, type ImapChannelState } from './credentials'
import {
  credentialsToConnection,
  getImapClient,
  type ImapClient,
  type ImapConnectionOptions,
  ImapUidValidityChangedError,
  type ImapFetchedMessage,
  type ImapMailboxStatus,
} from './imap-client'
import {
  IMAP_INBOX,
  buildInboundSourceOptions,
  configuredImapSources,
  effectiveImapSources,
  rebaseImapStateForSources,
  readImapFolderCursors,
  type ImapFolderCursor,
} from './inbound-sources'
import {
  credentialsToSmtpConnection,
  getSmtpClient,
  isSmtpMessageTooLarge,
  type SmtpMessage,
  type SmtpSendResult,
} from './smtp-client'
import { convertOutboundForEmail } from './convert-outbound'
import { buildImapFallbackMessageId, normalizeInboundImapMessage } from './normalize-inbound'
import { validateImapCredentials } from './validate-credentials'
import { emailResolveContact } from '@open-mercato/core/modules/communication_channels/lib/email-contact'
import { classifyOutboundError, smtpRecipientFailure } from '@open-mercato/core/modules/communication_channels/lib/error-classification'
import {
  buildFailedInboundMessage,
  createPageParseBudget,
  createSanitizedParseTelemetryError,
} from '@open-mercato/core/modules/communication_channels/lib/parse-mime'
import {
  decodeCursor,
  encodeCursor,
  sanitizeHeaderValue,
} from '@open-mercato/core/modules/communication_channels/lib/email-mime'
import { resolveOutboundAttachmentBytes } from '@open-mercato/core/modules/communication_channels/lib/outbound-attachments'
import { getImportHistoryLimits } from '@open-mercato/core/modules/communication_channels/lib/import-history-limits'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('channel_imap')

type ImapMailboxFailureCode =
  | 'channel_imap.mailbox_fetch_failed'
  | 'channel_imap.mailbox_search_failed'
  | 'channel_imap.inbound_parse_failed'

function reportMailboxFailure(error: unknown, code: ImapMailboxFailureCode, attributes?: Record<string, string | number>): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'channel_imap', code, ...(attributes ? { attributes } : {}) })
  } catch {
    logger.warn('could not report a mailbox failure', { code })
  }
}

/**
 * IMAP+SMTP `ChannelAdapter`. Inbound is polling-driven (`realtimePush: false`),
 * outbound is SMTP. Threading is RFC2822 (In-Reply-To / References).
 *
 * Why this adapter omits some methods:
 *   - `verifyWebhook` — IMAP has no webhook; we return a no-op event with
 *     `eventType: 'other'` so the hub's webhook route returns 202 if anyone
 *     ever POSTs at `/api/communication_channels/webhook/imap`.
 *   - `getStatus` — IMAP has no delivery-status concept beyond `\Seen`; we
 *     return `{ status: 'sent' }` as a best-effort placeholder.
 *   - No `sendReaction` / `editMessage` / `deleteMessage` — email doesn't
 *     support these capabilities.
 */
class ImapChannelAdapter implements ChannelAdapter {
  readonly providerKey = 'imap'
  readonly channelType = 'email'
  readonly capabilities = imapCapabilities

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const credentials = parseCredentialsOrThrow(input.credentials)

    let native: ChannelNativeContent
    try {
      native = await convertOutboundForEmail({
        body: input.content.html ?? input.content.text ?? '',
        bodyFormat: input.content.bodyFormat ?? (input.content.html ? 'html' : 'text'),
        attachments: input.content.attachments,
        channelMetadata: input.metadata,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Outbound conversion failed'
      return { externalMessageId: '', status: 'failed', error: message }
    }
    const meta = (native.metadata ?? {}) as Record<string, unknown>
    const to = Array.isArray(meta.to) ? (meta.to as string[]) : []
    const cc = Array.isArray(meta.cc) ? (meta.cc as string[]) : []
    const bcc = Array.isArray(meta.bcc) ? (meta.bcc as string[]) : []
    if (to.length + cc.length + bcc.length === 0) {
      return { externalMessageId: '', status: 'failed', error: '[internal] Email send requires at least one recipient' }
    }

    // Attachments arrive as bytes the hub read from the attachments module (or
    // as `data:` URLs); a remote URL is refused rather than fetched.
    let attachments: SmtpMessage['attachments']
    try {
      attachments = native.content.attachments?.map((attachment) => ({
        filename: sanitizeHeaderValue(attachment.fileName) || 'attachment',
        content: asBuffer(resolveOutboundAttachmentBytes(attachment)),
        contentType: attachment.mimeType,
        inline: attachment.inline,
      }))
    } catch (error) {
      const message = error instanceof Error ? error.message : '[internal] Outbound attachment is not readable'
      return { externalMessageId: '', status: 'failed', error: message }
    }

    const smtp = getSmtpClient()
    let result: SmtpSendResult
    try {
      result = await smtp.send(credentialsToSmtpConnection(credentials), {
        from: credentials.fromAddress,
        to,
        cc: Array.isArray(meta.cc) ? cc : undefined,
        bcc: Array.isArray(meta.bcc) ? bcc : undefined,
        subject: typeof meta.subject === 'string' ? (meta.subject as string) : undefined,
        text: native.content.text,
        html: native.content.html,
        inReplyTo: typeof meta.inReplyTo === 'string' ? (meta.inReplyTo as string) : undefined,
        references: Array.isArray(meta.references) ? (meta.references as string[]) : undefined,
        messageId: typeof meta.messageId === 'string' ? (meta.messageId as string) : undefined,
        attachments,
      })
    } catch (error) {
      const refusal = smtpRecipientFailure(error)
      if (refusal) return refusal
      if (isSmtpMessageTooLarge(error)) {
        return {
          externalMessageId: '',
          status: 'failed',
          error: '[internal] The mail server rejected the message as too large (message_too_large)',
        }
      }
      throw error
    }

    // Best-effort append to Sent — many servers auto-store via "Submission" but not all do.
    const imap = getImapClient()
    try {
      // Skip when the RFC2822 bytes are empty (MailComposer build failed upstream):
      // appending a 0-byte buffer would create a corrupt Sent-folder entry, and the
      // send itself already succeeded.
      if (result.raw.length > 0) {
        await imap.appendSent(credentialsToConnection(credentials), result.raw)
      }
    } catch (appendError) {
      // Best-effort: many servers auto-store sent mail via Submission, and the
      // Sent mailbox name is provider-specific (localized, or "[Gmail]/Sent Mail").
      // Log so operators can diagnose missing Sent-folder archival rather than
      // failing the send.
      logger.warn('failed to append outbound message to Sent folder', { err: appendError })
    }

    const rejected = result.rejected ?? []
    // A partial rejection is reported like channel-smtp does: failed, carrying the
    // accepted/rejected split so the hub marks only the rejected recipients failed.
    // The error text carries counts only: the hub classifies failures by scanning it.
    if (rejected.length > 0) {
      const accepted = result.accepted ?? []
      return {
        externalMessageId: result.messageId,
        conversationId: input.conversationId,
        status: 'failed',
        error: `SMTP_SEND_PARTIALLY_REJECTED: relay rejected ${rejected.length} of ${accepted.length + rejected.length} recipients`,
        metadata: { response: result.response, accepted, rejected, ...(result.rejectedTransient ? { rejectedTransient: result.rejectedTransient } : {}) },
      }
    }

    return {
      externalMessageId: result.messageId,
      conversationId: input.conversationId,
      status: 'sent',
      metadata: { response: result.response },
    }
  }

  async verifyWebhook(_input: VerifyWebhookInput): Promise<InboundMessage> {
    return { raw: {}, eventType: 'other', metadata: { reason: 'imap-does-not-use-webhooks' } }
  }

  async getStatus(_input: GetMessageStatusInput): Promise<MessageStatus> {
    return { status: 'sent' }
  }

  async convertOutbound(input: ConvertOutboundInput): Promise<ChannelNativeContent> {
    return convertOutboundForEmail(input)
  }

  async normalizeInbound(raw: InboundMessage): Promise<NormalizedInboundMessage> {
    const rawBuffer = pickRawMimeBuffer(raw)
    const accountIdentifier = pickAccountIdentifier(raw)
    const uid = pickUid(raw)
    return normalizeInboundImapMessage({
      rawMessage: rawBuffer,
      uid,
      accountIdentifier,
    })
  }

  async validateCredentials(input: ValidateCredentialsInput): Promise<ValidateCredentialsResult> {
    return validateImapCredentials(input.credentials)
  }

  async listInboundSources(input: ListInboundSourcesInput): Promise<InboundSourceOption[]> {
    const credentials = parseCredentialsOrThrow(input.credentials)
    const imap = getImapClient()
    if (typeof imap.listMailboxes !== 'function') {
      throw new Error('[internal] IMAP client cannot list mailboxes')
    }
    const mailboxes = await imap.listMailboxes(credentialsToConnection(credentials))
    return buildInboundSourceOptions(mailboxes)
  }

  async prepareInboundSourcesChange(input: PrepareInboundSourcesChangeInput): Promise<InboundSourcesChangePlan> {
    const previous = new Set(effectiveImapSources(input.previousSources))
    const added = effectiveImapSources(input.nextSources).filter((path) => !previous.has(path))
    if (added.length === 0) return {}
    const credentials = parseCredentialsOrThrow(input.credentials)
    const statuses = await statusOrThrow(getImapClient(), credentialsToConnection(credentials), added)
    const starts: Record<string, ImapFolderCursor> = {}
    const issues: InboundSourceIssue[] = []
    for (const status of statuses) {
      if ('error' in status) {
        issues.push({ source: status.path, code: status.error.code, message: status.error.message })
        continue
      }
      if (status.state.uidNext === undefined) {
        issues.push({ source: status.path, code: 'unavailable' })
        continue
      }
      starts[status.path] = { uidValidity: status.state.uidValidity, uidNext: status.state.uidNext }
    }
    return { data: { starts }, ...(issues.length > 0 ? { issues } : {}) }
  }

  applyInboundSourcesChange(input: ApplyInboundSourcesChangeInput): Record<string, unknown> {
    return rebaseImapStateForSources(input)
  }

  async fetchHistory(input: FetchHistoryInput): Promise<HistoryPage> {
    const configuredSources = configuredImapSources(input.inboundSources)
    if (configuredSources) return this.fetchHistoryFromSources(input, configuredSources)
    const credentials = parseCredentialsOrThrow(input.credentials)
    const channelState = imapChannelStateSchema.parse(input.channelState ?? {}) satisfies ImapChannelState
    const imap = getImapClient()
    const connection = credentialsToConnection(credentials)

    // Spec B § Bounded, cursor-driven IMAP inbound:
    //   - Bootstrap (no cursor): SELECT INBOX, persist UIDVALIDITY + UIDNEXT,
    //     return ZERO messages. Backlog import happens via the explicit
    //     `/import-history` endpoint, not via the silent connect flow.
    //   - Incremental (cursor exists): UID FETCH `previousUidNext:*`, capped
    //     at HARD_CAP = 200. If more available, set `hasMore: true` so the
    //     hub re-enqueues immediately and drains the backlog.
    //   - UIDVALIDITY mismatch: discard cursor and treat as bootstrap (the
    //     mailbox was recreated or renamed; we cannot trust the prior cursor).
    const folderState = await imap.selectInbox(connection)
    const previousUidValidity = toNumberOrUndefined(channelState.uidValidity)
    const uidValidity = folderState.uidValidity ?? previousUidValidity
    const previousUidNext = toNumberOrUndefined(channelState.uidNext)
    const serverUidNext = toNumberOrUndefined(folderState.uidNext)
    const HARD_CAP = clampHardCap(input.limit)

    const uidValidityMismatch =
      previousUidValidity !== undefined &&
      folderState.uidValidity !== undefined &&
      folderState.uidValidity !== previousUidValidity
    if (uidValidityMismatch) {
      logger.warn('UIDVALIDITY changed for INBOX — discarding cursor and re-bootstrapping', {
        previousUidValidity,
        uidValidity: folderState.uidValidity,
      })
    }
    const needsBootstrap =
      uidValidityMismatch || previousUidNext === undefined || previousUidNext === null

    let fetched: { uid: number; rawBody: Buffer; internalDate?: Date; flags?: string[] }[]
    let hasMore = false
    if (needsBootstrap) {
      // ── Bootstrap: persist cursor only, fetch zero messages ─────────────
      // Spec B § Bootstrap. The "1M inbox" failure mode is fixed by
      // construction: a fresh user sees zero history until they explicitly
      // request `/import-history`. Set `hasMore: false` so the poll worker
      // does NOT immediately re-enqueue.
      fetched = []
      hasMore = false
    } else if (previousUidNext !== undefined && serverUidNext !== undefined && previousUidNext >= serverUidNext) {
      // ── Idle: UIDNEXT did not advance, so there is no new mail ──────────
      // Skip the FETCH entirely. IMAP `<n>:*` always matches at least the
      // highest existing UID, so an idle mailbox would otherwise re-fetch and
      // re-normalize one already-ingested message every tick. The cursor is
      // retained downstream (an empty fetch does not advance it).
      fetched = []
      hasMore = false
    } else {
      // ── Incremental: UID FETCH previousUidNext:* up to HARD_CAP ─────────
      // On a mature mailbox this is typically 0-N UIDs. The HARD_CAP bounds
      // the per-poll wall-clock + DB transaction size; if more remain, the
      // hub re-enqueues us immediately via `hasMore: true`.
      const range = `${previousUidNext}:*`
      // Fetch up to HARD_CAP + 1 so we can detect whether more remain
      // without paying for an extra round-trip later.
      const probeLimit = HARD_CAP + 1
      // `<n>:*` also matches the highest existing message when its UID is below
      // `n`, which would import mail from before the cursor. Sort ascending by
      // UID (RFC 3501 does not guarantee ascending FETCH order) so a mid-page
      // parse-budget yield never advances `uidNext` past a lower unprocessed UID.
      const raw = (await imap.fetchUidRange(connection, range, {
        limit: probeLimit,
        ...(uidValidity !== undefined ? { expectedUidValidity: uidValidity } : {}),
      }))
        .filter((item) => item.uid >= Number(previousUidNext))
        .sort((left, right) => left.uid - right.uid)
      if (raw.length > HARD_CAP) {
        fetched = raw.slice(0, HARD_CAP)
        hasMore = true
      } else {
        fetched = raw
        hasMore = false
      }
    }

    const messages: NormalizedInboundMessage[] = []
    const failedMessages: FailedInboundMessage[] = []
    const parseBudget = createPageParseBudget()
    let processedCount = 0
    let highestProcessedUid = 0
    for (const item of fetched) {
      if (processedCount > 0 && parseBudget.exceeded()) {
        hasMore = true
        break
      }
      try {
        const normalized = await normalizeInboundImapMessage({
          rawMessage: item.rawBody,
          uid: item.uid,
          uidValidity,
          accountIdentifier: credentials.fromAddress,
          // INTERNALDATE is when the server received the message; the MIME Date
          // header is the sender's and must not date the platform message (#6095).
          receivedAt: item.internalDate,
        })
        messages.push(normalized)
      } catch (error) {
        if (classifyOutboundError(error).transient) throw error
        const telemetry = createSanitizedParseTelemetryError(error)
        logger.warn('permanent IMAP inbound parse failure; skipping message for dead-letter', {
          uid: item.uid,
          reason: telemetry.reason,
        })
        reportMailboxFailure(telemetry.error, 'channel_imap.inbound_parse_failed', {
          uid: item.uid,
          reason: telemetry.reason,
        })
        failedMessages.push(buildFailedInboundMessage({
          externalMessageId: buildImapFallbackMessageId({
            uid: item.uid,
            uidValidity,
            accountIdentifier: credentials.fromAddress,
          }),
          externalUid: String(item.uid),
          error,
          rawMessage: item.rawBody,
          channelMetadata: { uid: item.uid },
        }))
      }
      processedCount += 1
      if (item.uid > highestProcessedUid) highestProcessedUid = item.uid
    }

    // Cursor advancement contract:
    //   - Bootstrap: persist the server's current UIDNEXT so the next poll
    //     becomes incremental from this point onward (intentionally skips the
    //     pre-existing backlog; use `/import-history` to pull it).
    //   - Incremental: persist `highestProcessedUid + 1` — NEVER the server's
    //     UIDNEXT. When nothing was processed we retain `previousUidNext` so
    //     the next poll resumes from the same point.
    const advancedUidNext = (() => {
      if (needsBootstrap) return serverUidNext
      if (processedCount === 0) return previousUidNext
      // Anchor the cursor to the highest UID we ACTUALLY processed — never to
      // the server's UIDNEXT. Providers like Gmail report a UIDNEXT that runs
      // ahead of the highest message currently in the folder (UID gaps from
      // labels/threads, or a message materialising into INBOX at a UID below
      // UIDNEXT). Jumping the cursor to `serverUidNext` then steps over any
      // INBOX message that sits below it: that message lands permanently below
      // the cursor and is never fetched again — the bug that silently dropped
      // inbound replies (UID 61979 skipped while cursor jumped to 61981).
      // `highestProcessedUid + 1` guarantees we never step over an unfetched
      // or budget-deferred message; if the server's UIDNEXT is higher, the
      // next poll just re-scans `highest+1:*` (idempotent — the hub dedups on
      // (channel_id, external_message_id)).
      return highestProcessedUid + 1
    })()
    const nextChannelState: ImapChannelState = {
      uidValidity,
      uidNext: advancedUidNext,
      lastFolder: 'INBOX',
    }

    // The hub's polling worker re-reads cursor through `fetchHistory`. We embed the
    // next-poll state in `nextCursor` (base64-encoded JSON) so workers can persist
    // it onto `CommunicationChannel.channelState` without depending on a hub-specific
    // contract beyond the existing `HistoryPage` shape.
    const nextCursor = encodeCursor(nextChannelState)
    return { messages, nextCursor, hasMore, ...(failedMessages.length > 0 ? { failedMessages } : {}) }
  }

  /**
   * Incremental poll over selected mailboxes. INBOX keeps the top-level
   * `uidValidity` / `uidNext`; other mailboxes live in `folders`. One STATUS
   * round trip finds the mailboxes with new mail; the per-poll cap applies to the
   * whole tick and the starting mailbox rotates between ticks. A mailbox that
   * cannot be read is reported in `sourceIssues` and keeps its cursor.
   */
  private async fetchHistoryFromSources(input: FetchHistoryInput, sources: string[]): Promise<HistoryPage> {
    const credentials = parseCredentialsOrThrow(input.credentials)
    const channelState = imapChannelStateSchema.parse(input.channelState ?? {}) satisfies ImapChannelState
    const imap = getImapClient()
    const connection = credentialsToConnection(credentials)
    const hardCap = clampHardCap(input.limit)
    const previousCursors = readImapFolderCursors(channelState)
    const statuses = await statusOrThrow(imap, connection, sources)
    const statusByPath = new Map(statuses.map((status) => [status.path, status]))
    const rotation = Math.max(0, Math.trunc(toNumberOrUndefined(channelState.folderRotation) ?? 0)) % sources.length
    const order = [...sources.slice(rotation), ...sources.slice(0, rotation)]

    const nextCursors = new Map<string, ImapFolderCursor>()
    const issues: InboundSourceIssue[] = []
    const messages: NormalizedInboundMessage[] = []
    const failedMessages: FailedInboundMessage[] = []
    const seenMessageIds = new Set<string>()
    const parseBudget = createPageParseBudget()
    let totalProcessed = 0
    let remaining = hardCap
    let hasMore = false

    for (const path of order) {
      const previous = previousCursors.get(path)
      const status = statusByPath.get(path)
      if (!status || 'error' in status) {
        issues.push({
          source: path,
          code: status && 'error' in status ? status.error.code : 'unavailable',
          ...(status && 'error' in status ? { message: status.error.message } : {}),
        })
        if (previous) nextCursors.set(path, previous)
        continue
      }
      const serverUidValidity = status.state.uidValidity
      const serverUidNext = status.state.uidNext
      const validityChanged =
        previous?.uidValidity !== undefined && serverUidValidity !== undefined && previous.uidValidity !== serverUidValidity
      if (validityChanged) {
        logger.warn('UIDVALIDITY changed for a selected mailbox, starting it from now', { mailbox: path })
      }
      if (!previous || previous.uidNext === undefined || validityChanged) {
        if (serverUidNext !== undefined) nextCursors.set(path, { uidValidity: serverUidValidity, uidNext: serverUidNext })
        continue
      }
      const uidValidity = serverUidValidity ?? previous.uidValidity
      const fromUid = previous.uidNext
      if (serverUidNext !== undefined && fromUid >= serverUidNext) {
        nextCursors.set(path, { uidValidity, uidNext: fromUid })
        continue
      }
      if (remaining <= 0 || (totalProcessed > 0 && parseBudget.exceeded())) {
        nextCursors.set(path, { uidValidity, uidNext: fromUid })
        hasMore = true
        continue
      }
      let fetched: ImapFetchedMessage[]
      try {
        fetched = await imap.fetchUidRange(connection, `${fromUid}:*`, {
          limit: remaining + 1,
          mailbox: path,
          ...(uidValidity !== undefined ? { expectedUidValidity: uidValidity } : {}),
        })
      } catch (error) {
        logger.warn('could not fetch a selected mailbox; keeping its cursor', { mailbox: path, err: error })
        if (!(error instanceof ImapUidValidityChangedError)) reportMailboxFailure(error, 'channel_imap.mailbox_fetch_failed')
        issues.push({ source: path, code: 'unavailable', message: error instanceof Error ? error.message.slice(0, 200) : undefined })
        nextCursors.set(path, { uidValidity, uidNext: fromUid })
        continue
      }
      const fresh = fetched
        .filter((item) => item.uid >= fromUid)
        .sort((left, right) => left.uid - right.uid)
      const taken = fresh.length > remaining ? fresh.slice(0, remaining) : fresh
      if (fresh.length > remaining) hasMore = true
      let folderProcessed = 0
      let highestFolderUid = 0
      for (const item of taken) {
        if (totalProcessed > 0 && parseBudget.exceeded()) {
          hasMore = true
          break
        }
        try {
          const normalized = await normalizeInboundImapMessage({
            rawMessage: item.rawBody,
            uid: item.uid,
            accountIdentifier: credentials.fromAddress,
            receivedAt: item.internalDate,
            mailbox: path,
            uidValidity,
          })
          if (!seenMessageIds.has(normalized.externalMessageId)) {
            seenMessageIds.add(normalized.externalMessageId)
            messages.push(normalized)
          }
        } catch (error) {
          if (classifyOutboundError(error).transient) throw error
          const telemetry = createSanitizedParseTelemetryError(error)
          logger.warn('permanent IMAP inbound parse failure in selected mailbox; skipping message for dead-letter', {
            uid: item.uid,
            mailbox: path,
            reason: telemetry.reason,
          })
          reportMailboxFailure(telemetry.error, 'channel_imap.inbound_parse_failed', {
            uid: item.uid,
            reason: telemetry.reason,
          })
          failedMessages.push(buildFailedInboundMessage({
            externalMessageId: buildImapFallbackMessageId({
              uid: item.uid,
              mailbox: path,
              uidValidity,
              accountIdentifier: credentials.fromAddress,
            }),
            externalUid: String(item.uid),
            error,
            rawMessage: item.rawBody,
            channelMetadata: { uid: item.uid, mailbox: path },
          }))
        }
        folderProcessed += 1
        totalProcessed += 1
        remaining -= 1
        if (item.uid > highestFolderUid) highestFolderUid = item.uid
      }
      nextCursors.set(path, { uidValidity, uidNext: folderProcessed > 0 ? highestFolderUid + 1 : fromUid })
    }

    const nextChannelState: ImapChannelState = {}
    const inboxCursor = nextCursors.get(IMAP_INBOX)
    if (sources.includes(IMAP_INBOX)) {
      if (inboxCursor?.uidValidity !== undefined) nextChannelState.uidValidity = inboxCursor.uidValidity
      if (inboxCursor?.uidNext !== undefined) nextChannelState.uidNext = inboxCursor.uidNext
      nextChannelState.lastFolder = IMAP_INBOX
    }
    const folderEntries: Array<[string, ImapFolderCursor]> = []
    for (const path of sources) {
      if (path === IMAP_INBOX) continue
      const cursor = nextCursors.get(path)
      if (cursor?.uidNext !== undefined) folderEntries.push([path, cursor])
    }
    if (folderEntries.length > 0) nextChannelState.folders = Object.fromEntries(folderEntries)
    if (sources.length > 1) nextChannelState.folderRotation = (rotation + 1) % sources.length

    return {
      messages,
      nextCursor: encodeCursor(nextChannelState),
      hasMore,
      ...(issues.length > 0 ? { sourceIssues: issues } : {}),
      ...(failedMessages.length > 0 ? { failedMessages } : {}),
    }
  }

  async importHistory(input: ImportHistoryInput): Promise<ImportHistoryPage> {
    const configuredSources = configuredImapSources(input.inboundSources)
    if (configuredSources) return this.importHistoryFromSources(input, configuredSources)
    const credentials = parseCredentialsOrThrow(input.credentials)
    const connection = credentialsToConnection(credentials)
    const imap = getImapClient()

    // Ceiling is provider-specific and lower than the deployment-wide one:
    // this adapter's cursor embeds the full remaining UID list, so it stays
    // capped until it gets a paging cursor of its own. See
    // `import-history-limits.ts` for the shared source of truth.
    const limits = getImportHistoryLimits(this.providerKey)

    const sinceDaysRaw = Number.isFinite(input.sinceDays) ? Math.trunc(input.sinceDays) : limits.defaultSinceDays
    const sinceDays = Math.max(1, Math.min(limits.maxSinceDays, sinceDaysRaw))
    const sinceDate = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000)

    const maxMessagesRaw = Number.isFinite(input.maxMessages)
      ? Math.trunc(input.maxMessages as number)
      : limits.defaultMaxMessages
    const maxMessages = Math.max(1, Math.min(limits.maxMessages, maxMessagesRaw))

    const PAGE_SIZE = clampHardCap(undefined)

    // Resume previous page or perform initial SEARCH on first call. The cursor
    // encodes the full remaining UID list discovered server-side so subsequent
    // pages don't re-issue SEARCH (which on large mailboxes is expensive).
    let allUids: number[]
    let remainingUids: number[]
    let collectedSoFar: number
    let totalCandidates: number | undefined
    const cursor = decodeImportCursor(input.cursor)
    const uidValidity = cursor?.uidValidity ?? (await imap.selectInbox(connection)).uidValidity
    const epoch = uidValidity !== undefined ? { expectedUidValidity: uidValidity } : {}
    if (cursor) {
      remainingUids = cursor.remaining
      collectedSoFar = cursor.collected
      totalCandidates = cursor.total
      allUids = cursor.remaining
    } else {
      // FROM-chunking: SEARCH with very long OR chains can blow imapflow's
      // tag-buffer; chunk to ≤30 senders and union the results. When
      // contactEmails is empty we issue a single SINCE-only search.
      const senders = (input.contactEmails ?? []).filter((s): s is string => typeof s === 'string' && s.includes('@'))
      const uidSet = new Set<number>()
      if (senders.length === 0) {
        const uids = await imap.searchUidsByFromAndSince(connection, { sinceDate, ...epoch })
        for (const uid of uids) uidSet.add(uid)
      } else {
        const CHUNK_SIZE = 30
        for (let i = 0; i < senders.length; i += CHUNK_SIZE) {
          const chunk = senders.slice(i, i + CHUNK_SIZE)
          const uids = await imap.searchUidsByFromAndSince(connection, { fromAddresses: chunk, sinceDate, ...epoch })
          for (const uid of uids) uidSet.add(uid)
        }
      }
      // Process newest first (highest UIDs ~= most recent on standard servers).
      allUids = Array.from(uidSet).sort((a, b) => b - a).slice(0, maxMessages)
      remainingUids = allUids
      collectedSoFar = 0
      totalCandidates = allUids.length
    }

    if (remainingUids.length === 0) {
      return { messages: [], hasMore: false, totalCandidates }
    }

    const batchUids = remainingUids.slice(0, PAGE_SIZE)
    const stillRemaining = remainingUids.slice(PAGE_SIZE)
    const uidSetExpression = batchUids.join(',')
    const fetched = await imap.fetchUidRange(connection, uidSetExpression, { limit: PAGE_SIZE, ...epoch })

    const messages: NormalizedInboundMessage[] = []
    const failedMessages: FailedInboundMessage[] = []
    const parseBudget = createPageParseBudget()
    let processedCount = 0
    let deferredUids: number[] = []
    for (let index = 0; index < fetched.length; index += 1) {
      if (processedCount > 0 && parseBudget.exceeded()) {
        deferredUids = fetched.slice(index).map((entry) => entry.uid)
        break
      }
      const item = fetched[index]
      try {
        const normalized = await normalizeInboundImapMessage({
          rawMessage: item.rawBody,
          uid: item.uid,
          uidValidity,
          accountIdentifier: credentials.fromAddress,
          // INTERNALDATE is when the server received the message; the MIME Date
          // header is the sender's and must not date the platform message (#6095).
          receivedAt: item.internalDate,
        })
        messages.push(normalized)
      } catch (error) {
        if (classifyOutboundError(error).transient) throw error
        const telemetry = createSanitizedParseTelemetryError(error)
        logger.warn('permanent IMAP inbound parse failure during history import; skipping message', {
          uid: item.uid,
          reason: telemetry.reason,
        })
        reportMailboxFailure(telemetry.error, 'channel_imap.inbound_parse_failed', {
          uid: item.uid,
          reason: telemetry.reason,
        })
        failedMessages.push(buildFailedInboundMessage({
          externalMessageId: buildImapFallbackMessageId({
            uid: item.uid,
            uidValidity,
            accountIdentifier: credentials.fromAddress,
          }),
          externalUid: String(item.uid),
          error,
          rawMessage: item.rawBody,
          channelMetadata: { uid: item.uid },
        }))
      }
      processedCount += 1
    }

    const nextRemaining = deferredUids.length > 0 ? [...deferredUids, ...stillRemaining] : stillRemaining
    const newCollected = collectedSoFar + messages.length
    const hasMore = nextRemaining.length > 0 && newCollected < maxMessages
    const nextCursor = hasMore
      ? encodeImportCursor({ remaining: nextRemaining, collected: newCollected, total: totalCandidates, uidValidity })
      : undefined

    return {
      messages,
      nextCursor,
      hasMore,
      totalCandidates,
      ...(failedMessages.length > 0 ? { failedMessages } : {}),
    }
  }

  /**
   * Backlog import over selected mailboxes: SEARCH each mailbox once (newest
   * first within a mailbox, mailboxes in configured order, truncated to
   * `maxMessages`), then fetch pages. The cursor keeps each mailbox's
   * UIDVALIDITY so fallback message ids stay folder-qualified.
   */
  private async importHistoryFromSources(input: ImportHistoryInput, sources: string[]): Promise<ImportHistoryPage> {
    const credentials = parseCredentialsOrThrow(input.credentials)
    const connection = credentialsToConnection(credentials)
    const imap = getImapClient()
    const limits = getImportHistoryLimits(this.providerKey)
    const pageSize = clampHardCap(undefined)

    const issues: InboundSourceIssue[] = []
    let cursor = decodeFolderImportCursor(input.cursor)
    if (!cursor) {
      const sinceDaysRaw = Number.isFinite(input.sinceDays) ? Math.trunc(input.sinceDays) : limits.defaultSinceDays
      const sinceDays = Math.max(1, Math.min(limits.maxSinceDays, sinceDaysRaw))
      const sinceDate = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000)
      const maxMessagesRaw = Number.isFinite(input.maxMessages) ? Math.trunc(input.maxMessages as number) : limits.defaultMaxMessages
      const maxMessages = Math.max(1, Math.min(limits.maxMessages, maxMessagesRaw))
      const senders = (input.contactEmails ?? []).filter((sender): sender is string => typeof sender === 'string' && sender.includes('@'))
      const statuses = await statusOrThrow(imap, connection, sources)
      const folders: FolderImportCursor['folders'] = []
      const remaining: FolderImportCursor['remaining'] = []
      let budget = maxMessages
      for (const status of statuses) {
        if (budget <= 0) break
        if ('error' in status) {
          logger.warn('skipping an unreadable mailbox during history import', { mailbox: status.path, code: status.error.code })
          issues.push({ source: status.path, code: status.error.code })
          continue
        }
        const uidSet = new Set<number>()
        try {
          const epoch = status.state.uidValidity !== undefined ? { expectedUidValidity: status.state.uidValidity } : {}
          if (senders.length === 0) {
            for (const uid of await imap.searchUidsByFromAndSince(connection, { sinceDate, mailbox: status.path, ...epoch })) uidSet.add(uid)
          } else {
            for (let index = 0; index < senders.length; index += IMPORT_SENDER_CHUNK_SIZE) {
              const chunk = senders.slice(index, index + IMPORT_SENDER_CHUNK_SIZE)
              for (const uid of await imap.searchUidsByFromAndSince(connection, { fromAddresses: chunk, sinceDate, mailbox: status.path, ...epoch })) {
                uidSet.add(uid)
              }
            }
          }
        } catch (error) {
          if (error instanceof ImapUidValidityChangedError) {
            logger.warn('skipping a mailbox whose UIDVALIDITY changed while it was searched during history import', { mailbox: status.path })
          } else {
            logger.warn('skipping a mailbox whose search failed during history import', { mailbox: status.path, err: error })
            reportMailboxFailure(error, 'channel_imap.mailbox_search_failed')
            issues.push({ source: status.path, code: 'unavailable' })
          }
          continue
        }
        const uids = Array.from(uidSet).sort((left, right) => right - left).slice(0, budget)
        if (uids.length === 0) continue
        budget -= uids.length
        folders.push({ path: status.path, uidValidity: status.state.uidValidity })
        remaining.push({ folder: folders.length - 1, uids })
      }
      const total = remaining.reduce((sum, group) => sum + group.uids.length, 0)
      cursor = { v: FOLDER_IMPORT_CURSOR_VERSION, folders, remaining, collected: 0, total, maxMessages }
    }

    const totalCandidates = cursor.total
    if (cursor.remaining.length === 0) {
      return { messages: [], hasMore: false, totalCandidates, ...(issues.length > 0 ? { sourceIssues: issues } : {}) }
    }

    const batches: Array<{ folder: number; uids: number[] }> = []
    const rest: FolderImportCursor['remaining'] = []
    let room = pageSize
    for (const group of cursor.remaining) {
      if (room <= 0) {
        rest.push(group)
        continue
      }
      const take = group.uids.slice(0, room)
      const leftover = group.uids.slice(room)
      batches.push({ folder: group.folder, uids: take })
      room -= take.length
      if (leftover.length > 0) rest.push({ folder: group.folder, uids: leftover })
    }

    const batchPaths = Array.from(new Set(batches.map((batch) => cursor.folders[batch.folder]?.path).filter((path): path is string => Boolean(path))))
    const currentValidity = new Map<string, number | undefined>()
    for (const status of await statusOrThrow(imap, connection, batchPaths)) {
      if (!('error' in status)) currentValidity.set(status.path, status.state.uidValidity)
    }
    const messages: NormalizedInboundMessage[] = []
    const failedMessages: FailedInboundMessage[] = []
    const droppedFolders = new Set<number>()
    const parseBudget = createPageParseBudget()
    const deferredGroups: FolderImportCursor['remaining'] = []
    let totalProcessed = 0
    let budgetExceeded = false
    for (const batch of batches) {
      if (budgetExceeded || (totalProcessed > 0 && parseBudget.exceeded())) {
        budgetExceeded = true
        deferredGroups.push({ folder: batch.folder, uids: batch.uids })
        continue
      }
      const folder = cursor.folders[batch.folder]
      if (!folder) continue
      // The UIDs were found under this UIDVALIDITY; a mailbox rebuilt (or
      // removed) since then would map them to different messages, so skip it.
      // The fetch re-checks the epoch on the mailbox it selects, which closes
      // the window between this STATUS and the fetch.
      if (!currentValidity.has(folder.path)) {
        logger.warn('skipping an unreadable mailbox during history import', { mailbox: folder.path })
        droppedFolders.add(batch.folder)
        issues.push({ source: folder.path, code: 'unavailable' })
        continue
      }
      const current = currentValidity.get(folder.path)
      if (current !== undefined && folder.uidValidity !== undefined && current !== folder.uidValidity) {
        logger.warn('skipping a mailbox whose UIDVALIDITY changed during history import', { mailbox: folder.path })
        droppedFolders.add(batch.folder)
        continue
      }
      let fetched: ImapFetchedMessage[]
      try {
        fetched = await imap.fetchUidRange(connection, batch.uids.join(','), {
          limit: batch.uids.length,
          mailbox: folder.path,
          ...(folder.uidValidity !== undefined ? { expectedUidValidity: folder.uidValidity } : {}),
        })
      } catch (error) {
        if (!(error instanceof ImapUidValidityChangedError)) throw error
        logger.warn('skipping a mailbox whose UIDVALIDITY changed during history import', { mailbox: folder.path })
        droppedFolders.add(batch.folder)
        continue
      }
      for (let itemIndex = 0; itemIndex < fetched.length; itemIndex += 1) {
        if (totalProcessed > 0 && parseBudget.exceeded()) {
          const remainingUidsInBatch = fetched.slice(itemIndex).map((entry) => entry.uid)
          if (remainingUidsInBatch.length > 0) {
            deferredGroups.push({ folder: batch.folder, uids: remainingUidsInBatch })
          }
          budgetExceeded = true
          break
        }
        const item = fetched[itemIndex]
        try {
          messages.push(
            await normalizeInboundImapMessage({
              rawMessage: item.rawBody,
              uid: item.uid,
              accountIdentifier: credentials.fromAddress,
              receivedAt: item.internalDate,
              mailbox: folder.path,
              uidValidity: folder.uidValidity,
            }),
          )
        } catch (error) {
          if (classifyOutboundError(error).transient) throw error
          const telemetry = createSanitizedParseTelemetryError(error)
          logger.warn('permanent IMAP inbound parse failure during selected-mailbox history import; skipping message', {
            uid: item.uid,
            mailbox: folder.path,
            reason: telemetry.reason,
          })
          reportMailboxFailure(telemetry.error, 'channel_imap.inbound_parse_failed', {
            uid: item.uid,
            reason: telemetry.reason,
          })
          failedMessages.push(buildFailedInboundMessage({
            externalMessageId: buildImapFallbackMessageId({
              uid: item.uid,
              mailbox: folder.path,
              uidValidity: folder.uidValidity,
              accountIdentifier: credentials.fromAddress,
            }),
            externalUid: String(item.uid),
            error,
            rawMessage: item.rawBody,
            channelMetadata: { uid: item.uid, mailbox: folder.path },
          }))
        }
        totalProcessed += 1
      }
    }

    const collected = cursor.collected + messages.length
    const allRemaining = deferredGroups.length > 0 ? [...deferredGroups, ...rest] : rest
    const remainingGroups = droppedFolders.size > 0 ? allRemaining.filter((group) => !droppedFolders.has(group.folder)) : allRemaining
    const hasMore = remainingGroups.length > 0 && collected < cursor.maxMessages
    const nextCursor = hasMore ? encodeCursor({ ...cursor, remaining: remainingGroups, collected } satisfies FolderImportCursor) : undefined
    return {
      messages,
      nextCursor,
      hasMore,
      totalCandidates,
      ...(issues.length > 0 ? { sourceIssues: issues } : {}),
      ...(failedMessages.length > 0 ? { failedMessages } : {}),
    }
  }

  async resolveContact(input: ResolveContactInput): Promise<ContactHint | null> {
    return emailResolveContact(input)
  }
}

const IMPORT_SENDER_CHUNK_SIZE = 30
const FOLDER_IMPORT_CURSOR_VERSION = 2

interface FolderImportCursor {
  v: number
  folders: Array<{ path: string; uidValidity?: number }>
  remaining: Array<{ folder: number; uids: number[] }>
  collected: number
  total: number
  maxMessages: number
}

function decodeFolderImportCursor(value: string | undefined): FolderImportCursor | null {
  const parsed = decodeCursor(value)
  if (!parsed || typeof parsed !== 'object') return null
  const candidate = parsed as Partial<Record<keyof FolderImportCursor, unknown>>
  if (candidate.v !== FOLDER_IMPORT_CURSOR_VERSION || !Array.isArray(candidate.folders) || !Array.isArray(candidate.remaining)) return null
  const folders = candidate.folders
    .filter((folder): folder is { path: string; uidValidity?: unknown } => typeof (folder as { path?: unknown })?.path === 'string')
    .map((folder) => ({ path: folder.path, uidValidity: toNumberOrUndefined(folder.uidValidity) }))
  const remaining = candidate.remaining
    .map((group) => group as { folder?: unknown; uids?: unknown })
    .filter((group) => typeof group.folder === 'number' && Array.isArray(group.uids))
    .map((group) => ({
      folder: group.folder as number,
      uids: (group.uids as unknown[]).filter((uid): uid is number => typeof uid === 'number' && Number.isFinite(uid)),
    }))
  return {
    v: FOLDER_IMPORT_CURSOR_VERSION,
    folders,
    remaining,
    collected: typeof candidate.collected === 'number' ? candidate.collected : 0,
    total: typeof candidate.total === 'number' ? candidate.total : 0,
    maxMessages: typeof candidate.maxMessages === 'number' ? candidate.maxMessages : getImportHistoryLimits('imap').defaultMaxMessages,
  }
}

async function statusOrThrow(imap: ImapClient, connection: ImapConnectionOptions, paths: string[]): Promise<ImapMailboxStatus[]> {
  if (typeof imap.statusMailboxes !== 'function') {
    throw new Error('[internal] IMAP client cannot read mailbox STATUS')
  }
  return imap.statusMailboxes(connection, paths)
}

function parseCredentialsOrThrow(value: unknown): ImapCredentials {
  const parsed = imapCredentialsSchema.safeParse(value)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    throw new Error(`Invalid IMAP credentials: ${first?.message ?? 'unknown validation error'}`)
  }
  return parsed.data
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function pickRawMimeBuffer(raw: InboundMessage): Buffer {
  const candidate = raw.raw as { rawBody?: unknown; mime?: unknown }
  const value = candidate?.rawBody ?? candidate?.mime ?? raw.raw
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'utf-8')
  throw new Error('[internal] IMAP normalizeInbound requires `raw.rawBody` to be a Buffer or string MIME payload')
}

function pickAccountIdentifier(raw: InboundMessage): string {
  const candidate = raw.raw as { accountIdentifier?: unknown }
  const id = typeof candidate?.accountIdentifier === 'string' ? candidate.accountIdentifier : undefined
  return id ?? 'unknown@imap'
}

function pickUid(raw: InboundMessage): number | undefined {
  const candidate = raw.raw as { uid?: unknown }
  return typeof candidate?.uid === 'number' ? candidate.uid : undefined
}

/**
 * Spec B § HARD_CAP. Bound each poll's wall-clock + DB transaction size.
 * Honor the caller's `limit` hint but never exceed `HARD_CAP_MAX`. A
 * single poll will fetch at most this many UIDs; if more remain we set
 * `hasMore: true` and the hub re-enqueues immediately.
 *
 * Configurable via `OM_CHANNEL_IMAP_HARD_CAP_PER_POLL` (default 200).
 */
function clampHardCap(callerLimit: number | undefined): number {
  const envOverride = Number.parseInt(process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL ?? '', 10)
  const HARD_CAP_MAX = Number.isFinite(envOverride) && envOverride > 0 ? envOverride : 200
  if (typeof callerLimit === 'number' && callerLimit > 0) {
    return Math.min(callerLimit, HARD_CAP_MAX)
  }
  return HARD_CAP_MAX
}

interface ImportCursor {
  uidValidity?: number
  remaining: number[]
  collected: number
  total?: number
}

function encodeImportCursor(cursor: ImportCursor): string {
  return encodeCursor(cursor)
}

function decodeImportCursor(value: string | undefined): ImportCursor | null {
  const parsed = decodeCursor(value)
  if (!parsed || typeof parsed !== 'object') return null
  const obj = parsed as Partial<Record<keyof ImportCursor, unknown>>
  const remaining = Array.isArray(obj.remaining)
    ? obj.remaining.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
    : []
  const collected = typeof obj.collected === 'number' ? obj.collected : 0
  const total = typeof obj.total === 'number' ? obj.total : undefined
  return { remaining, collected, total, uidValidity: toNumberOrUndefined(obj.uidValidity) }
}

function toNumberOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.length > 0) {
    const n = Number(value)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

let cachedAdapter: ImapChannelAdapter | null = null

export function getImapChannelAdapter(): ImapChannelAdapter {
  if (!cachedAdapter) cachedAdapter = new ImapChannelAdapter()
  return cachedAdapter
}

export { ImapChannelAdapter }
