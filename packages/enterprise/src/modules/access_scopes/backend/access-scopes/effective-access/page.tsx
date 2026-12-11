"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { LookupSinglePicker } from '@open-mercato/ui/backend/inputs/LookupPickers'
import { createIdsLookupSource, pickLookupString } from '@open-mercato/ui/backend/inputs/lookupSources'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { OrganizationSelect } from '@open-mercato/core/modules/directory/components/OrganizationSelect'
import type { AccessScopeEffectiveAccessResponse } from '../../../data/validators'
import { EffectiveAccessReportView } from '../../../components/EffectiveAccessReportView'

const userLookupSource = createIdsLookupSource('access_scopes.effective-access.users', '/api/auth/users', (item) => {
  const id = pickLookupString(item, 'id')
  if (!id) return null
  const email = pickLookupString(item, 'email')
  const name = pickLookupString(item, 'name')
  return { value: id, label: name || email || id, description: name && email ? email : null }
})

type CheckState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; report: AccessScopeEffectiveAccessResponse }

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

export default function EffectiveAccessPage() {
  const t = useT()
  const [userId, setUserId] = React.useState('')
  const [feature, setFeature] = React.useState('')
  const [organizationId, setOrganizationId] = React.useState<string | null>(null)
  const [state, setState] = React.useState<CheckState>({ status: 'idle' })
  const requestRef = React.useRef(0)

  const canCheck = userId.trim().length > 0 && feature.trim().length > 0 && state.status !== 'loading'

  const runCheck = React.useCallback(async () => {
    if (!userId.trim() || !feature.trim()) return
    const requestId = requestRef.current + 1
    requestRef.current = requestId
    setState({ status: 'loading' })
    const params = new URLSearchParams({ userId: userId.trim(), feature: feature.trim() })
    if (organizationId) params.set('organizationId', organizationId)
    const fallbackMessage = t('access_scopes.effectiveAccess.errors.load', 'Could not check the effective access.')
    try {
      const report = await readApiResultOrThrow<AccessScopeEffectiveAccessResponse>(
        `/api/access_scopes/effective-access?${params.toString()}`,
        undefined,
        { errorMessage: fallbackMessage },
      )
      if (requestRef.current === requestId) setState({ status: 'ready', report })
    } catch (error) {
      if (requestRef.current === requestId) setState({ status: 'error', message: readErrorMessage(error) ?? fallbackMessage })
    }
  }, [feature, organizationId, t, userId])

  const handleSubmit = React.useCallback((event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void runCheck()
  }, [runCheck])

  return (
    <Page>
      <PageHeader
        title={t('access_scopes.effectiveAccess.title', 'Effective access')}
        description={t('access_scopes.effectiveAccess.description', 'Check whether a user can use a feature in a company, and which grant decides it.')}
      />
      <PageBody>
        <form className="grid gap-4 rounded-lg border border-border p-4 md:grid-cols-3" onSubmit={handleSubmit} data-testid="effective-access-form">
          <div className="space-y-2">
            <Label>{t('access_scopes.effectiveAccess.user', 'User')}</Label>
            <LookupSinglePicker
              source={userLookupSource}
              value={userId}
              onChange={setUserId}
              placeholder={t('access_scopes.effectiveAccess.userPlaceholder', 'Search users')}
              clearable
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="effective-access-feature">{t('access_scopes.effectiveAccess.feature', 'Feature')}</Label>
            <Input
              id="effective-access-feature"
              value={feature}
              onChange={(event) => setFeature(event.target.value)}
              placeholder={t('access_scopes.effectiveAccess.featurePlaceholder', 'For example sales.orders.view')}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="effective-access-organization">{t('access_scopes.effectiveAccess.organization', 'Company')}</Label>
            <OrganizationSelect
              id="effective-access-organization"
              value={organizationId}
              onChange={setOrganizationId}
              includeEmptyOption
              emptyOptionLabel={t('access_scopes.effectiveAccess.anyOrganization', 'Any company')}
            />
          </div>
          <div className="md:col-span-3">
            <Button type="submit" disabled={!canCheck}>
              {t('access_scopes.effectiveAccess.check', 'Check access')}
            </Button>
          </div>
        </form>
        {state.status === 'loading' ? (
          <LoadingMessage label={t('access_scopes.effectiveAccess.loading', 'Checking access…')} />
        ) : null}
        {state.status === 'error' ? <ErrorMessage label={state.message} /> : null}
        {state.status === 'ready' ? <EffectiveAccessReportView report={state.report} /> : null}
        {state.status === 'idle' ? (
          <p className="text-sm text-muted-foreground">
            {t('access_scopes.effectiveAccess.idle', 'Choose a user and a feature to see how access is decided.')}
          </p>
        ) : null}
      </PageBody>
    </Page>
  )
}
