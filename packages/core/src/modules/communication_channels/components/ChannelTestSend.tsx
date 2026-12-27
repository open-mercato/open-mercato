'use client'

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT } from '@open-mercato/shared/lib/i18n/context'

const TEST_SEND_MUTATION_CONTEXT_ID = 'communication-channels-test-send'

type TestSendMutationContext = {
  formId: string
  resourceKind: string
  resourceId: string
  retryLastMutation: () => Promise<boolean>
}

type TestSendResponse = {
  status?: string
  externalMessageId?: string | null
  providerError?: string | null
  error?: string
}

type TestSendOutcome =
  | { kind: 'sent'; externalMessageId: string | null }
  | { kind: 'failed'; message: string }

export type ChannelTestSendProps = {
  channelId: string
  recipientFormat: 'email' | 'provider-native'
}

export function ChannelTestSend({ channelId, recipientFormat }: ChannelTestSendProps) {
  const t = useT()
  const recipientRequired = recipientFormat !== 'provider-native'
  const [recipient, setRecipient] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [recipientError, setRecipientError] = React.useState<string | null>(null)
  const [outcome, setOutcome] = React.useState<TestSendOutcome | null>(null)
  const { runMutation, retryLastMutation } = useGuardedMutation<TestSendMutationContext>({
    contextId: TEST_SEND_MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const handleSend = React.useCallback(async () => {
    if (submitting) return
    const trimmed = recipient.trim()
    if (recipientRequired && !trimmed) {
      setRecipientError(t('communication_channels.detail.testSend.recipientRequired', 'Enter a recipient for the test message.'))
      return
    }
    setRecipientError(null)
    setOutcome(null)
    setSubmitting(true)
    const mutationPayload = trimmed ? { to: trimmed } : {}
    try {
      const response = await runMutation({
        operation: () => apiCall<TestSendResponse>(
          `/api/communication_channels/channels/${encodeURIComponent(channelId)}/test-send`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(mutationPayload),
          },
        ),
        context: {
          formId: TEST_SEND_MUTATION_CONTEXT_ID,
          resourceKind: 'communication_channels.channel',
          resourceId: channelId,
          retryLastMutation,
        },
        mutationPayload,
      })
      const body = response.result ?? undefined
      if (!response.ok) {
        setOutcome({
          kind: 'failed',
          message: body?.error ?? t('communication_channels.detail.testSend.requestFailed', 'The test message could not be sent.'),
        })
        return
      }
      if (body?.status === 'failed') {
        setOutcome({
          kind: 'failed',
          message: body.providerError ?? t('communication_channels.detail.testSend.providerRefused', 'The provider refused the test message.'),
        })
        return
      }
      setOutcome({ kind: 'sent', externalMessageId: body?.externalMessageId ?? null })
    } catch (err) {
      setOutcome({
        kind: 'failed',
        message: err instanceof Error
          ? err.message
          : t('communication_channels.detail.testSend.requestFailed', 'The test message could not be sent.'),
      })
    } finally {
      setSubmitting(false)
    }
  }, [channelId, recipient, recipientRequired, retryLastMutation, runMutation, submitting, t])

  const recipientLabel = t('communication_channels.detail.testSend.recipientLabel', 'Recipient')
  const hintId = `test-send-hint-${channelId}`

  return (
    <section
      className="mb-4 rounded-md border bg-card p-4"
      aria-label={t('communication_channels.detail.testSend.title', 'Test send')}
      data-testid="channel-test-send"
    >
      <header className="mb-2 text-overline text-muted-foreground">
        {t('communication_channels.detail.testSend.title', 'Test send')}
      </header>
      <p className="mb-3 text-sm text-muted-foreground">
        {t(
          'communication_channels.detail.testSend.description',
          'Send a one-off test message through this channel to verify credentials and outbound delivery. Nothing is stored.',
        )}
      </p>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-64 flex-1">
          <label className="mb-1 block text-sm font-medium" htmlFor={`test-send-recipient-${channelId}`}>
            {recipientLabel}
          </label>
          <Input
            id={`test-send-recipient-${channelId}`}
            value={recipient}
            onChange={(event) => {
              setRecipient(event.target.value)
              setRecipientError(null)
            }}
            disabled={submitting}
            aria-invalid={recipientError ? true : undefined}
            aria-describedby={hintId}
            placeholder={
              recipientRequired
                ? t('communication_channels.detail.testSend.recipientPlaceholderEmail', 'name@example.com')
                : t('communication_channels.detail.testSend.recipientPlaceholderNative', 'Optional')
            }
          />
          <p id={hintId} className="mt-1 text-xs text-muted-foreground">
            {recipientRequired
              ? t('communication_channels.detail.testSend.recipientHintEmail', 'The address that receives the test message.')
              : t(
                  'communication_channels.detail.testSend.recipientHintNative',
                  "Leave empty to post to the channel's configured default target.",
                )}
          </p>
          {recipientError ? (
            <p role="alert" className="mt-1 text-xs text-status-error-text">
              {recipientError}
            </p>
          ) : null}
        </div>
        <Button type="button" className="mt-6" onClick={() => void handleSend()} disabled={submitting}>
          {submitting
            ? t('communication_channels.detail.testSend.sending', 'Sending...')
            : t('communication_channels.detail.testSend.send', 'Send test message')}
        </Button>
      </div>
      {outcome ? (
        outcome.kind === 'sent' ? (
          <p role="status" className="mt-3 text-sm text-status-success-text wrap-anywhere">
            {t('communication_channels.detail.testSend.sent', 'Test message sent.')}
            {outcome.externalMessageId ? ` (${outcome.externalMessageId})` : ''}
          </p>
        ) : (
          <p role="alert" className="mt-3 text-sm text-status-error-text wrap-anywhere">
            {t('communication_channels.detail.testSend.failed', 'Test message failed:')} {outcome.message}
          </p>
        )
      ) : null}
    </section>
  )
}

export default ChannelTestSend
