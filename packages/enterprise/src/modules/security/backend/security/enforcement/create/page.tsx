'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation.js'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import EnforcementPolicyForm from '../../../../components/EnforcementPolicyForm'
import type { EnforcementAudience, EnforcementPolicyFormValue } from '../../../../components/EnforcementPolicyForm'
import { toPayload } from '../_shared'

export default function SecurityEnforcementCreatePage() {
  const t = useT()
  const router = useRouter()
  const [saving, setSaving] = React.useState(false)
  const [allowedAudiences, setAllowedAudiences] = React.useState<EnforcementAudience[] | null>(null)
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'security-enforcement-create',
  })

  React.useEffect(() => {
    let cancelled = false
    apiCall<{ granted?: string[] }>('/api/auth/feature-check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ features: ['security.admin.manage', 'security.portal_mfa.manage'] }),
    })
      .then((res) => {
        if (cancelled) return
        const granted = Array.isArray(res.result?.granted) ? res.result.granted : []
        const canBackoffice = granted.includes('security.admin.manage')
        const canPortal = canBackoffice || granted.includes('security.portal_mfa.manage')
        if (canBackoffice) {
          setAllowedAudiences(['backoffice', 'portal'])
        } else if (canPortal) {
          setAllowedAudiences(['portal'])
        } else {
          setAllowedAudiences(['backoffice', 'portal'])
        }
      })
      .catch(() => {
        if (!cancelled) setAllowedAudiences(['backoffice', 'portal'])
      })
    return () => {
      cancelled = true
    }
  }, [])

  const runMutationWithContext = React.useCallback(
    async <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>): Promise<T> => {
      return runMutation({
        operation,
        mutationPayload,
        context: { retryLastMutation },
      })
    },
    [retryLastMutation, runMutation],
  )

  const handleCreate = React.useCallback(async (values: EnforcementPolicyFormValue) => {
    setSaving(true)
    try {
      const payload = toPayload(values)
      await runMutationWithContext(
        () =>
          apiCallOrThrow('/api/security/enforcement', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
        payload,
      )
      flash(t('security.admin.enforcement.flash.created', 'Enforcement policy created.'), 'success')
      router.push('/backend/security/enforcement')
    } catch {
      flash(t('security.admin.enforcement.flash.createError', 'Failed to create enforcement policy.'), 'error')
    } finally {
      setSaving(false)
    }
  }, [router, runMutationWithContext, t])

  return (
    <Page>
      <PageBody className="space-y-6">
        {allowedAudiences === null ? (
          <LoadingMessage label={t('security.admin.enforcement.loading', 'Loading enforcement policies...')} />
        ) : (
          <EnforcementPolicyForm
            backHref="/backend/security/enforcement"
            allowedAudiences={allowedAudiences}
            submitting={saving}
            onSubmit={handleCreate}
            onCancel={() => router.push('/backend/security/enforcement')}
          />
        )}
      </PageBody>
    </Page>
  )
}
