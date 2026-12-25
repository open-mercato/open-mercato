'use client'

import * as React from 'react'
import { RefreshCw } from 'lucide-react'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { CrudForm, type CrudField, type CrudFormGroup, type CrudFormSubmitContext } from '@open-mercato/ui/backend/CrudForm'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  extractOptimisticLockConflict,
  extractRecordLockConflict,
} from '@open-mercato/ui/backend/utils/optimisticLock'
import {
  createCrudFormError,
  normalizeCrudServerError,
} from '@open-mercato/ui/backend/utils/serverErrors'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import {
  PRIVACY_MAX_RETENTION_DAYS,
  PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
} from '../../lib/constants'
import type {
  PrivacyRetentionSettingItem,
  PrivacyRetentionSettingsSnapshot,
} from '../../lib/retentionSettingsService'
import { formatIsoDate } from '../../lib/uiHelpers'

export type PrivacyRetentionSettingsClientProps = {
  initialSettings: PrivacyRetentionSettingsSnapshot | null
  initialAuthorized: boolean
  initialErrorCode?: 'unauthorized' | 'forbidden' | 'scope_forbidden' | 'not_found' | null
  tenantId?: string | null
}

type RetentionFormValues = Record<string, number | string | null | undefined>

const RETENTION_FORM_ID = 'privacy-retention-settings'

export function toRetentionFieldId(settingKey: string): string {
  return `days_${settingKey.replace(/[^a-zA-Z0-9_]/g, '__')}`
}

function formatFallbackClassLabel(item: PrivacyRetentionSettingItem): string {
  const suffix = item.classId.split('.').at(-1)
  const raw = suffix || item.classId
  return raw
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function toInitialFormValues(settings: PrivacyRetentionSettingsSnapshot | null): RetentionFormValues {
  const out: RetentionFormValues = {}
  for (const item of settings?.classes ?? []) {
    out[toRetentionFieldId(item.settingKey)] = item.days ?? ''
  }
  return out
}

function parseFormDaysValue(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: null }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { ok: true, value: null }
    const num = Number(trimmed)
    if (!Number.isFinite(num) || !Number.isInteger(num)) return { ok: false }
    return { ok: true, value: num }
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) return { ok: false }
    return { ok: true, value: raw }
  }
  return { ok: false }
}

