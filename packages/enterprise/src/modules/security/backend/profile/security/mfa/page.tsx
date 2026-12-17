'use client'

import { SudoProvider } from '../../../../components/SudoProvider'
import * as React from 'react'
import { useRouter, useSearchParams } from 'next/navigation.js'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Section } from '@open-mercato/ui/blocks/section'
import { Button } from '@open-mercato/ui/primitives/button'

import MfaEnrollmentNotice from '../../../../components/MfaEnrollmentNotice'
import { useMfaStatus } from '../../../../components/hooks/useMfaStatus'
import { FormHeader } from '@open-mercato/ui/backend/forms/FormHeader'
import {
  removeMfaEnrollmentNoticeQueryFromHref,
  resolveMfaEnrollmentNotice,
} from '../../../../lib/mfa-enrollment-notice'
import type { MfaProvider } from '../../../../types'
import { useProviderListComponent } from '../../../../components/mfa-ui-registry'
import RecoveryCodesListItem from '../../../../components/mfa-provider-list-items/RecoveryCodesListItem'

type MfaProviderRow = {
  kind: 'provider' | 'recovery_codes'
  provider?: MfaProvider
  configuredCount?: number
}

type ProviderListCellProps = {
  row: MfaProviderRow
  onOpenProvider: (providerType: string) => void
}

type ProviderRowItemProps = {
  provider: MfaProvider
  configuredCount: number
  onOpenProvider: (providerType: string) => void
}

// Always receives a provider so useProviderListComponent runs unconditionally,
// keeping the hook count stable. The recovery_codes / missing-provider branches
// live in the parent (ProviderListCell), which now calls no hooks at all.
export function ProviderRowItem({ provider, configuredCount, onOpenProvider }: ProviderRowItemProps) {
  const ListComponent = useProviderListComponent(provider)

  return (
    <ListComponent
      provider={provider}
      configuredCount={configuredCount}
      onClick={() => onOpenProvider(provider.type)}
    />
  )
}

export function ProviderListCell({ row, onOpenProvider }: ProviderListCellProps) {
  if (row.kind === 'recovery_codes') {
    return <RecoveryCodesListItem onClick={() => onOpenProvider('recovery_codes')} />
  }

  const provider = row.provider
  if (!provider) return null

  return (
    <ProviderRowItem
      provider={provider}
      configuredCount={row.configuredCount ?? 0}
      onOpenProvider={onOpenProvider}
    />
  )
}

function SecurityMfaPageContent() {
  const t = useT()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { loading, loadError, methods, providers, reload } = useMfaStatus()
  const [showEnrollmentNotice, setShowEnrollmentNotice] = React.useState(false)
  const [showOverdueEnrollmentNotice, setShowOverdueEnrollmentNotice] = React.useState(false)

  React.useEffect(() => {
    const noticeState = resolveMfaEnrollmentNotice(searchParams)
    if (!noticeState.visible) return

    setShowEnrollmentNotice(true)
    setShowOverdueEnrollmentNotice(noticeState.overdue)

    if (typeof window === 'undefined') return
    const nextUrl = removeMfaEnrollmentNoticeQueryFromHref(window.location.href)
    if (!nextUrl) return
    window.history.replaceState(window.history.state, '', nextUrl)
  }, [searchParams])

  const configuredCountByType = React.useMemo(() => {
    const counts = new Map<string, number>()
    for (const method of methods) {
      counts.set(method.type, (counts.get(method.type) ?? 0) + 1)
    }
    return counts
  }, [methods])

  const handleOpenProvider = React.useCallback((providerType: string) => {
    if (providerType === 'recovery_codes') {
      router.push('/backend/profile/security/mfa/recovery-codes')
      return
    }
    router.push(`/backend/profile/security/mfa/${encodeURIComponent(providerType)}`)
  }, [router])

  if (loading) {
    return <LoadingMessage label={t('security.profile.mfa.loading', 'Loading MFA settings...')} />
  }

  if (loadError) {
    return (
      <ErrorMessage
        label={t('security.profile.mfa.loadError')}
        action={(
          <Button type="button" variant="outline" onClick={() => void reload()}>
            {t('ui.actions.retry', 'Retry')}
          </Button>
        )}
      />
    )
  }

  return (
    <Page>
      <MfaEnrollmentNotice
        visible={showEnrollmentNotice}
        overdue={showOverdueEnrollmentNotice}
        onDismiss={() => setShowEnrollmentNotice(false)}
      />
      <FormHeader
        mode="detail"
        backHref="/backend/profile/security"
        backLabel={t('security.profile.backToList', 'Back to security settings')}
        title={t('security.profile.mfa.title', 'Multi-factor authentication')}
      />
      <PageBody>
        <div className="flex max-w-2xl flex-col gap-4">
          <Section
            title={t('security.profile.mfa.providers.tableColumn', 'Methods')}
            icon="shield-check"
          >
            <ul className="-mx-2 -mb-2 flex flex-col">
              {providers.map((provider) => (
                <li key={provider.type}>
                  <ProviderListCell
                    row={{ kind: 'provider', provider, configuredCount: configuredCountByType.get(provider.type) ?? 0 }}
                    onOpenProvider={handleOpenProvider}
                  />
                </li>
              ))}
              <li>
                <ProviderListCell row={{ kind: 'recovery_codes' }} onOpenProvider={handleOpenProvider} />
              </li>
            </ul>
          </Section>
        </div>
      </PageBody>
    </Page>
  )
}

export default function SecurityMfaPage() {
  return (
    <SudoProvider>
      <SecurityMfaPageContent />
    </SudoProvider>
  )
}
