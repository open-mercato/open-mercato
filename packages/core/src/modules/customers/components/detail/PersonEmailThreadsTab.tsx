'use client'

import * as React from 'react'
import Link from 'next/link'
import { Mail } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  EmailThreadsPanel,
  mergeOptimisticEmailThreads,
  type EmailThread,
  type EmailThreadMessage,
  type EmailThreadMessageStatus,
} from '@open-mercato/ui/backend/messages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  ComposeEmailDialog,
  type ComposeEmailChannel,
  type ComposeEmailValues,
} from './ComposeEmailDialog'
import type { PersonEmailMessage } from '../../lib/personEmailThreads'
import { PersonEmailShareControl } from './PersonEmailShareControl'

type PersonEmailThreadsTabProps = {
  personId: string
  defaultRecipient?: string | null
  canCompose?: boolean
  canConnectMailbox?: boolean
}

const CONTEXT_ID = 'customers-person-email-threads'
const MAX_REFERENCES = 40
// Background heartbeat so inbound replies (fetched by the IMAP/push poll and
// linked asynchronously) surface without a manual page reload.
const BACKGROUND_POLL_MS = 20000
// After a send or a manual refresh, outbound delivery + CRM linking happen on a
// queue worker — poll more aggressively for a short window to catch the new
// message as soon as it lands, then fall back to the background heartbeat.
const BURST_INTERVAL_MS = 3000
const BURST_DURATION_MS = 36000

type ReplyState = {
  inReplyTo?: string
  references?: string[]
  to: string[]
  cc?: string[]
  subject: string
  parentMessageId?: string
} | null

type DeliveryMessage = EmailThreadMessage & Pick<PersonEmailMessage, 'delivery'>
type RetryRequest = { userChannelId: string; retryMessageId: string; deliveryFailureId: string }

/** A client-side outbound message shown immediately, before the worker confirms delivery. */
type OptimisticSend = {
  clientId: string
  threadKey: string
  message: DeliveryMessage
}

/** Picks the external address to reply to: latest inbound sender, else a known participant. */
function resolveReplyRecipient(thread: EmailThread, fallback: string | null): string | null {
  for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
    const message = thread.messages[i]
    if (message.direction === 'inbound' && message.fromEmail) return message.fromEmail
  }
  return thread.participants[0] ?? fallback
}

function buildReplyState(thread: EmailThread, fallbackRecipient: string | null): ReplyState {
  const last = thread.messages[thread.messages.length - 1]
  if (!last) return null
  const recipient = resolveReplyRecipient(thread, fallbackRecipient)
  const references = Array.from(
    new Set([...(last.references ?? []), ...(last.rfcMessageId ? [last.rfcMessageId] : [])]),
  ).slice(-MAX_REFERENCES)
  const baseSubject = thread.subject ?? ''
  const subject = /^re:/i.test(baseSubject) ? baseSubject : `Re: ${baseSubject}`.trim()
  return {
    inReplyTo: last.rfcMessageId ?? undefined,
    references: references.length > 0 ? references : undefined,
    to: recipient ? [recipient] : [],
    subject,
    parentMessageId: last.messageId ?? undefined,
  }
}

<<<<<<< HEAD
/** Read the Open Mercato `messageId` off a delivery event payload, if present. */
function readEventMessageId(event: unknown): string | null {
  const payload = (event as { payload?: unknown } | undefined)?.payload
  const messageId = (payload as { messageId?: unknown } | undefined)?.messageId
  return typeof messageId === 'string' ? messageId : null
}