export function PrivacyRetentionSettingsClient({
  initialSettings,
  initialAuthorized,
  initialErrorCode = null,
  tenantId = null,
}: PrivacyRetentionSettingsClientProps) {
  const t = useT()
  const [settings, setSettings] = React.useState<PrivacyRetentionSettingsSnapshot | null>(initialSettings)
  const [authorized, setAuthorized] = React.useState<boolean>(initialAuthorized)
  const [errorCode, setErrorCode] = React.useState(initialErrorCode)
  const [loading, setLoading] = React.useState<boolean>(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [formVersion, setFormVersion] = React.useState<number>(0)

  const refreshSettings = React.useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const response = await apiCall<PrivacyRetentionSettingsSnapshot>('/api/privacy/settings')
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          setAuthorized(false)
          setErrorCode(response.status === 401 ? 'unauthorized' : 'scope_forbidden')
          return
        }
        setLoadError(t('privacy.retention.errors.loadFailed', 'Failed to load retention settings.'))
        return
      }
      if (!response.result) {
        setLoadError(t('privacy.retention.errors.loadFailed', 'Failed to load retention settings.'))
        return
      }
      setAuthorized(true)
      setErrorCode(null)
      setSettings(response.result)
      setFormVersion((prev) => prev + 1)
    } catch {
      setLoadError(t('privacy.retention.errors.loadFailed', 'Failed to load retention settings.'))
    } finally {
      setLoading(false)
    }
  }, [t])

  const classes = React.useMemo(() => settings?.classes ?? [], [settings])
  const hasInstallationDefault = React.useMemo(
    () => classes.some((item) => typeof item.installationDefaultDays === 'number' && item.installationDefaultDays > 0),
    [classes],
  )
  const initialValues = React.useMemo(() => toInitialFormValues(settings), [settings])
  const effectiveUpdatedAt = settings?.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION

  const fields = React.useMemo<CrudField[]>(() => {
    return classes.map((item) => {
      const fieldId = toRetentionFieldId(item.settingKey)
      const fallback = formatFallbackClassLabel(item)
      const label = item.labelKey ? t(item.labelKey, fallback) : fallback
      const installDefaultDays =
        typeof item.installationDefaultDays === 'number' && item.installationDefaultDays > 0
          ? item.installationDefaultDays
          : null
      const parts: string[] = [
        t('privacy.retention.fields.settingKeyHint', 'Key: {key}', { key: item.settingKey }),
      ]
      if (installDefaultDays !== null) {
        if (item.minDays > 1) {
          parts.push(
            t(
              'privacy.retention.fields.inheritedMinimumHint',
              'Leave empty to inherit installation default ({days} days), enter 0 to keep records indefinitely for this tenant, or enter at least {min} days.',
              { days: installDefaultDays, min: item.minDays },
            ),
          )
        } else {
          parts.push(
            t(
              'privacy.retention.fields.inheritedHint',
              'Leave empty to inherit installation default ({days} days), enter 0 to keep records indefinitely for this tenant, or enter a custom period in days.',
              { days: installDefaultDays },
            ),
          )
        }
      } else if (item.minDays > 1) {
        parts.push(
          t(
            'privacy.retention.fields.minimumHint',
            'Minimum {min} days when enabled. Leave empty to keep records.',
            { min: item.minDays },
          ),
        )
      } else {
        parts.push(
          t(
            'privacy.retention.fields.unsetKeepsHint',
            'Leave empty to keep records indefinitely.',
          ),
        )
      }
      if (item.recommendedDays !== null) {
        parts.push(
          t('privacy.retention.fields.recommendedHint', 'Recommended: {days} days.', {
            days: item.recommendedDays,
          }),
        )
      }
      return {
        id: fieldId,
        label: t('privacy.retention.fields.daysLabel', '{label} (days)', { label }),
        type: 'number',
        placeholder:
          installDefaultDays !== null
            ? t(
                'privacy.retention.fields.inheritedPlaceholder',
                'Inherited from installation default ({days} days)',
                { days: installDefaultDays },
              )
            : t('privacy.retention.fields.unsetPlaceholder', 'Unset (keep records)'),
        description: parts.join(' '),
      }
    })
  }, [classes, t])

  const groups = React.useMemo<CrudFormGroup[]>(() => {
    if (fields.length === 0) return []
    return [
      {
        id: 'retention_classes',
        title: t('privacy.retention.sectionTitle', 'Registered retention classes'),
        description: hasInstallationDefault
          ? t(
              'privacy.retention.sectionDescriptionWithDefaults',
              'Set the retention period in days for each registered data class in this tenant. Leave a field blank to keep records or inherit an active installation default, or enter 0 to keep records indefinitely.',
            )
          : t(
              'privacy.retention.sectionDescription',
              'Set the retention period in days for each registered data class in this tenant. Leave a field blank to keep records.',
            ),
        column: 1,
        fields: fields.map((field) => field.id),
      },
    ]
  }, [fields, hasInstallationDefault, t])

  const handleSubmit = React.useCallback(
    async (values: RetentionFormValues, context?: CrudFormSubmitContext) => {
      const days: Record<string, number | null> = {}
      const clientFieldErrors: Record<string, string> = {}

      for (const item of classes) {
        const fieldId = toRetentionFieldId(item.settingKey)
        const parsed = parseFormDaysValue(values[fieldId])
        if (!parsed.ok) {
          clientFieldErrors[fieldId] = t(
            'privacy.retention.errors.wholeNumber',
            'Enter a whole number of days or leave unset.',
          )
          continue
        }
        if (parsed.value !== null && parsed.value !== 0) {
          if (parsed.value < 0 || parsed.value < item.minDays) {
            const hasInstallDefault =
              typeof item.installationDefaultDays === 'number' && item.installationDefaultDays > 0
            clientFieldErrors[fieldId] = hasInstallDefault
              ? t(
                  'privacy.retention.errors.minDaysWithInstallDefault',
                  'Retention period must be at least {minDays} days, 0 to keep records indefinitely, or left empty to inherit the installation default.',
                  { minDays: item.minDays },
                )
              : t(
                  'privacy.retention.errors.minDaysWithFloor',
                  'Retention period must be at least {minDays} days or left unset.',
                  { minDays: item.minDays },
                )
            continue
          }
          if (parsed.value > PRIVACY_MAX_RETENTION_DAYS) {
            clientFieldErrors[fieldId] = t(
              'privacy.retention.errors.maxDays',
              'Retention period cannot exceed 36,500 days.',
            )
            continue
          }
        }
        days[item.settingKey] = parsed.value
      }

      if (Object.keys(clientFieldErrors).length > 0) {
        throw createCrudFormError(
          t('privacy.errors.validation_failed', 'Check the highlighted inputs and try again.'),
          clientFieldErrors,
        )
      }

      const saveErrorMessage = t(
        'privacy.retention.errors.saveFailed',
        'Failed to save retention settings.',
      )

      try {
        if (!context?.mutation) {
          throw createCrudFormError(saveErrorMessage)
        }
        const response = await context.mutation.write<PrivacyRetentionSettingsSnapshot>(
          '/api/privacy/settings',
          { days },
          { method: 'PUT' },
          { errorMessage: saveErrorMessage },
        )
        if (!response.result) {
          throw createCrudFormError(saveErrorMessage)
        }
        setSettings(response.result)
        setFormVersion((prev) => prev + 1)
        flash(t('privacy.retention.flash.saved', 'Retention settings saved.'), 'success')
      } catch (error) {
        if (extractOptimisticLockConflict(error) || extractRecordLockConflict(error)) {
          throw error
        }
        const normalized = normalizeCrudServerError(error)
        if (normalized.fieldErrors && Object.keys(normalized.fieldErrors).length > 0) {
          const mappedErrors: Record<string, string> = {}
          for (const [key, msg] of Object.entries(normalized.fieldErrors)) {
            mappedErrors[toRetentionFieldId(key)] = msg
          }
          throw createCrudFormError(normalized.message || saveErrorMessage, mappedErrors)
        }
        throw error
      }
    },
    [classes, t],
  )

  if (loading && !settings) {
    return (
      <LoadingMessage label={t('privacy.retention.loading', 'Loading retention settings…')} />
    )
  }

  if (!authorized) {
    const denialMessage =
      errorCode === 'scope_forbidden'
        ? t(
            'privacy.retention.errors.scopeForbidden',
            'Managing tenant data retention requires a tenant-wide privacy.retention.manage grant with effective access to all organizations in this tenant.',
          )
        : t(
            'privacy.retention.errors.forbidden',
            'You do not have permission to manage tenant data retention settings.',
          )
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold tracking-tight">
          {t('privacy.retention.title', 'Data retention')}
        </h1>
        <Alert status="warning" data-testid="privacy-retention-unauthorized">
          <AlertDescription>{denialMessage}</AlertDescription>
        </Alert>
      </div>
    )
  }

  if (loadError) {
    return (
      <ErrorMessage
        label={loadError}
        action={
          <Button type="button" variant="outline" onClick={() => void refreshSettings()}>
            {t('privacy.retention.actions.refresh', 'Refresh')}
          </Button>
        }
      />
    )
  }

  return (
    <div className="space-y-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-2xl font-bold tracking-tight">
                  {t('privacy.retention.title', 'Data retention')}
                </h1>
                <StatusBadge variant="info" dot>
                  {t('privacy.retention.scopeTenantWide', 'Tenant-wide — all organizations')}
                </StatusBadge>
              </div>
              <p className="text-sm text-muted-foreground">
                {t(
                  'privacy.retention.description',
                  'Configure age-based retention periods per registered data class for this tenant.',
                )}
              </p>
              {settings?.updatedAt ? (
                <p className="text-xs text-muted-foreground" data-testid="privacy-retention-updated-at">
                  {t('privacy.retention.lastUpdated', 'Last updated: {date}', {
                    date: formatIsoDate(settings.updatedAt),
                  })}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground" data-testid="privacy-retention-updated-at">
                  {hasInstallationDefault
                    ? t(
                        'privacy.retention.notYetSavedWithDefaults',
                        'Not yet configured — classes without an installation default keep records until a period is set.',
                      )
                    : t('privacy.retention.notYetSaved', 'Not yet configured — all classes keep records until a period is set.')}
                </p>
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => void refreshSettings()}
              disabled={loading}
              data-testid="privacy-retention-refresh-btn"
            >
              <RefreshCw className="mr-2 size-4" aria-hidden="true" />
              {t('privacy.retention.actions.refresh', 'Refresh')}
            </Button>
          </div>

          <Alert status="information">
            <AlertDescription>
              {hasInstallationDefault
                ? t(
                    'privacy.retention.policyNoticeWithDefaults',
                    'Classes left unset keep records unless an installation default applies. Enter 0 to opt out a tenant from an installation default.',
                  )
                : t(
                    'privacy.retention.policyNotice',
                    'Retention is inactive for any class left unset.',
                  )}
            </AlertDescription>
          </Alert>

          {classes.length === 0 ? (
            <EmptyState
              variant="outlined"
              title={t('privacy.retention.emptyTitle', 'No retention classes registered')}
              description={t(
                'privacy.retention.emptyDescription',
                'Enabled modules have not declared any data classes with a retention setting.',
              )}
            />
          ) : (
            <CrudForm<RetentionFormValues>
              key={formVersion}
              formId={RETENTION_FORM_ID}
              resourceKind={PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND}
              resourceId={tenantId ?? undefined}
              optimisticLockUpdatedAt={effectiveUpdatedAt}
              requestLocalMutations
              fields={fields}
              groups={groups}
              initialValues={initialValues}
              submitLabel={t('privacy.retention.actions.save', 'Save retention settings')}
              onSubmit={handleSubmit}
            />
          )}
        </div>
  )
}
