"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { Button } from '@open-mercato/ui/primitives/button'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { CollapsibleSection } from '@open-mercato/ui/backend/SectionHeader'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { cn } from '@open-mercato/shared/lib/utils'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const SETTINGS_PATH = '/api/customers/settings/free-mail-domains'
const SAVE_CONTEXT_ID = 'customers-free-mail-domains-settings'
const UI_ERROR_CODE = 'customers.free_mail_settings_ui_failed'

export type FreeMailDomainsPayload = {
  defaults: string[]
  additional: string[]
  excluded: string[]
  effective: string[]
  updatedAt: string | null
}

type ErrorBody = {
  error?: string
  code?: string
  fieldErrors?: Record<string, string>
}

class FreeMailDomainsRequestError extends Error {
  readonly status: number
  readonly body: ErrorBody

  constructor(status: number, body: ErrorBody | null, fallback: string) {
    super(body?.error ?? fallback)
    this.name = 'FreeMailDomainsRequestError'
    this.status = status
    this.body = body ?? {}
  }
}

export function parseDomainList(value: string): string[] {
  return value
    .split(/[\s,;]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

const EXPECTED_ERROR_NAMES = new Set(['AbortError', 'UnauthorizedError', 'ForbiddenError'])

function isUnexpectedLoadError(error: unknown): boolean {
  return !(error instanceof Error && EXPECTED_ERROR_NAMES.has(error.name))
}

function isUnexpectedSaveError(error: unknown): boolean {
  if (error instanceof FreeMailDomainsRequestError) return error.status >= 500
  if (!isUnexpectedLoadError(error)) return false
  return !(error instanceof Error && error.constructor === Error && error.message.trim().length > 0)
}

function reportUiError(error: unknown, operation: 'load' | 'save'): void {
  reportTelemetryError(error, { module: 'customers', code: UI_ERROR_CODE, attributes: { operation } })
}

function isPayload(value: unknown): value is FreeMailDomainsPayload {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return Array.isArray(record.defaults) && Array.isArray(record.additional) && Array.isArray(record.excluded)
}

function normalizePayload(value: FreeMailDomainsPayload): FreeMailDomainsPayload {
  return {
    defaults: value.defaults,
    additional: value.additional,
    excluded: value.excluded,
    effective: Array.isArray(value.effective) ? value.effective : [],
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
  }
}

export function FreeMailDomainsSettings() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const scopeVersionRef = React.useRef(scopeVersion)
  scopeVersionRef.current = scopeVersion
  const [settings, setSettings] = React.useState<FreeMailDomainsPayload | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [additionalText, setAdditionalText] = React.useState('')
  const [excluded, setExcluded] = React.useState<Set<string>>(new Set())
  const [fieldErrors, setFieldErrors] = React.useState<string[]>([])
  const [saving, setSaving] = React.useState(false)

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: SAVE_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const applyPayload = React.useCallback((payload: FreeMailDomainsPayload) => {
    setSettings(payload)
    setAdditionalText(payload.additional.join('\n'))
    setExcluded(new Set(payload.excluded))
    setFieldErrors([])
  }, [])

  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setSettings(null)
    apiCall<FreeMailDomainsPayload | ErrorBody>(SETTINGS_PATH)
      .then((call) => {
        if (cancelled) return
        if (!call.ok || !isPayload(call.result)) {
          const body = call.result as ErrorBody | null
          setLoadError(body?.error ?? t('customers.settings.freeMailDomains.loadError', 'Failed to load free-mail domains.'))
          return
        }
        applyPayload(normalizePayload(call.result))
      })
      .catch((error: unknown) => {
        if (isUnexpectedLoadError(error)) reportUiError(error, 'load')
        if (!cancelled) setLoadError(t('customers.settings.freeMailDomains.loadError', 'Failed to load free-mail domains.'))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [applyPayload, reloadToken, scopeVersion, t])

  const reload = React.useCallback(() => setReloadToken((token) => token + 1), [])

  const toggleExcluded = React.useCallback((domain: string) => {
    setExcluded((prev) => {
      const next = new Set(prev)
      if (next.has(domain)) next.delete(domain)
      else next.add(domain)
      return next
    })
  }, [])

  const handleSave = React.useCallback(async () => {
    if (!settings) return
    const additional = parseDomainList(additionalText)
    const excludedList = settings.defaults.filter((domain) => excluded.has(domain))
    const fallbackError = t('customers.settings.freeMailDomains.saveError', 'Failed to save free-mail domains.')
    const savedScopeVersion = scopeVersionRef.current
    setSaving(true)
    setFieldErrors([])
    try {
      const saved = await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(buildOptimisticLockHeader(settings.updatedAt), async () => {
            const call = await apiCall<FreeMailDomainsPayload | ErrorBody>(SETTINGS_PATH, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ additional, excluded: excludedList }),
            })
            if (!call.ok || !isPayload(call.result)) {
              throw new FreeMailDomainsRequestError(call.status, call.result as ErrorBody | null, fallbackError)
            }
            return normalizePayload(call.result)
          }),
        context: {
          formId: SAVE_CONTEXT_ID,
          resourceKind: 'customers.settings',
          retryLastMutation,
        },
        mutationPayload: { additional, excluded: excludedList },
      })
      if (scopeVersionRef.current === savedScopeVersion) applyPayload(saved)
      flash(t('customers.settings.freeMailDomains.saved', 'Free-mail domains saved.'), 'success')
    } catch (error) {
      if (surfaceRecordConflict(error, t, { onRefresh: reload })) return
      if (isUnexpectedSaveError(error)) reportUiError(error, 'save')
      if (error instanceof FreeMailDomainsRequestError && error.body.fieldErrors) {
        const messages = Object.entries(error.body.fieldErrors).map(([path, message]) => {
          const [list, rawIndex] = path.split('.')
          const index = Number(rawIndex)
          const source = list === 'additional' ? additional : list === 'excluded' ? excludedList : []
          const domain = Number.isInteger(index) ? source[index] : undefined
          return domain ? `${domain}: ${message}` : message
        })
        setFieldErrors(messages)
        flash(error.message, 'error')
        return
      }
      const showMessage = (error instanceof FreeMailDomainsRequestError || (error instanceof Error && error.constructor === Error))
        && error.message.trim().length > 0
      flash(showMessage ? error.message : fallbackError, 'error')
    } finally {
      setSaving(false)
    }
  }, [additionalText, applyPayload, excluded, reload, retryLastMutation, runMutation, settings, t])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSave()
    }
  }, [handleSave])

  return (
    <section className="space-y-4 rounded-lg border bg-background p-4" data-testid="customers-free-mail-domains-settings">
      <CollapsibleSection title={t('customers.settings.freeMailDomains.title', 'Free-mail domains')}>
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {t(
              'customers.settings.freeMailDomains.description',
              'Email addresses at these domains never suggest a company. Contact importers use this list to decide which company to suggest for a contact.',
            )}
          </p>
          {loading ? (
            <LoadingMessage label={t('customers.settings.freeMailDomains.loading', 'Loading free-mail domains…')} />
          ) : loadError || !settings ? (
            <ErrorMessage
              label={loadError ?? t('customers.settings.freeMailDomains.loadError', 'Failed to load free-mail domains.')}
              action={(
                <Button type="button" variant="outline" size="sm" onClick={reload}>
                  {t('customers.settings.freeMailDomains.retry', 'Try again')}
                </Button>
              )}
            />
          ) : (
            <>
              <div className="space-y-2">
                <h4 className="text-sm font-medium">{t('customers.settings.freeMailDomains.defaults', 'Default free-mail domains')}</h4>
                <p className="text-xs text-muted-foreground">
                  {t('customers.settings.freeMailDomains.excluded', 'Select a default domain to exclude it when your customers use it for business email.')}
                </p>
                <ul className="flex flex-wrap gap-2" aria-label={t('customers.settings.freeMailDomains.defaults', 'Default free-mail domains')}>
                  {settings.defaults.map((domain) => {
                    const isExcluded = excluded.has(domain)
                    return (
                      <li key={domain}>
                        <Button
                          type="button"
                          size="sm"
                          variant={isExcluded ? 'outline' : 'secondary'}
                          aria-pressed={isExcluded}
                          aria-label={isExcluded
                            ? t('customers.settings.freeMailDomains.includeToggle', 'Include {domain} again', { domain })
                            : t('customers.settings.freeMailDomains.excludeToggle', 'Exclude {domain}', { domain })}
                          onClick={() => toggleExcluded(domain)}
                          disabled={saving}
                          className={cn(isExcluded && 'text-muted-foreground line-through')}
                        >
                          {domain}
                        </Button>
                      </li>
                    )
                  })}
                </ul>
              </div>
              <FormField
                label={t('customers.settings.freeMailDomains.additional', 'Additional free-mail domains')}
                description={t('customers.settings.freeMailDomains.additionalHelp', 'One domain per line, for example posteo.de.')}
                error={fieldErrors.length ? fieldErrors.join(' ') : undefined}
              >
                <Textarea
                  value={additionalText}
                  rows={4}
                  disabled={saving}
                  onChange={(event) => setAdditionalText(event.target.value)}
                  onKeyDown={handleKeyDown}
                />
              </FormField>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm text-muted-foreground" data-testid="customers-free-mail-domains-effective">
                  {t('customers.settings.freeMailDomains.effective', 'Effective free-mail domains: {count}', {
                    count: settings.effective.length,
                  })}
                </span>
                <Button type="button" onClick={() => void handleSave()} disabled={saving}>
                  {saving
                    ? t('customers.settings.freeMailDomains.saving', 'Saving…')
                    : t('customers.settings.freeMailDomains.save', 'Save free-mail domains')}
                </Button>
              </div>
            </>
          )}
        </div>
      </CollapsibleSection>
    </section>
  )
}

export default FreeMailDomainsSettings
