'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link.js'
import type { InjectionWidgetComponentProps, InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Section } from '@open-mercato/ui/blocks/section'
import { Timeline } from '@open-mercato/ui/blocks/timeline'
import { ActivityFeedStatusChip } from '@open-mercato/ui/primitives/activity-feed'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'
import { Info } from 'lucide-react'
import {
  SignInReason,
  resolveSignInDeviceIconName,
  resolveSignInDeviceLabel,
  type ProfileSignIn,
} from '../../../components/SignInDisplay'

type RecentSignInsState = { items: ProfileSignIn[] } | 'hidden' | 'error' | null

function resolveOpenPasswordChange(context: unknown): (() => void) | null {
  if (typeof context !== 'object' || context === null) return null
  const candidate = (context as { openPasswordChange?: unknown }).openPasswordChange
  return typeof candidate === 'function' ? (candidate as () => void) : null
}

const statusChipClass = 'font-normal shadow-none'

function SignInDetails({ item }: { item: ProfileSignIn }) {
  const t = useT()
  const failed = item.result === 'failure'
  const hasFacts = Boolean(item.ipAddress) || (failed && Boolean(item.reason))
  const hasStatus = failed || item.isNewDevice
  return (
    <div className="flex flex-col gap-2">
      {failed ? null : <span className="sr-only">{t('security.signIns.result.success')}</span>}
      {hasFacts ? (
        <p className="flex flex-wrap gap-x-3 leading-5 text-muted-foreground">
          {item.ipAddress ? <span>{item.ipAddress}</span> : null}
          {failed && item.reason ? <span><SignInReason reason={item.reason} /></span> : null}
        </p>
      ) : null}
      {hasStatus ? (
        <div className="flex flex-wrap gap-2">
          {failed ? (
            <ActivityFeedStatusChip status="error" className={statusChipClass}>
              {t('security.signIns.result.failure')}
            </ActivityFeedStatusChip>
          ) : null}
          {item.isNewDevice ? (
            <ActivityFeedStatusChip status="info" icon={<Info aria-hidden="true" className="size-4" />} className={statusChipClass}>
              {t('security.signIns.newDevice')}
            </ActivityFeedStatusChip>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function ProfileRecentSignIns({ context }: Partial<InjectionWidgetComponentProps>) {
  const t = useT()
  const [state, setState] = useState<RecentSignInsState>(null)

  useEffect(() => {
    const controller = new AbortController()
    void apiCall<{ items: ProfileSignIn[] }>('/api/security/profile/sign-ins', { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return
        if (response.status === 404 || response.status === 403) setState('hidden')
        else if (response.ok && response.result) setState(response.result)
        else setState('error')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return
        reportTelemetryError(new Error('[internal] Sign-in profile request failed'), {
          module: 'security',
          code: 'security.sign_in_profile_load_failed',
        })
        setState('error')
      })
    return () => controller.abort()
  }, [])

  if (!state || state === 'hidden') return null
  const items = state === 'error' ? [] : state.items
  const openPasswordChange = resolveOpenPasswordChange(context)
  const itemsById = new Map(items.map((item) => [item.id, item]))
  const hasItems = items.length > 0
  return (
    <Section
      title={t('security.signIns.profile.title')}
      icon="clock"
      status={state === 'error' ? 'error' : 'ready'}
      errorMessage={t('security.signIns.errors.profile')}
      footerNote={hasItems ? t('security.signIns.profile.unrecognised') : undefined}
      footer={hasItems ? (
        <>
          {openPasswordChange ? (
            <LinkButton variant="black" underline="always" className="font-normal" onClick={openPasswordChange}>
              {t('security.signIns.profile.changePassword')}
            </LinkButton>
          ) : null}
          <LinkButton asChild variant="black" underline="always" className="font-normal">
            <Link href="/backend/profile/security/mfa">{t('security.signIns.profile.reviewMfa')}</Link>
          </LinkButton>
        </>
      ) : undefined}
    >
      {hasItems ? (
        <Timeline
          order="desc"
          groupBy="none"
          items={items.map((item) => ({
            id: item.id,
            occurredAt: item.occurredAt,
            kind: 'sign-in',
            icon: resolveSignInDeviceIconName(item.deviceType),
            title: resolveSignInDeviceLabel(item, t),
          }))}
          renderItemBody={(entry) => {
            const item = itemsById.get(entry.id)
            return item ? <SignInDetails item={item} /> : null
          }}
        />
      ) : (
        <p className="pl-6 text-sm leading-5 text-muted-foreground">{t('security.signIns.profile.empty')}</p>
      )}
    </Section>
  )
}

const widgetModule: InjectionWidgetModule = {
  metadata: {
    id: 'security.injection.profile-recent-sign-ins',
    title: 'Recent sign-ins',
    features: ['security.profile.view'],
    priority: 500,
    enabled: true,
  },
  Widget: ProfileRecentSignIns,
}

export default widgetModule
