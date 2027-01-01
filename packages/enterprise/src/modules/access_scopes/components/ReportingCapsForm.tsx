"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildUpsertOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import type { AccessScopeReportingCapsResponse } from '../data/validators'
import {
  MAX_REPORTING_DEPTH_CAP,
  MAX_REPORTING_REACH_CAP,
  validateReportingCapsDraft,
  type ReportingCapsDraft,
  type ReportingCapsDraftResult,
} from '../lib/reportingCaps'

export const REPORTING_CAPS_API = '/api/access_scopes/reporting-caps'
const CONTEXT_ID = 'access_scopes.reporting-caps'

type CapsMutationContext = { retryLastMutation: () => Promise<boolean> }

type FieldErrors = Extract<ReportingCapsDraftResult, { ok: false }>['errors']

function toDraft(caps: AccessScopeReportingCapsResponse): ReportingCapsDraft {
  return { depthCap: String(caps.depthCap), reachCap: String(caps.reachCap) }
}

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

export function ReportingCapsForm({ canManage }: { canManage: boolean }) {
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation<CapsMutationContext>({ contextId: CONTEXT_ID })
  const [caps, setCaps] = React.useState<AccessScopeReportingCapsResponse | null>(null)
  const [draft, setDraft] = React.useState<ReportingCapsDraft>({ depthCap: '', reachCap: '' })
  const [errors, setErrors] = React.useState<FieldErrors>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [isSaving, setIsSaving] = React.useState(false)

  const load = React.useCallback(async () => {
    setIsLoading(true)
    setLoadFailed(false)
    try {
      const response = await apiCall<AccessScopeReportingCapsResponse>(REPORTING_CAPS_API)
      if (response.ok && response.result) {
        setCaps(response.result)
        setDraft(toDraft(response.result))
        setErrors({})
      } else {
        setLoadFailed(true)
      }
    } catch {
      setLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void load()
  }, [load])

  const handleSubmit = React.useCallback(async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!caps || !canManage) return
    const validated = validateReportingCapsDraft(draft)
    if (!validated.ok) {
      setErrors(validated.errors)
      return
    }
    setErrors({})
    setIsSaving(true)
    try {
      await runMutation({
        context: { retryLastMutation },
        mutationPayload: validated.value,
        operation: () => withScopedApiRequestHeaders(buildUpsertOptimisticLockHeader(caps.updatedAt), () =>
          readApiResultOrThrow(REPORTING_CAPS_API, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(validated.value),
          }),
        ),
      })
      flash(t('access_scopes.hierarchy.caps.saved', 'Hierarchy limits saved.'), 'success')
      await load()
    } catch (error) {
      if (!surfaceRecordConflict(error, t, { onRefresh: () => void load() })) {
        flash(readErrorMessage(error) ?? t('access_scopes.hierarchy.caps.errors.save', 'Could not save the hierarchy limits.'), 'error')
      }
    } finally {
      setIsSaving(false)
    }
  }, [canManage, caps, draft, load, retryLastMutation, runMutation, t])

  if (isLoading) return <LoadingMessage label={t('access_scopes.hierarchy.caps.loading', 'Loading hierarchy limits…')} />
  if (loadFailed || !caps) return <ErrorMessage label={t('access_scopes.hierarchy.caps.errors.load', 'Could not load the hierarchy limits.')} />

  const disabled = !canManage || isSaving
  return (
    <form className="space-y-4 rounded-lg border border-border p-4" onSubmit={handleSubmit} noValidate data-testid="reporting-caps-form">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">{t('access_scopes.hierarchy.caps.title', 'Hierarchy limits')}</h3>
        <p className="text-sm text-muted-foreground">
          {t('access_scopes.hierarchy.caps.hint', 'Limit how far subordinate rules reach. Lowering a limit never widens access: a manager above the reach limit keeps only the closest reports.')}
        </p>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="reporting-depth-cap">{t('access_scopes.hierarchy.caps.depth', 'Levels below a manager')}</Label>
          <Input
            id="reporting-depth-cap"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_REPORTING_DEPTH_CAP}
            value={draft.depthCap}
            onChange={(event) => setDraft((current) => ({ ...current, depthCap: event.target.value }))}
            disabled={disabled}
            aria-invalid={errors.depthCap ? true : undefined}
          />
          {errors.depthCap ? (
            <p className="text-xs text-status-error-text" role="alert">
              {t('access_scopes.hierarchy.caps.errors.depth', 'Enter a whole number from 1 to {max}.', { max: MAX_REPORTING_DEPTH_CAP })}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('access_scopes.hierarchy.caps.default', 'Default: {value}', { value: caps.defaults.depthCap })}
            </p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor="reporting-reach-cap">{t('access_scopes.hierarchy.caps.reach', 'Reports per manager')}</Label>
          <Input
            id="reporting-reach-cap"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_REPORTING_REACH_CAP}
            value={draft.reachCap}
            onChange={(event) => setDraft((current) => ({ ...current, reachCap: event.target.value }))}
            disabled={disabled}
            aria-invalid={errors.reachCap ? true : undefined}
          />
          {errors.reachCap ? (
            <p className="text-xs text-status-error-text" role="alert">
              {t('access_scopes.hierarchy.caps.errors.reach', 'Enter a whole number from 1 to {max}.', { max: MAX_REPORTING_REACH_CAP })}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('access_scopes.hierarchy.caps.default', 'Default: {value}', { value: caps.defaults.reachCap })}
            </p>
          )}
        </div>
      </div>
      {canManage ? (
        <div className="flex justify-end">
          <Button type="submit" disabled={disabled} data-testid="reporting-caps-save">
            {t('access_scopes.hierarchy.caps.save', 'Save limits')}
          </Button>
        </div>
      ) : null}
    </form>
  )
}

export default ReportingCapsForm
