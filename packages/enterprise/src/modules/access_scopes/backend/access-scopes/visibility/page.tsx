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
import { buildUpsertOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import type { AccessScopeVisibilityPolicyItem } from '../../../data/validators'
import type { VisibilityPolicyDraft } from '../../../lib/visibilityForm'
import { VisibilityPolicyCard } from '../../../components/VisibilityPolicyCard'

const VISIBILITY_POLICIES_API = '/api/access_scopes/visibility-policies'
const CONTEXT_ID = 'access_scopes.visibility-policies'

type VisibilityMutationContext = { retryLastMutation: () => Promise<boolean> }

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

export default function AccessScopeVisibilityPage() {
  const t = useT()
  const { payload } = useBackendChrome()
  const canManage = hasFeature(payload?.grantedFeatures, 'access_scopes.visibility.manage')
  const { runMutation, retryLastMutation } = useGuardedMutation<VisibilityMutationContext>({ contextId: CONTEXT_ID })
  const [items, setItems] = React.useState<AccessScopeVisibilityPolicyItem[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [savingEntityId, setSavingEntityId] = React.useState<string | null>(null)

  const load = React.useCallback(async (entityId?: string) => {
    if (!entityId) setIsLoading(true)
    setLoadFailed(false)
    try {
      const response = await apiCall<{ items?: AccessScopeVisibilityPolicyItem[] }>(VISIBILITY_POLICIES_API)
      if (response.ok) {
        const refreshed = Array.isArray(response.result?.items) ? response.result.items : []
        setItems((current) => entityId
          ? current.map((item) => item.entityId === entityId ? refreshed.find((next) => next.entityId === entityId) ?? item : item)
          : refreshed)
      } else if (!entityId) setLoadFailed(true)
      else flash(t('access_scopes.visibility.errors.load', 'Could not load the visibility policies.'), 'error')
    } catch {
      if (!entityId) setLoadFailed(true)
      else flash(t('access_scopes.visibility.errors.load', 'Could not load the visibility policies.'), 'error')
    } finally {
      setIsLoading(false)
    }
  }, [t])

  React.useEffect(() => {
    void load()
  }, [load])

  const handleSave = React.useCallback(async (item: AccessScopeVisibilityPolicyItem, draft: VisibilityPolicyDraft) => {
    setSavingEntityId(item.entityId)
    try {
      await runMutation({
        context: { retryLastMutation },
        mutationPayload: { entityId: item.entityId, readPreset: draft.readPreset, writePreset: draft.writePreset },
        operation: () => withScopedApiRequestHeaders(buildUpsertOptimisticLockHeader(item.updatedAt), () =>
          readApiResultOrThrow(VISIBILITY_POLICIES_API, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ entityId: item.entityId, readPreset: draft.readPreset, writePreset: draft.writePreset }),
          }),
        ),
      })
      flash(t('access_scopes.visibility.saved', 'Visibility policy saved.'), 'success')
      await load(item.entityId)
    } catch (error) {
      if (!surfaceRecordConflict(error, t, { onRefresh: () => void load(item.entityId) })) {
        flash(readErrorMessage(error) ?? t('access_scopes.visibility.errors.save', 'Could not save the visibility policy.'), 'error')
      }
    } finally {
      setSavingEntityId(null)
    }
  }, [load, retryLastMutation, runMutation, t])

  return (
    <Page>
      <PageHeader
        title={t('access_scopes.visibility.title', 'Record visibility')}
        description={t('access_scopes.visibility.description', 'Choose who can view and change records of each type: everyone with access, or only the owner plus their team or subordinates.')}
      />
      <PageBody>
        {isLoading ? (
          <LoadingMessage label={t('access_scopes.visibility.loading', 'Loading visibility policies…')} />
        ) : loadFailed ? (
          <ErrorMessage label={t('access_scopes.visibility.errors.load', 'Could not load the visibility policies.')} />
        ) : items.length === 0 ? (
          <EmptyState title={t('access_scopes.visibility.empty', 'No record type supports relationship rules.')} />
        ) : (
          <div className="space-y-4" data-testid="visibility-policies">
            {items.map((item) => (
              <VisibilityPolicyCard
                key={item.entityId}
                item={item}
                canManage={canManage}
                isSaving={savingEntityId !== null}
                onSave={(target, draft) => void handleSave(target, draft)}
              />
            ))}
          </div>
        )}
      </PageBody>
    </Page>
  )
}
