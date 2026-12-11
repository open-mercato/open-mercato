"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { LimitScopeEditor } from '../../../components/LimitScopeEditor'
import { useScopeAccess } from '../../../components/useScopeAccess'
import { useScopeSubjects } from '../../../components/useScopeSubjects'

type RoleLimitScopeWidgetProps = {
  context?: { recordId?: string | null }
}

export default function RoleLimitScopeWidget({ context }: RoleLimitScopeWidgetProps) {
  const t = useT()
  const { canView, canManage } = useScopeAccess()
  const roleId = typeof context?.recordId === 'string' && context.recordId.length ? context.recordId : null
  const { items, isLoading, loadFailed } = useScopeSubjects({ roleId }, canView && Boolean(roleId))

  if (!canView || !roleId) return null
  if (isLoading) return <LoadingMessage label={t('access_scopes.limitScope.loading', 'Loading scope…')} />
  if (loadFailed) return <ErrorMessage label={t('access_scopes.limitScope.errors.load', 'Could not load the scope.')} />
  const role = items[0]
  if (!role) return null

  return (
    <div data-testid="access-scopes-role-limit-scope">
      <LimitScopeEditor
        subjectKind="role"
        subjectId={role.id}
        title={t('access_scopes.limitScope.roleDefaultTitle', 'Default scope of this role')}
        viewFeatures={role.viewFeatures}
        canManage={canManage}
      />
    </div>
  )
}
