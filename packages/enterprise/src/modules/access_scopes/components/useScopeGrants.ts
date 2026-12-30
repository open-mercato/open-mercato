"use client"

import * as React from 'react'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import type { ScopeGrantPayload, ScopeGrantRecord, ScopeGrantWrite } from '../lib/scopeDraft'

export const GRANTS_API = '/api/access_scopes/grants'

type GrantSubjectKind = ScopeGrantRecord['subjectKind']

type GrantMutationContext = { retryLastMutation: () => Promise<boolean> }

function grantBody(payload: ScopeGrantPayload) {
  return {
    featurePatterns: payload.featurePatterns,
    organizationIds: payload.organizationIds,
    includeDescendants: payload.includeDescendants,
    replacesGeneral: payload.replacesGeneral,
    restrictions: payload.restrictions,
  }
}

export function useScopeGrants(subjectKind: GrantSubjectKind, subjectId: string | null, contextId: string, roleId: string | null = null) {
  const [grants, setGrants] = React.useState<ScopeGrantRecord[]>([])
  const [dimensionLabels, setDimensionLabels] = React.useState<Record<string, string>>({})
  const [restrictionValueLabels, setRestrictionValueLabels] = React.useState<Record<string, Record<string, string>>>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const { runMutation, retryLastMutation } = useGuardedMutation<GrantMutationContext>({ contextId })

  const load = React.useCallback(async () => {
    if (!subjectId) {
      setGrants([])
      setDimensionLabels({})
      setRestrictionValueLabels({})
      setIsLoading(false)
      return
    }
    setIsLoading(true)
    setLoadFailed(false)
    try {
      const search = new URLSearchParams({ subjectKind, subjectId, ...(roleId ? { roleId } : {}) })
      const response = await apiCall<{
        items?: ScopeGrantRecord[]
        dimensionLabels?: Record<string, string>
        restrictionValueLabels?: Record<string, Record<string, string>>
      }>(`${GRANTS_API}?${search.toString()}`)
      if (response.ok) {
        setGrants(Array.isArray(response.result?.items) ? response.result.items : [])
        setDimensionLabels(response.result?.dimensionLabels ?? {})
        setRestrictionValueLabels(response.result?.restrictionValueLabels ?? {})
      } else {
        setLoadFailed(true)
      }
    } catch {
      setLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
  }, [roleId, subjectId, subjectKind])

  React.useEffect(() => {
    void load()
  }, [load])

  const applyWrites = React.useCallback(async (writes: readonly ScopeGrantWrite[]) => {
    if (!subjectId) return
    let appliedCount = 0
    try {
      await runMutation({
        context: { retryLastMutation },
        mutationPayload: { subjectKind, subjectId, roleId, writes: writes.map((write) => write.kind) },
        operation: async () => {
          for (const write of writes) {
            if (write.kind === 'create') {
              await readApiResultOrThrow(GRANTS_API, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ subjectKind, subjectId, ...(roleId ? { roleId } : {}), ...grantBody(write.payload) }),
              })
              appliedCount += 1
              continue
            }
            if (write.kind === 'update') {
              await withScopedApiRequestHeaders(buildOptimisticLockHeader(write.grant.updatedAt), () =>
                readApiResultOrThrow(GRANTS_API, {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ id: write.grant.id, ...grantBody(write.payload) }),
                }),
              )
              appliedCount += 1
              continue
            }
            await withScopedApiRequestHeaders(buildOptimisticLockHeader(write.grant.updatedAt), () =>
              readApiResultOrThrow(`${GRANTS_API}?id=${encodeURIComponent(write.grant.id)}`, { method: 'DELETE' }, { allowNullResult: true }),
            )
            appliedCount += 1
          }
          return true
        },
      })
    } catch (error) {
      if (appliedCount > 0) await load()
      throw error
    }
  }, [load, retryLastMutation, roleId, runMutation, subjectId, subjectKind])

  return { grants, dimensionLabels, restrictionValueLabels, isLoading, loadFailed, load, applyWrites }
}
