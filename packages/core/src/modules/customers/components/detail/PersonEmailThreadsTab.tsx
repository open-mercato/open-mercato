'use client'

import * as React from 'react'
import Link from 'next/link'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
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
  scheduledEmailFlashMessage,
  type ComposeEmailChannel,
  type ComposeEmailValues,
} from './ComposeEmailDialog'
import type { PersonEmailMessage } from '../../lib/personEmailThreads'
import { PersonEmailShareControl } from './PersonEmailShareControl'

type PersonEmailThreadsTabProps = {
  personId: string
  defaultRecipient?: string | null
  canViewThreads?: boolean
  canCompose?: boolean
  canConnectMailbox?: boolean
  canShareConversation?: boolean
}

const EMPTY_THREADS: EmailThread[] = []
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

export function PersonEmailThreadsTab(props: PersonEmailThreadsTabProps) {
  const scopeVersion = useOrganizationScopeVersion()
  // Keep the composer, optimistic messages and polling lifetime within one record.
  return <PersonEmailThreads key={`${scopeVersion}:${props.personId}`} {...props} scopeVersion={scopeVersion} />
}

function PersonEmailThreads({
  scopeVersion,
  personId,
  defaultRecipient,
  canViewThreads = true,
  canCompose = true,
  canConnectMailbox = true,
  canShareConversation,
}: PersonEmailThreadsTabProps & { scopeVersion: number }) {
  const t = useT()
  const channelsEnabled = useModuleEnabled('communication_channels')
  const [burstUntil, setBurstUntil] = React.useState(0)
  const queryClient = useQueryClient()
  const queryKey = React.useMemo(() => ['customers', 'email-threads', scopeVersion, personId] as const, [scopeVersion, personId])
  const { data: threads = EMPTY_THREADS, error, isPending, refetch } = useQuery({
    queryKey,
    enabled: canViewThreads,
    queryFn: async ({ signal }) => {
      const response = await apiCall<{ threads?: EmailThread[] }>(
        `/api/customers/people/${encodeURIComponent(personId)}/email-threads`,
        // A background poll must not redirect the page on an expired session.
        { method: 'GET', signal, headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' } },
      )
      if (!response.ok) {
        const err = response.result as { error?: string } | null
        throw new Error(err?.error ?? t('customers.email.threads.loadFailed', 'Failed to load emails'))
      }
      return Array.isArray(response.result?.threads) ? response.result.threads : EMPTY_THREADS
    },
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: () => Date.now() < burstUntil ? BURST_INTERVAL_MS : BACKGROUND_POLL_MS,
  })
  // Linking the first queued send makes sharing available (#6455). Unchanged
  // polls and failed reads retain the same message IDs, so skip the share GET.
  const threadsRevision = React.useMemo(
    () => JSON.stringify(threads.map((thread) => thread.messages.map((message) => message.id))),
    [threads],
  )
  const [optimistic, setOptimistic] = React.useState<OptimisticSend[]>([])
  const [channels, setChannels] = React.useState<ComposeEmailChannel[]>([])
  const [refreshing, setRefreshing] = React.useState(false)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [replyTo, setReplyTo] = React.useState<ReplyState>(null)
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

  const mounted = React.useRef(true)
  React.useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // Timer reads are deduplicated by the query. A live event arriving during
  // a read may describe a later commit, so queue exactly one trailing read.
  const trailing = React.useRef<Promise<void> | null>(null)
  const loadThreads = React.useCallback(async () => {
    if (!mounted.current || !canViewThreads) return
    if (trailing.current) return trailing.current
    const pending = queryClient.isFetching({ queryKey, exact: true })
    const read = refetch({ cancelRefetch: false })
    if (!pending) {
      await read
      return
    }
    trailing.current = read.then(async () => {
      trailing.current = null
      if (mounted.current && canViewThreads) await refetch({ cancelRefetch: false })
    })
    return trailing.current
  }, [canViewThreads, queryClient, queryKey, refetch])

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
          (item as Record<string, unknown>).status === 'connected' &&
          (item as Record<string, unknown>).channelType === 'email',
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
    setBurstUntil(Date.now() + BURST_DURATION_MS)
  }, [])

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
    async (values: ComposeEmailValues | RetryRequest): Promise<{ messageId: string | null; threadId: string | null; scheduledAt: string | null }> => {
      const operation = async () => {
        const response = await apiCall<{ messageId?: string; threadId?: string; scheduledAt?: string }>(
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
          scheduledAt: response.result?.scheduledAt ?? null,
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
      return result ?? { messageId: null, threadId: null, scheduledAt: null }
    },
    [personId, runMutation, retryLastMutation, t],
  )

  React.useEffect(() => {
    if (canConnectMailbox) void loadChannels()
  }, [canConnectMailbox, loadChannels])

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
      const { messageId, threadId, scheduledAt } = await sendEmail(values)
      if (scheduledAt) {
        flash(scheduledEmailFlashMessage(t, scheduledAt), 'success')
        return { messageId }
      }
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
      if (canViewThreads) startBurst()
      return { messageId }
    },
    [canViewThreads, sendEmail, t, buildOptimisticMessage, startBurst],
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
    setRefreshing(true)
    try {
      await triggerSync()
      await loadThreads()
    } finally {
      setRefreshing(false)
    }
    if (canViewThreads) startBurst()
  }, [canViewThreads, triggerSync, loadThreads, startBurst])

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
      {canViewThreads && !isPending ? (
        <PersonEmailShareControl
          personId={personId}
          reloadToken={threadsRevision}
          canShareConversation={canShareConversation}
          onChanged={() => { void loadThreads() }}
        />
      ) : null}
      <EmailThreadsPanel
        threads={mergedThreads}
        loading={(canViewThreads && isPending) || refreshing}
        error={canViewThreads ? (error?.message ?? null) : null}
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
