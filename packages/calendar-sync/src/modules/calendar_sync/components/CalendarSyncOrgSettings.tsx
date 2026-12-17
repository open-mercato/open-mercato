'use client'

import * as React from 'react'
import Link from 'next/link'
import { useOrganizationScopeDetail, useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildUpsertOptimisticLockHeader, extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { TagsInput } from '@open-mercato/ui/backend/inputs/TagsInput'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Switch } from '@open-mercato/ui/primitives/switch'

type ProviderStatusSummary = {
  providerKey: string
  suiteLabelKey: string
  labelKey: string
  integrationId: string
  configured: boolean
}

type OrgSettingsPayload = {
  autoCreateEnabled: boolean
  autoCreateExcludedDomains: string[]
  autoCreateMaxAttendees: number
  updatedAt: string | null
  resyncHint?: boolean
  providerStatuses?: ProviderStatusSummary[]
}

export function CalendarSyncOrgSettings() {
  const t = useT()
  const { payload: chromePayload, isLoading: chromeLoading } = useBackendChrome()
  const grantedFeatures = chromeLoading ? undefined : chromePayload?.grantedFeatures
  const canManageIntegrations =
    hasFeature(grantedFeatures, 'integrations.view') &&
    hasFeature(grantedFeatures, 'integrations.manage')
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'calendar-sync-settings',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const { organizationId } = useOrganizationScopeDetail()
  const scopeVersion = useOrganizationScopeVersion()
  const isCurrent = React.useCallback(() => scopeVersion === getCurrentOrganizationScopeVersion(), [scopeVersion])
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [attendeeLimit, setAttendeeLimit] = React.useState('15')
  const [settings, setSettings] = React.useState<OrgSettingsPayload>({
    autoCreateEnabled: false,
    autoCreateExcludedDomains: [],
    autoCreateMaxAttendees: 15,
    updatedAt: null,
    providerStatuses: [],
  })

  const load = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const payload = await readApiResultOrThrow<OrgSettingsPayload>('/api/calendar_sync/settings')
      if (!isCurrent()) return
      setAttendeeLimit(String(payload.autoCreateMaxAttendees ?? 15))
      setSettings({
        autoCreateEnabled: Boolean(payload.autoCreateEnabled),
        autoCreateExcludedDomains: Array.isArray(payload.autoCreateExcludedDomains)
          ? payload.autoCreateExcludedDomains
          : [],
        autoCreateMaxAttendees:
          typeof payload.autoCreateMaxAttendees === 'number' ? payload.autoCreateMaxAttendees : 15,
        updatedAt: payload.updatedAt ?? null,
        providerStatuses: Array.isArray(payload.providerStatuses) ? payload.providerStatuses : [],
      })
    } catch {
      if (isCurrent()) setError(t('calendar_sync.errors.loadSettingsFailed', 'Failed to load calendar sync organization settings.'))
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [isCurrent, t])

  React.useEffect(() => {
    void load()
  }, [load])

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setSaving(true)
    try {
      const { autoCreateEnabled, autoCreateExcludedDomains } = settings
      const autoCreateMaxAttendees = Number(attendeeLimit)
      const mutationPayload = { autoCreateEnabled, autoCreateExcludedDomains, autoCreateMaxAttendees }
      await runMutation({
        isCurrent,
        context: {
          formId: 'calendar-sync-settings',
          resourceKind: 'calendar_sync.settings',
          resourceId: organizationId,
          retryLastMutation,
        },
        mutationPayload,
        operation: async () => {
          const { result: saved } = await withScopedApiRequestHeaders(
            buildUpsertOptimisticLockHeader(settings.updatedAt),
            () => apiCallOrThrow<OrgSettingsPayload>('/api/calendar_sync/settings', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(mutationPayload),
            }),
          )
          if (!isCurrent()) return
          if (saved) setSettings((prev) => ({ ...prev, ...saved }))
          if (saved?.resyncHint) {
            flash(
              t(
                'calendar_sync.settings.savedWithResyncHint',
                'Settings saved. Auto-creating people applies to new events only — run a full resync to re-evaluate existing meetings.',
              ),
              'success',
            )
          } else {
            flash(t('calendar_sync.settings.saved', 'Calendar sync settings saved'), 'success')
          }
        },
      })
    } catch (err) {
      if (extractOptimisticLockConflict(err)) return
      flash(t('calendar_sync.errors.saveSettingsFailed', 'Failed to save calendar sync settings'), 'error')
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return <LoadingMessage label={t('calendar_sync.settings.loading', 'Loading calendar sync settings…')} />
  }
  if (error) {
    return (
      <ErrorMessage
        label={error}
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            {t('calendar_sync.connections.retry', 'Retry')}
          </Button>
        }
      />
    )
  }

  const unconfiguredProviders = (settings.providerStatuses ?? []).filter((p) => !p.configured)

  return (
    <div className="max-w-2xl space-y-6">
      {unconfiguredProviders.length > 0 ? (
        <Alert status="warning" data-testid="calendar-sync-unconfigured-providers-alert">
          <AlertDescription className="space-y-2">
            <p>
              {t(
                'calendar_sync.settings.missingProviderConfig',
                'Some calendar providers are not configured yet. Contact your administrator to complete OAuth setup.',
              )}
            </p>
            <ul className="space-y-1 text-xs">
              {unconfiguredProviders.map((provider) => (
                <li key={provider.providerKey} className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">
                    {t(provider.suiteLabelKey, t('calendar_sync.editor.connectionLabel'))} · {t(provider.labelKey, t('calendar_sync.editor.connectionLabel'))}
                  </span>
                  {canManageIntegrations ? (
                    <Link
                      href={`/backend/integrations/${encodeURIComponent(provider.integrationId)}`}
                      className="underline underline-offset-4"
                    >
                      {t('calendar_sync.hub.provider.openIntegration', 'Open integration setup')}
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      <form onSubmit={handleSubmit} className="space-y-6 rounded-lg border border-border bg-card p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-sm font-medium text-foreground">
            {t('calendar_sync.settings.autoCreateEnabled', 'Auto-create CRM people from unknown attendees')}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t(
              'calendar_sync.settings.autoCreateEnabledHelp',
              'When enabled, non-private meetings with unknown attendees automatically create CRM Person records and log the meeting.',
            )}
          </p>
        </div>
        <Switch
          checked={settings.autoCreateEnabled}
          onCheckedChange={(checked) => setSettings((prev) => ({ ...prev, autoCreateEnabled: checked }))}
          aria-label={t('calendar_sync.settings.autoCreateEnabled', 'Auto-create CRM people from unknown attendees')}
        />
      </div>

      {settings.autoCreateEnabled && settings.autoCreateExcludedDomains.length === 0 ? (
        <Alert status="warning">
          <AlertDescription>
            {t(
              'calendar_sync.settings.emptyExcludedDomainsWarning',
              'No excluded domains configured. Add your internal company domains below so colleagues are not auto-created as CRM customers.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-2">
        <label className="text-sm font-medium text-foreground">
          {t('calendar_sync.settings.excludedDomains', 'Excluded email domains')}
        </label>
        <p className="text-xs text-muted-foreground">
          {t('calendar_sync.settings.excludedDomainsHelp', 'Attendees on these domains are skipped during auto-creation (e.g. yourcompany.com).')}
        </p>
        <TagsInput
          value={settings.autoCreateExcludedDomains}
          onChange={(next) =>
            setSettings((prev) => ({
              ...prev,
              autoCreateExcludedDomains: next.map((d) => d.trim().toLowerCase()).filter(Boolean),
            }))
          }
          placeholder={t('calendar_sync.settings.excludedDomainsPlaceholder', 'Add domain and press Enter…')}
        />
      </div>

      <div className="space-y-2">
        <label htmlFor="calendar-sync-max-attendees" className="text-sm font-medium text-foreground">
          {t('calendar_sync.settings.maxAttendees', 'Maximum eligible attendees per meeting')}
        </label>
        <p className="text-xs text-muted-foreground">
          {t('calendar_sync.settings.maxAttendeesHelp', 'Meetings with more eligible attendees than this limit will not auto-create people (1–100).')}
        </p>
        <Input
          id="calendar-sync-max-attendees"
          type="number"
          min={1}
          max={100}
          required
          value={attendeeLimit}
          onChange={(event) => setAttendeeLimit(event.target.value)}
          className="max-w-36"
        />
      </div>

      <div className="flex justify-end border-t border-border pt-4">
        <Button type="submit" disabled={saving}>
          {t('calendar_sync.settings.save', 'Save settings')}
        </Button>
      </div>
      </form>
    </div>
  )
}