export function PersonEmailThreadsTab({
=======
export function PersonEmailThreadsTab(props: PersonEmailThreadsTabProps) {
  const scopeVersion = useOrganizationScopeVersion()
  // Keep the composer, optimistic messages and polling lifetime within one record.
  return <PersonEmailThreads key={`${scopeVersion}:${props.personId}`} {...props} scopeVersion={scopeVersion} />
}

function PersonEmailThreads({
  scopeVersion,
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
  personId,
  defaultRecipient,
  canCompose = true,
  canConnectMailbox = true,
}: PersonEmailThreadsTabProps) {
  const t = useT()
  const channelsEnabled = useModuleEnabled('communication_channels')
  const [threads, setThreads] = React.useState<EmailThread[]>([])
  // Incremented after every thread fetch. The share control's visibility depends
  // on server state that lands asynchronously (the outbound email becomes a
  // CustomerInteraction on a queue worker), so it re-reads on this signal rather
  // than only on mount — see #6455.
  const [threadsRevision, setThreadsRevision] = React.useState(0)
  const [optimistic, setOptimistic] = React.useState<OptimisticSend[]>([])
  const [channels, setChannels] = React.useState<ComposeEmailChannel[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [replyTo, setReplyTo] = React.useState<ReplyState>(null)
  const burstTimer = React.useRef<ReturnType<typeof setInterval> | null>(null)
  const channelsRef = React.useRef<ComposeEmailChannel[]>([])
  channelsRef.current = channels
  const [submittedRetries, setSubmittedRetries] = React.useState<ReadonlySet<string>>(new Set())

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  // `showLoading` drives the panel spinner; background/burst polls run silently
  // so they never flicker the already-rendered thread list.
  const loadThreads = React.useCallback(
    async (opts?: { showLoading?: boolean }) => {
      if (opts?.showLoading) setLoading(true)
      try {
        const response = await apiCall<{ threads?: EmailThread[] }>(
          `/api/customers/people/${encodeURIComponent(personId)}/email-threads`,
          // Background poll: degrade silently on an expired session instead of
          // hijacking the whole page with a login redirect.
          { method: 'GET', headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' } },
        )
        if (!response.ok) {
          const err = response.result as { error?: string } | null
          throw new Error(err?.error ?? t('customers.email.threads.loadFailed', 'Failed to load emails'))
        }
        setThreads(Array.isArray(response.result?.threads) ? response.result!.threads! : [])
        setError(null)
      } catch (err) {
        setError(err instanceof Error ? err.message : t('customers.email.threads.loadFailed', 'Failed to load emails'))
      } finally {
        if (opts?.showLoading) setLoading(false)
        // Whether the fetch succeeded or not, this is a point at which the
        // server state may have moved on — the share control mirrors the same
        // data (#6455) and rides this cadence instead of polling on its own.
        setThreadsRevision((value) => value + 1)
      }
    },
    [personId, t],
  )

  const loadChannels = React.useCallback(async () => {
    if (channelsEnabled === false) {
      setChannels([])
      return
    }
    try {
      const response = await apiCall<{ items?: unknown[] }>(
        '/api/communication_channels/me/channels',
        { method: 'GET', headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' } },
      )
      const items: unknown[] = Array.isArray(response.result?.items) ? response.result!.items! : []
      const connected = items.filter(
        (item) =>
          item !== null &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).status === 'connected',
      ) as ComposeEmailChannel[]
      setChannels(connected)
    } catch {
      setChannels([])
    }
  }, [channelsEnabled])

  // Poll every connected mailbox now (fetches new mail server-side). Inbound
  // ingest + CRM linking happen on workers, so callers should burst-poll after.
  const triggerSync = React.useCallback(async () => {
    if (!canConnectMailbox || channelsEnabled === false) return
    await Promise.allSettled(
      channelsRef.current.map((channel) => {
        const channelId = (channel as { id?: string }).id
        if (!channelId) return Promise.resolve()
        return apiCall(
          `/api/communication_channels/channels/${encodeURIComponent(channelId)}/poll-now`,
          { method: 'POST', headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' } },
        )
      }),
    )
  }, [canConnectMailbox, channelsEnabled])

  const startBurst = React.useCallback(() => {
    if (burstTimer.current) clearInterval(burstTimer.current)
    const startedAt = Date.now()
    burstTimer.current = setInterval(() => {
      if (Date.now() - startedAt > BURST_DURATION_MS) {
        if (burstTimer.current) {
          clearInterval(burstTimer.current)
          burstTimer.current = null
        }
        return
      }
      void loadThreads()
    }, BURST_INTERVAL_MS)
  }, [loadThreads])

  // Build the optimistic message rendered immediately after a send, deriving the
  // sender address/provider from the channel the user composed from.
  const buildOptimisticMessage = React.useCallback(
    (
      clientId: string,
      messageId: string | null,
      values: ComposeEmailValues,
      status: EmailThreadMessageStatus,
    ): DeliveryMessage => {
      const channel = channelsRef.current.find(
        (c) => (c as { id?: string }).id === values.userChannelId,
      ) as { externalIdentifier?: string | null; providerKey?: string | null } | undefined
      return {
        id: `optimistic:${clientId}`,
        messageId,
        rfcMessageId: null,
        references: values.references ?? [],
        direction: 'outbound',
        fromName: null,
        fromEmail: channel?.externalIdentifier ?? null,
        // The viewer just composed this one, so it renders as "You" before the
        // server round-trip replaces it with the persisted message.
        authoredByViewer: true,
        delivery: { userChannelId: values.userChannelId, retryScheduled: false, deliveryFailureId: null },
        authorName: null,
        to: values.to,
        cc: values.cc ?? [],
        subject: values.subject,
        bodyText: values.body,
        sentAt: new Date().toISOString(),
        providerKey: channel?.providerKey ?? null,
        status,
      }
    },
    [],
  )

  // Wrap the send through the mutation guard so record-lock/conflict handling and
  // retry flows run; shared by the initial send and the failure-retry path.
  const sendEmail = React.useCallback(
<<<<<<< HEAD
    async (values: ComposeEmailValues): Promise<{ messageId: string | null; threadId: string | null }> => {
=======
    async (values: ComposeEmailValues | RetryRequest): Promise<{ messageId: string | null; threadId: string | null; scheduledAt: string | null }> => {
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
      const operation = async () => {
        const response = await apiCall<{ messageId?: string; threadId?: string }>(
          `/api/customers/people/${encodeURIComponent(personId)}/emails`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(values),
          },
        )
        if (!response.ok) {
          const err = response.result as { error?: string } | null
          throw new Error(err?.error ?? t('customers.email.errors.sendFailed', 'Send failed'))
        }
        return {
          messageId: response.result?.messageId ?? null,
          threadId: response.result?.threadId ?? null,
        }
      }
      const result = await runMutation({
        operation,
        context: {
          formId: CONTEXT_ID,
          resourceKind: 'customers.person',
          resourceId: personId,
          retryLastMutation,
        },
        mutationPayload: values as unknown as Record<string, unknown>,
      })
      return result ?? { messageId: null, threadId: null }
    },
    [personId, runMutation, retryLastMutation, t],
  )

<<<<<<< HEAD
  const setMessageStatus = React.useCallback(
    (matcher: (entry: OptimisticSend) => boolean, patch: Partial<EmailThreadMessage>) => {
      setOptimistic((prev) =>
        prev.map((entry) =>
          matcher(entry) ? { ...entry, message: { ...entry.message, ...patch } } : entry,
        ),
      )
    },
    [],
  )

  // Initial load.
  React.useEffect(() => {
    void loadThreads({ showLoading: true })
  }, [loadThreads])

=======
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
  React.useEffect(() => {
    if (canConnectMailbox) void loadChannels()
  }, [canConnectMailbox, loadChannels])

  // Background heartbeat — surfaces inbound replies without a page reload.
  React.useEffect(() => {
    const id = setInterval(() => { void loadThreads() }, BACKGROUND_POLL_MS)
    return () => clearInterval(id)
  }, [loadThreads])

  // Clean up the burst timer on unmount.
  React.useEffect(() => () => {
    if (burstTimer.current) clearInterval(burstTimer.current)
  }, [])

  // Drop optimistic placeholders once the server thread set includes the real,
  // linked message (deduped by messageId) so we never show it twice.
  React.useEffect(() => {
    setOptimistic((prev) => {
      if (prev.length === 0) return prev
      const serverIds = new Set<string>()
      for (const thread of threads) {
        for (const message of thread.messages) {
          if (message.messageId) serverIds.add(message.messageId)
        }
      }
      const next = prev.filter((entry) => !(entry.message.messageId && serverIds.has(entry.message.messageId)))
      return next.length === prev.length ? prev : next
    })
  }, [threads])

  // Live reconciliation via the DOM event bridge; polling above is the fallback.
  useAppEvent('customers.email.linked', () => { void loadThreads() }, [loadThreads])
  useAppEvent('messages.message.sent', () => { void loadThreads() }, [loadThreads])
  useAppEvent('communication_channels.message.received', () => { void loadThreads() }, [loadThreads])
  const reconcileDelivery = React.useCallback((payload: Record<string, unknown>, failed: boolean) => {
    const { messageId, transient, retryScheduled, deliveryFailureId } = payload
    if (typeof messageId !== 'string') return
    const pending = retryScheduled === true || (retryScheduled === undefined && transient === true)
    const failureId = typeof deliveryFailureId === 'string' ? deliveryFailureId : null
    setOptimistic((previous) => previous.map((entry) => {
      const { message } = entry
      if (message.messageId !== messageId || !message.delivery) return entry
      return {
        ...entry,
        message: {
          ...message,
          status: pending ? 'sending' : failed || failureId ? 'failed' : 'sent',
          delivery: { ...message.delivery, retryScheduled: pending, deliveryFailureId: failureId },
          statusError: failed && !payload.partial ? t('customers.email.errors.deliveryFailed', 'Delivery failed — not sent') : null,
        },
      }
    }))
    void loadThreads()
  }, [loadThreads, t])

  useAppEvent('communication_channels.message.sent', ({ payload }) => reconcileDelivery(payload, false), [reconcileDelivery])
  useAppEvent('communication_channels.message.delivery_failed', ({ payload }) => reconcileDelivery(payload, true), [reconcileDelivery])

  const onComposeNew = React.useCallback(() => {
    setReplyTo(null)
    setDialogOpen(true)
  }, [])

  const onReply = React.useCallback(
    (thread: EmailThread) => {
      setReplyTo(buildReplyState(thread, defaultRecipient ?? null))
      setDialogOpen(true)
    },
    [defaultRecipient],
  )

  const onSend = React.useCallback(
    async (values: ComposeEmailValues) => {
      const { messageId, threadId } = await sendEmail(values)
      flash(t('customers.email.compose.sent', 'Email sent'), 'success')
      // Show the message immediately in a "sending" state. It reconciles to
      // "sent" (or "failed" + Retry) via the delivery events above, and is
      // replaced by the server record once the worker links it. Requires a
      // messageId so reconciliation can dedupe; otherwise fall back to polling.
      if (messageId) {
        const clientId = crypto.randomUUID()
        const message = buildOptimisticMessage(clientId, messageId, values, 'sending')
        setOptimistic((prev) => [
          ...prev,
          { clientId, threadKey: threadId ?? `optimistic:${clientId}`, message },
        ])
      }
      startBurst()
      return { messageId }
    },
    [sendEmail, t, buildOptimisticMessage, startBurst],
  )

  const onRetry = React.useCallback(
    async ({ messageId, delivery, status }: DeliveryMessage) => {
      const failureId = delivery?.deliveryFailureId
      if (!messageId || status !== 'failed' || !delivery || delivery.retryScheduled || !failureId || submittedRetries.has(failureId)) return
      setSubmittedRetries((current) => new Set(current).add(failureId))
      try {
        const result = await sendEmail({
          userChannelId: delivery.userChannelId,
          retryMessageId: messageId,
          deliveryFailureId: failureId,
        })
        if (!result.messageId) throw new Error(t('customers.email.errors.sendFailed', 'Send failed'))
        startBurst()
      } catch (error) {
        setSubmittedRetries((current) => {
          const next = new Set(current)
          next.delete(failureId)
          return next
        })
        flash(error instanceof Error ? error.message : t('customers.email.errors.sendFailed', 'Send failed'), 'error')
      }
      void loadThreads()
    },
    [loadThreads, sendEmail, startBurst, submittedRetries, t],
  )

  const onRefresh = React.useCallback(async () => {
    setLoading(true)
    try {
      await triggerSync()
      await loadThreads()
    } finally {
      setLoading(false)
    }
    startBurst()
  }, [triggerSync, loadThreads, startBurst])

  const mergedThreads = React.useMemo(() => {
    const merged = mergeOptimisticEmailThreads(
      threads,
      optimistic.map((entry) => ({ ...entry.message, threadKey: entry.threadKey })),
    )
    return merged.map((thread) => ({
      ...thread,
      messages: thread.messages.map((message: DeliveryMessage): DeliveryMessage => {
        const { delivery } = message
        if (!delivery) return message
        if (delivery.retryScheduled) {
          return { ...message, status: 'sending', sendingLabel: t('customers.email.deliveryRetryPending', 'Delivery will retry automatically') }
        }
        if (delivery.deliveryFailureId && submittedRetries.has(delivery.deliveryFailureId)) return { ...message, status: 'sending' }
        if (!delivery.deliveryFailureId && message.status !== 'failed') return message
        return {
          ...message,
          status: 'failed',
          retryable: Boolean(delivery.deliveryFailureId),
          statusError: message.statusError ?? t('customers.email.errors.partialDeliveryFailed', 'Some recipients did not receive this email'),
        }
      }),
    }))
  }, [threads, optimistic, submittedRetries, t])

  const canUseComposer = canCompose && canConnectMailbox && channelsEnabled !== false
  const composeDisabledHint = canUseComposer ? (
    <Button asChild variant="outline" size="sm" className="gap-2">
      <Link href="/backend/profile/communication-channels">
        <Mail className="h-4 w-4" />
        {t('customers.email.compose.noChannel.cta', 'Connect your mailbox')}
      </Link>
    </Button>
  ) : undefined

  return (
    <>
      <PersonEmailShareControl
        personId={personId}
        // Re-read whenever the thread list does. The control appears only once
        // the caller owns a private email with this Person, and that row is
        // written by a queue worker after the send — so on a first send the
        // mount-time read is always too early (#6455). The tab's burst poll
        // already covers exactly that window.
        reloadToken={threadsRevision}
        // Flipping the share changes which messages the read filter admits, so
        // refetch rather than waiting for the background heartbeat.
        onChanged={() => { void loadThreads() }}
      />
      <EmailThreadsPanel
        threads={mergedThreads}
        loading={loading}
        error={error}
        canCompose={canUseComposer && channels.length > 0}
        composeDisabledHint={composeDisabledHint}
        onComposeNew={onComposeNew}
        onReply={onReply}
        onRefresh={() => { void onRefresh() }}
        onRetry={canUseComposer ? (message) => { void onRetry(message) } : undefined}
      />
      {canUseComposer ? (
        <ComposeEmailDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          defaultRecipient={defaultRecipient}
          channels={channels}
          replyTo={replyTo}
          onSend={onSend}
        />
      ) : null}
    </>
  )
}

export default PersonEmailThreadsTab
