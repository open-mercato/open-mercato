"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, buildUpsertOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type {
  AccessScopeFieldPolicyItem,
  AccessScopeFieldPolicyWarning,
  AccessScopeFieldPolicyWarningsResponse,
} from '../../../data/validators'
import { FieldPolicyDialog, useFieldAccessChoiceLabels } from '../../../components/FieldPolicyDialog'
import { buildFieldPolicySubmission, type FieldPolicyAccessChoice, type FieldPolicyDraft } from '../../../lib/fieldPolicyForm'
import { compareCodeUnits } from '../../../lib/resolution'

const FIELD_POLICIES_API = '/api/access_scopes/field-policies'
const FIELD_POLICY_WARNINGS_API = '/api/access_scopes/field-policies/warnings'
const CONTEXT_ID = 'access_scopes.field-policies'

type FieldPolicyMutationContext = { retryLastMutation: () => Promise<boolean> }

const accessVariant: Record<FieldPolicyAccessChoice, StatusBadgeVariant> = {
  visible: 'neutral',
  read_only: 'info',
  masked: 'warning',
  hidden: 'error',
}

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

function groupByEntity(items: AccessScopeFieldPolicyItem[]): Array<[string, AccessScopeFieldPolicyItem[]]> {
  const groups = new Map<string, AccessScopeFieldPolicyItem[]>()
  for (const item of items) groups.set(item.entityId, [...(groups.get(item.entityId) ?? []), item])
  return [...groups.entries()].sort(([left], [right]) => compareCodeUnits(left, right))
}

function useMaskSummary() {
  const t = useT()
  return (item: AccessScopeFieldPolicyItem): string | null => {
    if (item.defaultAccess !== 'masked') return null
    const rule = item.maskRule
    if (!rule) return t('access_scopes.fieldPolicies.mask.default', 'Default (••••)')
    if (rule.kind === 'keep_last') return t('access_scopes.fieldPolicies.mask.keepLastSummary', 'Last {count} characters', { count: String(rule.count) })
    if (rule.kind === 'fixed') return t('access_scopes.fieldPolicies.mask.fixedSummary', 'Fixed text "{text}"', { text: rule.text })
    return t('access_scopes.fieldPolicies.mask.regexSummary', 'Pattern {pattern}', { pattern: rule.pattern })
  }
}

