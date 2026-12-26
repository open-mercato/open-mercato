"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { LimitScopeEditor } from '../../../components/LimitScopeEditor'
import { UserScopedGrantsEditor } from '../../../components/UserScopedGrantsEditor'
import { useScopeAccess } from '../../../components/useScopeAccess'
import { useScopeSubjects } from '../../../components/useScopeSubjects'

type UserLimitScopeWidgetProps = {
  context?: { recordId?: string | null }
}

export default function UserLimitScopeWidget({ context }: UserLimitScopeWidgetProps) {
  const t = useT()
  const { canView, canManage } = useScopeAccess()
  const userId = typeof context?.recordId === 'string' && context.recordId.length ? context.recordId : null
  const { items, hasUserAcl, isLoading, loadFailed } = useScopeSubjects({ userId }, canView && Boolean(userId))

  if (!canView || !userId) return null
  if (isLoading) return <LoadingMessage label={t('access_scopes.limitScope.loading', 'Loading scope…')} />
  if (loadFailed) return <ErrorMessage label={t('access_scopes.limitScope.errors.load', 'Could not load the scope.')} />

  return (
    <div className="space-y-3" data-testid="access-scopes-user-limit-scope">
      {hasUserAcl ? (
        <Alert status="warning">
          <AlertDescription>
            {t('access_scopes.limitScope.userAcl', 'This user has custom permissions, so role scopes do not apply. Only user scoped grants are used.')}
          </AlertDescription>
        </Alert>
      ) : null}
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('access_scopes.limitScope.noRoles', 'This user has no roles to limit.')}</p>
      ) : null}
      {items.map((item) => (
        <LimitScopeEditor
          key={item.roleId}
          subjectKind="role_assignment"
          subjectId={userId}
          roleId={item.roleId}
          title={t('access_scopes.limitScope.roleTitle', 'Limit scope: {role}', { role: item.roleName })}
          viewFeatures={item.viewFeatures}
          canManage={canManage}
        />
      ))}
      <UserScopedGrantsEditor userId={userId} canManage={canManage} />
    </div>
  )
}
