'use client'

import { SudoProvider } from '../../../../../components/SudoProvider'
import * as React from 'react'
import { useRouter } from 'next/navigation.js'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Button } from '@open-mercato/ui/primitives/button'
import { useMfaStatus } from '../../../../../components/hooks/useMfaStatus'
import type { MfaMethod } from '../../../../../types'
import { FormHeader } from '@open-mercato/ui/backend/forms/FormHeader.tsx'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { useProviderDetailsComponent } from '../../../../../components/mfa-ui-registry'

type MfaProviderMethodsPageProps = {
  params?: {
    providername?: string
  }
}

function MfaProviderMethodsPageContent({ params }: MfaProviderMethodsPageProps) {
  const t = useT()
  const router = useRouter()
  const providerType = (params?.providername ?? '').trim()
  const { loading, loadError, saving, providers, methods, removeMethod, reload } = useMfaStatus(providerType)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const provider = React.useMemo(() => {
    if (!providerType) return null
    return providers.find((entry) => entry.type === providerType) ?? null
  }, [providerType, providers])
  const ProviderDetailsComponent = useProviderDetailsComponent(provider ?? {
    type: providerType || 'unknown',
    label: providerType || 'unknown',
    icon: 'Shield',
    allowMultiple: true,
  })

  const providerMethods = React.useMemo(() => {
    return methods.filter((method) => method.type === providerType)
  }, [methods, providerType])

  const handleDelete = React.useCallback(async (method: MfaMethod) => {
    const accepted = await confirm({
      title: t('security.profile.mfa.remove.title', 'Remove MFA method?'),
      text: t(
        'security.profile.mfa.remove.text',
        'This removes the selected MFA method. Continue?',
      ),
      variant: 'destructive',
      confirmText: t('security.profile.mfa.method.remove', 'Remove'),
      cancelText: t('ui.actions.cancel', 'Cancel'),
    })
    if (!accepted) return

    try {
      await removeMethod(method.id)
      flash(t('security.profile.mfa.remove.success', 'MFA method removed.'), 'success')
    } catch (error) {
      flash(error instanceof Error ? error.message : t('security.api.errors.mfaRequestFailed'), 'error')
    }
  }, [confirm, removeMethod, t])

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

  if (!providerType) {
    return (
      <section className="space-y-4">
        <ErrorMessage label={t('security.profile.mfa.setupMfa.missingProvider', 'Missing MFA provider type.')} />
        <Button type="button" variant="outline" onClick={() => router.push('/backend/profile/security/mfa')}>
          {t('ui.actions.back', 'Back')}
        </Button>
      </section>
    )
  }

  if (!provider) {
    return (
      <section className="space-y-4">
        <ErrorMessage
          label={t(
            'security.profile.mfa.setupMfa.providerUnavailable',
            'The selected MFA provider is not available.',
          )}
        />
        <Button type="button" variant="outline" onClick={() => router.push('/backend/profile/security/mfa')}>
          {t('ui.actions.back', 'Back')}
        </Button>
      </section>
    )
  }

  return (
    <Page>
      <FormHeader
        mode="detail"
        backHref="/backend/profile/security/mfa"
        backLabel={t('security.profile.mfa.backToList', 'Back to MFA settings')}
        title={providerType === 'totp' ? t('security.profile.mfa.providers.totp.title', provider.label) : provider.label}
        subtitle={t('security.profile.mfa.methods.description', 'Manage your MFA methods for this provider.')}
      />
      <PageBody>
        <ProviderDetailsComponent
          provider={provider}
          methods={providerMethods}
          saving={saving}
          onRemoveMethod={handleDelete}
          onMethodsChanged={reload}
        />
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}

export default function MfaProviderMethodsPage({ params }: MfaProviderMethodsPageProps) {
  return (
    <SudoProvider>
      <MfaProviderMethodsPageContent params={params} />
    </SudoProvider>
  )
}
