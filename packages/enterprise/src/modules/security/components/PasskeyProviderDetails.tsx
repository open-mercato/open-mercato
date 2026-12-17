'use client'

import * as React from 'react'
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser'
import { Loader2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useDateFnsLocale } from '@open-mercato/ui/primitives/date-locale'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { RecordList } from '@open-mercato/ui/blocks/record-list'
import { Section } from '@open-mercato/ui/blocks/section'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import type { MfaMethod } from '../types'
import { formatMfaLastUsed, formatMfaRelativeTime } from './MfaEnabledMethodSection'
import { useMfaMutation } from './hooks/useMfaMutation'
import { buildMfaApiPath, useMfaApiBase } from './mfa-api-context'

const removeActionKey = 'remove'

type RegisterOptionsResponse = {
  setupId: string
  clientData?: Record<string, unknown>
}

type RegisterResponse = {
  ok?: boolean
  recoveryCodes?: string[]
}

function readErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message
  }
  return 'Passkey registration failed.'
}

function isAbortError(error: unknown): boolean {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
  if (name === 'AbortError' || name === 'NotAllowedError') {
    return true
  }

  const message = readErrorMessage(error).toLowerCase()
  return message.includes('cancel') || message.includes('aborted') || message.includes('not allowed')
}

type PasskeyProviderDetailsProps = {
  methods?: MfaMethod[]
  saving?: boolean
  onRemoveMethod?: (method: MfaMethod) => Promise<void> | void
  onMethodAdded?: () => Promise<void> | void
}

export default function PasskeyProviderDetails({
  methods = [],
  saving = false,
  onRemoveMethod,
  onMethodAdded,
}: PasskeyProviderDetailsProps) {
  const t = useT()
  const apiBase = useMfaApiBase()
  const mutateMfa = useMfaMutation()
  const dateLocale = useDateFnsLocale()
  const [label, setLabel] = React.useState('')
  const [loading, setLoading] = React.useState(false)
  const [adding, setAdding] = React.useState(false)

  const handleAddPasskey = React.useCallback(async () => {
    if (!browserSupportsWebAuthn()) {
      flash(
        t('security.profile.mfa.passkey.unsupported', 'Passkeys are not supported by this browser.'),
        'error',
      )
      return
    }

    setLoading(true)
    try {
      const optionsResult = await mutateMfa<RegisterOptionsResponse>(
        buildMfaApiPath(apiBase, 'provider', 'passkey'),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            label: label.trim() || undefined,
          }),
        },
      )

      const registrationResponse = await startRegistration({
        optionsJSON: (optionsResult.clientData ?? {}) as never,
      })

      await mutateMfa<RegisterResponse>(
        buildMfaApiPath(apiBase, 'provider', 'passkey'),
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            setupId: optionsResult.setupId,
            payload: {
              response: registrationResponse,
              label: label.trim() || undefined,
            },
          }),
        },
      )

      setLabel('')
      setAdding(false)
      await onMethodAdded?.()
      flash(t('security.profile.mfa.passkey.success', 'Passkey enabled.'), 'success')
    } catch (error) {
      if (!isAbortError(error)) {
        flash(readErrorMessage(error), 'error')
      }
    } finally {
      setLoading(false)
    }
  }, [apiBase, label, mutateMfa, onMethodAdded, t])

  const configuredCount = methods.length
  const keysLabel = configuredCount === 1
    ? t('security.profile.mfa.providers.passkey.keySingle', '1 key')
    : t('security.profile.mfa.providers.passkey.keyMany', '{count} keys', { count: String(configuredCount) })

  const hasKeys = configuredCount > 0
  const showForm = adding || !hasKeys
  const addLabel = t('security.profile.mfa.passkey.add', 'Add key')
  const nameLabel = t('security.profile.mfa.passkey.nicknamePlaceholder', 'Key name')
  const unknownTime = t('security.profile.mfa.method.unknownTime', 'Unknown')

  return (
    <Section
      title={hasKeys ? keysLabel : t('security.profile.mfa.status.notSetUp', 'Not set up')}
      icon="key-round"
      headerTrailing={hasKeys && !adding ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="font-normal"
          disabled={loading || saving}
          onClick={() => setAdding(true)}
        >
          {addLabel}
        </Button>
      ) : undefined}
    >
      <div className="flex flex-col gap-4 pl-6">
        {hasKeys ? (
          <RecordList
            ariaLabel={t('security.profile.mfa.providers.passkey.title', 'Security keys')}
            variant="plain"
            items={methods.map((method) => ({
              id: method.id,
              title: method.label ?? t('security.profile.mfa.providers.passkey.title', 'Security key'),
              subtitle: `${t('ui.table.registeredAt', 'Registered')}: ${formatMfaRelativeTime(method.createdAt, unknownTime, dateLocale)}`,
              description: formatMfaLastUsed(method.lastUsedAt, t, dateLocale),
              actions: onRemoveMethod
                ? [{
                  key: removeActionKey,
                  label: t('security.profile.mfa.method.remove', 'Remove'),
                  icon: 'trash-2',
                  tone: 'destructive' as const,
                  disabled: saving || loading,
                }]
                : undefined,
            }))}
            onItemAction={(itemId, actionKey) => {
              if (actionKey !== removeActionKey) return
              const method = methods.find((entry) => entry.id === itemId)
              if (method) return Promise.resolve(onRemoveMethod?.(method))
            }}
          />
        ) : null}
        {showForm ? (
          <form
            className="flex flex-col gap-2 sm:flex-row sm:items-center"
            onSubmit={(event) => {
              event.preventDefault()
              if (loading || saving) return
              void handleAddPasskey()
            }}
          >
            <Input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={nameLabel}
              aria-label={nameLabel}
              autoFocus={adding}
              className="sm:flex-1"
            />
            <div className="flex shrink-0 justify-end gap-2">
              {hasKeys ? (
                <Button
                  type="button"
                  variant="outline"
                  className="font-normal"
                  disabled={loading}
                  onClick={() => {
                    setAdding(false)
                    setLabel('')
                  }}
                >
                  {t('ui.actions.cancel', 'Cancel')}
                </Button>
              ) : null}
              <Button type="submit" className="font-normal" disabled={loading || saving}>
                {loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                {addLabel}
              </Button>
            </div>
          </form>
        ) : null}
      </div>
    </Section>
  )
}
