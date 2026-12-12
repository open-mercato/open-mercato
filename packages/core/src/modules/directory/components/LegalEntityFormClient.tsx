'use client'

import * as React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Save } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import {
  apiCallOrThrow,
  readApiResultOrThrow,
  withScopedApiRequestHeaders,
} from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { Button } from '@open-mercato/ui/primitives/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { LegalEntityIdentity, LegalEntitySource } from '../lib/legalEntity'

type LegalEntityResponse = {
  identity: LegalEntityIdentity | null
  source: LegalEntitySource
  updatedAt: string | null
  scope: 'tenant' | 'instance'
  canManageInstance: boolean
}

const API_URL = '/api/directory/legal-entity'

export function LegalEntityFormClient() {
  const t = useT()
  const queryClient = useQueryClient()
  const [scopeOverride, setScopeOverride] = React.useState<'default' | 'instance'>('default')
  const [name, setName] = React.useState('')
  const [email, setEmail] = React.useState('')
  const [address, setAddress] = React.useState('')
  const [registration, setRegistration] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [formError, setFormError] = React.useState<string | null>(null)

  const { runMutation } = useGuardedMutation({
    contextId: 'directory.legal-entity',
    blockedMessage: t('directory.legalEntity.errors.blocked', 'Legal entity save was blocked.'),
  })

  const queryUrl = scopeOverride === 'instance' ? `${API_URL}?scope=instance` : API_URL
  const { data, isLoading, error, refetch } = useQuery<LegalEntityResponse>({
    queryKey: ['directory-legal-entity', scopeOverride],
    queryFn: () =>
      readApiResultOrThrow<LegalEntityResponse>(queryUrl, undefined, {
        errorMessage: t('directory.legalEntity.errors.load', 'Failed to load legal entity configuration.'),
      }),
  })

  React.useEffect(() => {
    setName(data?.identity?.name ?? '')
    setEmail(data?.identity?.email ?? '')
    setAddress(data?.identity?.address ?? '')
    setRegistration(data?.identity?.registration ?? '')
    setFormError(null)
  }, [data?.identity, data?.scope, data?.updatedAt])

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!name.trim()) {
      setFormError(t('directory.legalEntity.errors.nameRequired', 'Legal entity name is required.'))
      return
    }
    setSaving(true)
    setFormError(null)
    try {
      const payload = {
        name: name.trim(),
        email: email.trim() || undefined,
        address: address.trim() || undefined,
        registration: registration.trim() || undefined,
        ...(scopeOverride === 'instance' ? { scope: 'instance' as const } : {}),
      }

      await runMutation({
        context: {
          scope: scopeOverride,
          resourceKind: 'directory.legal_entity',
        },
        operation: async () => {
          const headers = buildOptimisticLockHeader(data?.updatedAt ?? null)
          return withScopedApiRequestHeaders(headers, async () =>
            apiCallOrThrow<LegalEntityResponse>(API_URL, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }),
          )
        },
      })

      await queryClient.invalidateQueries({ queryKey: ['directory-legal-entity'] })
      flash(t('directory.legalEntity.flash.saved', 'Legal entity identity saved.'), 'success')
    } catch (err) {
      if (surfaceRecordConflict(err, t)) {
        void refetch()
        return
      }
      const message =
        err instanceof Error && err.message
          ? err.message
          : t('directory.legalEntity.errors.saveFailed', 'Failed to save legal entity identity.')
      setFormError(message)
      flash(message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const sourceLabel = React.useMemo(() => {
    if (!data) return ''
    if (data.source === 'tenant') return t('directory.legalEntity.source.tenant', 'Tenant')
    if (data.source === 'instance') return t('directory.legalEntity.source.instance', 'Instance defaults')
    return t('directory.legalEntity.source.none', 'Not configured')
  }, [data, t])

  const sourceVariant = data?.source === 'none' ? 'warning' : 'success'

  if (isLoading) {
    return (
      <Page>
        <PageHeader
          title={t('directory.legalEntity.title', 'Legal entity')}
          description={t(
            'directory.legalEntity.description',
            'Configure the data-controller identity baked into published legal documents and shown on consent surfaces.',
          )}
        />
        <PageBody>
          <LoadingMessage label={t('directory.legalEntity.loading', 'Loading legal entity settings...')} />
        </PageBody>
      </Page>
    )
  }

  if (error || !data) {
    return (
      <Page>
        <PageHeader
          title={t('directory.legalEntity.title', 'Legal entity')}
          description={t(
            'directory.legalEntity.description',
            'Configure the data-controller identity baked into published legal documents and shown on consent surfaces.',
          )}
        />
        <PageBody>
          <ErrorMessage
            label={t('directory.legalEntity.errors.load', 'Failed to load legal entity configuration.')}
            description={error instanceof Error ? error.message : undefined}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageHeader
        title={t('directory.legalEntity.title', 'Legal entity')}
        description={t(
          'directory.legalEntity.description',
          'Configure the data-controller identity baked into published legal documents and shown on consent surfaces.',
        )}
      />
      <PageBody>
        <Card className="max-w-2xl">
          <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle>{t('directory.legalEntity.cardTitle', 'Data controller identity')}</CardTitle>
              <CardDescription>
                {data.scope === 'instance'
                  ? t(
                      'directory.legalEntity.scopeInstanceHint',
                      'Editing instance defaults used on platform hosts. Tenant contexts never inherit this identity.',
                    )
                  : t(
                      'directory.legalEntity.scopeTenantHint',
                      'Editing the identity for the active tenant. Published legal documents bake these values at publish time.',
                    )}
              </CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <StatusBadge variant={sourceVariant}>{sourceLabel}</StatusBadge>
              {data.canManageInstance ? (
                <div className="inline-flex rounded-md border border-border p-0.5 text-xs">
                  <button
                    type="button"
                    className={`rounded px-2 py-1 transition ${
                      scopeOverride === 'default'
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                    onClick={() => setScopeOverride('default')}
                  >
                    {t('directory.legalEntity.scopeSelector.current', 'Current scope')}
                  </button>
                  <button
                    type="button"
                    className={`rounded px-2 py-1 transition ${
                      scopeOverride === 'instance'
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                    onClick={() => setScopeOverride('instance')}
                  >
                    {t('directory.legalEntity.scopeSelector.instance', 'Instance defaults')}
                  </button>
                </div>
              ) : null}
            </div>
          </CardHeader>
          <CardContent>
            <form className="space-y-4" onSubmit={handleSubmit} noValidate>
              {formError ? (
                <p className="text-sm text-status-error-text" role="alert">
                  {formError}
                </p>
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="legal-entity-name">
                  {t('directory.legalEntity.fields.name', 'Legal name')}
                </Label>
                <Input
                  id="legal-entity-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={200}
                  required
                  placeholder={t('directory.legalEntity.placeholders.name', 'Acme Corp Ltd.')}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="legal-entity-email">
                  {t('directory.legalEntity.fields.email', 'Privacy contact email')}
                </Label>
                <Input
                  id="legal-entity-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  maxLength={200}
                  placeholder={t('directory.legalEntity.placeholders.email', 'privacy@example.com')}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="legal-entity-address">
                  {t('directory.legalEntity.fields.address', 'Registered address')}
                </Label>
                <Input
                  id="legal-entity-address"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  maxLength={500}
                  placeholder={t('directory.legalEntity.placeholders.address', '123 Main Street, City, Country')}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="legal-entity-registration">
                  {t('directory.legalEntity.fields.registration', 'Registration details')}
                </Label>
                <Textarea
                  id="legal-entity-registration"
                  rows={3}
                  value={registration}
                  onChange={(e) => setRegistration(e.target.value)}
                  maxLength={1000}
                  placeholder={t(
                    'directory.legalEntity.placeholders.registration',
                    'Company register number, VAT ID, share capital, or court details',
                  )}
                />
              </div>
              <div className="flex justify-end pt-2">
                <Button type="submit" disabled={saving}>
                  {saving ? <Loader2 className="mr-2 size-4 animate-spin" /> : <Save className="mr-2 size-4" />}
                  {saving
                    ? t('directory.legalEntity.actions.saving', 'Saving...')
                    : t('directory.legalEntity.actions.save', 'Save legal entity')}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </PageBody>
    </Page>
  )
}
