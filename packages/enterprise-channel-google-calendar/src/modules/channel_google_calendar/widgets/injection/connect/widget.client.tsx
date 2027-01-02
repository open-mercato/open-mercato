'use client'

import * as React from 'react'
import Link from 'next/link'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { SocialButton } from '@open-mercato/ui/primitives/social-button'
import { useConnectChannel } from '@open-mercato/core/modules/communication_channels/lib/use-connect-channel'
import {
  CALENDAR_HUB_RETURN_URL,
  type CalendarProviderConnectContext,
} from '@open-mercato/calendar-sync/modules/calendar_sync/lib/provider/connect-widget'

const PROVIDER_KEY = 'google_calendar'

export default function ConnectGoogleCalendarWidget(
  props: InjectionWidgetComponentProps<CalendarProviderConnectContext | Record<string, unknown>, Record<string, unknown>>,
) {
  const ctx = (props.context ?? {}) as Partial<CalendarProviderConnectContext>
  const t = useT()
  const integrationSetupHref =
    ctx.canOpenIntegrationSetup && typeof ctx.integrationSetupHref === 'string' && ctx.integrationSetupHref.trim().length > 0
      ? ctx.integrationSetupHref
      : null

  const [notConfiguredOverride, setNotConfiguredOverride] = React.useState(false)
  const mode = ctx.mode === 'reconnect' ? 'reconnect' : 'connect'
  const availability = notConfiguredOverride
    ? 'setup_required'
    : (ctx.availability ?? 'ready')

  const { connect, pending } = useConnectChannel({
    providerKey: PROVIDER_KEY,
    returnUrl: ctx.returnUrl || CALENDAR_HUB_RETURN_URL,
    reconnectChannelId: mode === 'reconnect' ? (ctx.reconnectChannelId ?? undefined) : undefined,
    loginHint: ctx.accountIdentifier ?? undefined,
    onNotConfigured: () => {
      setNotConfiguredOverride(true)
      ctx.onNotConfigured?.()
    },
  })

  const canContinue = availability === 'ready' && !pending

  React.useEffect(() => {
    if (ctx.providerKey && ctx.providerKey !== PROVIDER_KEY) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canContinue) {
        event.preventDefault()
        void connect()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [canContinue, connect, ctx.providerKey])

  if (ctx.providerKey && ctx.providerKey !== PROVIDER_KEY) {
    return null
  }

  return (
    <div className="space-y-4" data-testid="google-calendar-consent-widget">
      <div className="space-y-2 text-sm text-muted-foreground">
        <p className="font-medium text-foreground">
          {t('channel_google_calendar.consent.subtitle', 'Google Calendar · Primary calendar')}
        </p>
        {mode === 'reconnect' && ctx.accountIdentifier ? (
          <p className="text-foreground">
            {t('channel_google_calendar.consent.reconnectAccount', 'Reconnecting account: {account}', {
              account: ctx.accountIdentifier,
            })}
          </p>
        ) : null}
        <p>
          {t(
            'channel_google_calendar.consent.effects',
            'Open Mercato can read events from your primary calendar and write meetings you choose to sync. Teammates see Busy for external calendar events by default until you enable "Share event details" in settings.',
          )}
        </p>
        <p>
          {t(
            'channel_google_calendar.consent.separateEmail',
            'Gmail access is separate and is not requested or changed by connecting Google Calendar.',
          )}
        </p>
      </div>

      {availability === 'setup_required' ? (
        <Alert status="warning">
          <AlertDescription className="space-y-1">
            <span>
              {t(
                'channel_google_calendar.consent.setupRequired',
                'Google Calendar OAuth is not configured for this workspace yet. Contact your administrator to complete setup.',
              )}
            </span>
            {integrationSetupHref ? (
              <span className="block">
                <Link
                  href={integrationSetupHref}
                  className="font-medium underline underline-offset-4"
                >
                  {t('channel_google_calendar.consent.openIntegrationSetup', 'Open Google Calendar integration setup')}
                </Link>
              </span>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {availability === 'forbidden' ? (
        <Alert status="warning">
          <AlertDescription>
            {t(
              'channel_google_calendar.consent.forbidden',
              'You do not have permission to connect personal accounts. Contact your administrator to request the channel connection permission.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center sm:justify-end">
        {canContinue ? (
          <span className="hidden text-xs text-muted-foreground sm:mr-auto sm:inline-flex">
            <KbdShortcut keys={['⌘', 'Enter']} />
          </span>
        ) : null}
        {ctx.onCancel ? (
          <Button type="button" variant="outline" onClick={ctx.onCancel} disabled={pending}>
            {t('channel_google_calendar.consent.cancel', 'Cancel')}
          </Button>
        ) : null}
        <SocialButton
          type="button"
          brand="google"
          appearance="stroke"
          onClick={() => void connect()}
          disabled={!canContinue}
        >
          {pending
            ? t('channel_google_calendar.connect.connecting', 'Connecting…')
            : mode === 'reconnect'
              ? t('channel_google_calendar.consent.continueReconnect', 'Continue with Google')
              : t('channel_google_calendar.consent.continue', 'Continue with Google')}
        </SocialButton>
      </div>
    </div>
  )
}
