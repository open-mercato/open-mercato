"use client"

import * as React from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { isRecord } from '@open-mercato/shared/lib/utils'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractRecordLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'

type RuleListRecord = { id: string; updatedAt: string }
type RuleMutation = { action: 'delete' } | { action: 'setEnabled'; enabled: boolean }

export function useRuleListMutation(kind: 'rules' | 'sets', scopeVersion: number, canManage: boolean) {
  const t = useT()
  const queryClient = useQueryClient()
  const isSet = kind === 'sets'
  // Delete confirmations and guarded retries can outlive the permission that opened them.
  const managementAllowed = React.useRef(canManage)
  React.useLayoutEffect(() => {
    managementAllowed.current = canManage
    return () => { managementAllowed.current = false }
  }, [canManage])
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: isSet ? 'business_rules.ruleSet' : 'business_rules.rule',
  })
  return React.useCallback(async (record: RuleListRecord, change: RuleMutation) => {
    const isCurrent = () => managementAllowed.current && scopeVersion === getCurrentOrganizationScopeVersion()
    if (!isCurrent()) return
    const { id, updatedAt } = record
    const isDelete = change.action === 'delete'
    const payload = change.action === 'setEnabled' ? { id, enabled: change.enabled } : { id }
    const url = '/api/business_rules/' + kind + (isDelete ? '?id=' + encodeURIComponent(id) : '')
    const refresh = () => queryClient.invalidateQueries({ queryKey: ['business-rules'] })
    const success = isSet
      ? (isDelete ? t('business_rules.sets.messages.deleted') : t('business_rules.sets.messages.updated'))
      : (isDelete ? t('business_rules.messages.deleted') : t('business_rules.messages.updated'))
    const failure = isSet
      ? (isDelete ? t('business_rules.sets.messages.deleteFailed') : t('business_rules.sets.messages.updateFailed'))
      : (isDelete ? t('business_rules.messages.deleteFailed') : t('business_rules.messages.updateFailed'))
    try {
      await runMutation({
        context: { recordId: id, entityId: isSet ? 'business_rules:rule_set' : 'business_rules:business_rule', retryLastMutation },
        headerMode: 'request-local',
        mutationPayload: payload,
        isCurrent,
        operation: (headers) => apiCallOrThrow(url, {
          method: isDelete ? 'DELETE' : 'PUT',
          headers: { 'Content-Type': 'application/json', ...headers, ...buildOptimisticLockHeader(updatedAt) },
          body: isDelete ? undefined : JSON.stringify(payload),
        }, { errorMessage: failure }),
        onSuccess: async () => {
          flash(success, 'success')
          await refresh()
        },
      })
    } catch (error) {
      // The guard already routed record locks to the registered merge handler.
      if (!isCurrent() || extractRecordLockConflict(error)) return
      if (surfaceRecordConflict(error, t, { onRefresh: refresh })) return
      // apiCallOrThrow copies the localized validation field onto the error itself.
      // Never display an exception message, raw response or server failure.
      const validation = !isDelete && isRecord(error) && error.status === 400 && typeof error.error === 'string'
        ? error.error.trim()
        : ''
      flash(validation || failure, 'error')
    }
  }, [scopeVersion, isSet, kind, queryClient, retryLastMutation, runMutation, t])
}