function WarningsPanel({ warnings }: { warnings: AccessScopeFieldPolicyWarningsResponse | null }) {
  const t = useT()
  if (!warnings || warnings.items.length === 0) return null
  return (
    <Alert status="warning" data-testid="field-policy-warnings">
      <AlertTitle>{t('access_scopes.fieldPolicies.warnings.title', 'Some channels are not filtered by field policies')}</AlertTitle>
      <AlertDescription>
        <p>{t('access_scopes.fieldPolicies.warnings.description', 'These active webhook subscriptions send events of record types with protected fields. Their payloads may include the protected values.')}</p>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          {warnings.items.map((warning: AccessScopeFieldPolicyWarning) => (
            <li key={`${warning.kind}:${warning.id}:${warning.entityId}`} data-testid={`field-policy-warning-${warning.id}`}>
              {t('access_scopes.fieldPolicies.warnings.webhook', 'Webhook "{name}" ({events}) — fields: {fields}', {
                name: warning.name,
                events: warning.events.join(', '),
                fields: warning.fields.join(', '),
              })}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  )
}

export default function AccessScopeFieldPoliciesPage() {
  const t = useT()
  const { payload } = useBackendChrome()
  const canManage = hasFeature(payload?.grantedFeatures, 'access_scopes.fields.manage')
  const accessLabels = useFieldAccessChoiceLabels()
  const maskSummary = useMaskSummary()
  const sensitivityLabels: Record<NonNullable<AccessScopeFieldPolicyItem['sensitivity']>, string> = {
    internal: t('access_scopes.fieldPolicies.sensitivity.internal', 'Internal'),
    confidential: t('access_scopes.fieldPolicies.sensitivity.confidential', 'Confidential'),
    restricted: t('access_scopes.fieldPolicies.sensitivity.restricted', 'Restricted'),
  }
  const { runMutation, retryLastMutation } = useGuardedMutation<FieldPolicyMutationContext>({ contextId: CONTEXT_ID })
  const [items, setItems] = React.useState<AccessScopeFieldPolicyItem[]>([])
  const [warnings, setWarnings] = React.useState<AccessScopeFieldPolicyWarningsResponse | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [editingKey, setEditingKey] = React.useState<{ entityId: string; field: string } | null>(null)
  const [isSaving, setIsSaving] = React.useState(false)

  const editing = React.useMemo(
    () => (editingKey ? items.find((item) => item.entityId === editingKey.entityId && item.field === editingKey.field) ?? null : null),
    [editingKey, items],
  )

  const load = React.useCallback(async () => {
    setIsLoading(true)
    setLoadFailed(false)
    try {
      const [policies, warningResponse] = await Promise.all([
        apiCall<{ items?: AccessScopeFieldPolicyItem[] }>(FIELD_POLICIES_API),
        apiCall<AccessScopeFieldPolicyWarningsResponse>(FIELD_POLICY_WARNINGS_API).catch(() => ({ ok: false, result: null })),
      ])
      if (policies.ok) setItems(Array.isArray(policies.result?.items) ? policies.result.items : [])
      else setLoadFailed(true)
      setWarnings(warningResponse.ok && warningResponse.result ? warningResponse.result : null)
    } catch {
      setLoadFailed(true)
      setWarnings(null)
    } finally {
      setIsLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void load()
  }, [load])

  const handleSave = React.useCallback(async (item: AccessScopeFieldPolicyItem, draft: FieldPolicyDraft) => {
    const submission = buildFieldPolicySubmission(item, draft)
    if (submission.kind === 'none') {
      setEditingKey(null)
      return
    }
    setIsSaving(true)
    try {
      const body = submission.kind === 'delete'
        ? { entityId: item.entityId, field: item.field }
        : { entityId: item.entityId, field: item.field, ...submission.payload }
      const lockHeaders = submission.kind === 'delete'
        ? buildOptimisticLockHeader(item.updatedAt)
        : buildUpsertOptimisticLockHeader(item.updatedAt)
      await runMutation({
        context: { retryLastMutation },
        mutationPayload: body,
        operation: () => withScopedApiRequestHeaders(lockHeaders, () =>
          readApiResultOrThrow(FIELD_POLICIES_API, {
            method: submission.kind === 'delete' ? 'DELETE' : 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
        ),
      })
      flash(t('access_scopes.fieldPolicies.saved', 'Field policy saved.'), 'success')
      setEditingKey(null)
      await load()
    } catch (error) {
      if (!surfaceRecordConflict(error, t, { onRefresh: () => void load() })) {
        flash(readErrorMessage(error) ?? t('access_scopes.fieldPolicies.errors.save', 'Could not save the field policy.'), 'error')
      }
    } finally {
      setIsSaving(false)
    }
  }, [load, retryLastMutation, runMutation, t])

  return (
    <Page>
      <PageHeader
        title={t('access_scopes.fieldPolicies.title', 'Field access')}
        description={t('access_scopes.fieldPolicies.description', 'Make fields read-only, masked or hidden for users without an unlocking feature in the record company.')}
      />
      <PageBody>
        {isLoading ? (
          <LoadingMessage label={t('access_scopes.fieldPolicies.loading', 'Loading field policies…')} />
        ) : loadFailed ? (
          <ErrorMessage label={t('access_scopes.fieldPolicies.errors.load', 'Could not load the field policies.')} />
        ) : items.length === 0 ? (
          <EmptyState title={t('access_scopes.fieldPolicies.empty', 'No record type declares fields that can carry a policy.')} />
        ) : (
          <div className="space-y-6" data-testid="field-policies">
            <WarningsPanel warnings={warnings} />
            {groupByEntity(items).map(([entityId, fields]) => (
              <section key={entityId} className="space-y-2" data-testid={`field-policies-${entityId}`}>
                <h2 className="text-sm font-semibold">{entityId}</h2>
                <ul className="divide-y divide-border rounded-lg border border-border">
                  {fields.map((item) => {
                    const access: FieldPolicyAccessChoice = item.configured && item.defaultAccess ? item.defaultAccess : 'visible'
                    const mask = maskSummary(item)
                    return (
                      <li key={item.field} className="flex flex-wrap items-start justify-between gap-3 p-3" data-testid={`field-policy-row-${item.field}`}>
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm">{item.field}</span>
                            <StatusBadge variant={accessVariant[access]}>{accessLabels[access]}</StatusBadge>
                            {item.sensitivity ? (
                              <StatusBadge variant="neutral">{sensitivityLabels[item.sensitivity]}</StatusBadge>
                            ) : null}
                            {item.revealRequiresAction ? (
                              <StatusBadge variant="info">{t('access_scopes.fieldPolicies.requiresActionBadge', 'Reveal on demand')}</StatusBadge>
                            ) : null}
                          </div>
                          {item.derivedFrom ? (
                            <p className="text-xs text-muted-foreground">
                              {t('access_scopes.fieldPolicies.derivedFrom', 'Computed from {sources}. The strictest policy of the field and its sources applies.', { sources: item.derivedFrom.join(', ') })}
                            </p>
                          ) : null}
                          {mask ? <p className="text-xs text-muted-foreground">{t('access_scopes.fieldPolicies.maskLine', 'Mask: {mask}', { mask })}</p> : null}
                          {item.configured ? (
                            <p className="text-xs text-muted-foreground">
                              {t('access_scopes.fieldPolicies.featuresLine', 'Reveal: {reveal} — Edit: {edit}', {
                                reveal: access === 'read_only' ? '—' : [item.unlockFeatures.reveal, ...item.revealFeatures].join(', '),
                                edit: [item.unlockFeatures.edit, ...item.editFeatures].join(', '),
                              })}
                            </p>
                          ) : null}
                        </div>
                        {canManage ? (
                          <Button type="button" variant="outline" size="sm" onClick={() => setEditingKey({ entityId: item.entityId, field: item.field })} data-testid={`field-policy-edit-${item.field}`}>
                            {t('access_scopes.fieldPolicies.edit', 'Edit policy')}
                          </Button>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
        {editing ? (
          <FieldPolicyDialog
            open={editing !== null}
            onOpenChange={(open) => { if (!open) setEditingKey(null) }}
            item={editing}
            isSaving={isSaving}
            onSubmit={(draft) => void handleSave(editing, draft)}
          />
        ) : null}
      </PageBody>
    </Page>
  )
}
