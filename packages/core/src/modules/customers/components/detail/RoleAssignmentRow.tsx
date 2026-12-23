'use client'

import * as React from 'react'
import { Mail, Phone, X } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { LookupSelect, type LookupSelectItem } from '@open-mercato/ui/backend/inputs/LookupSelect'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Avatar } from '@open-mercato/ui/primitives/avatar'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome, useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { fetchAssignableStaffMembers } from '@open-mercato/core/modules/customers/lib/assignableStaff'
import { isStaleRoleMutationError, resolveRoleMutationErrorMessage } from './roleMutationError'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('customers')

export interface RoleAssignment {
  id: string
  roleType: string
  userId: string
  userName?: string | null
  userEmail?: string | null
  userPhone?: string | null
  createdAt?: string
  updatedAt?: string
}

interface RoleAssignmentRowProps {
  role: RoleAssignment
  roleTypeLabel: string
  runMutationWithContext: <T,>(
    operation: () => Promise<T>,
    mutationPayload?: Record<string, unknown>,
  ) => Promise<T>
  entityType: 'company' | 'person'
  entityId: string
  onRemoved: () => void
  onUpdated: () => void
  /** Opens the shared assignment dialog in reassign mode; without it the row falls back to its inline lookup. */
  onChangeUser?: () => void
  readOnly?: boolean
}

function formatAssignedAt(value: string | undefined, t: ReturnType<typeof useT>): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const diffMs = Date.now() - date.getTime()
  const diffDays = Math.floor(diffMs / 86_400_000)
  if (diffDays <= 0) return t('customers.roles.assignedToday', 'Assigned today')
  if (diffDays === 1) return t('customers.roles.assignedYesterday', 'Assigned yesterday')
  return t('customers.roles.assignedDaysAgo', 'Assigned {{count}} days ago', { count: diffDays })
}

export function RoleAssignmentRow({
  role,
  roleTypeLabel,
  runMutationWithContext,
  entityType,
  entityId,
  onRemoved,
  onUpdated,
  onChangeUser,
  readOnly = false,
}: RoleAssignmentRowProps) {
  const t = useT()
  const activeOrgId = useCurrentOrganization()?.id ?? null
  const { payload, isReady: isChromeReady = true } = useBackendChrome()
  const canManageRoles = !readOnly && isChromeReady && hasFeature(payload?.grantedFeatures ?? [], 'customers.roles.manage')
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [removing, setRemoving] = React.useState(false)
  const [changingUser, setChangingUser] = React.useState(false)

  const searchUsers = React.useCallback(async (query: string): Promise<LookupSelectItem[]> => {
    try {
      const members = await fetchAssignableStaffMembers(query, { pageSize: 20, activeOrgId })
      return members.map((member) => ({
        id: member.userId,
        title: member.displayName,
        subtitle: member.displayName && member.email ? member.email : null,
      }))
    } catch (error) {
      logger.error('customers.roles.searchUsers failed', { err: error })
      return []
    }
  }, [activeOrgId])

  const handleUserChange = React.useCallback(async (userId: string | null) => {
    if (!userId || userId === role.userId) return
    const basePath = entityType === 'company' ? 'companies' : 'people'
    const fallbackMessage = t('customers.roles.updateFailed', 'Failed to update role assignment.')
    try {
      await runMutationWithContext(
        () =>
          withScopedApiRequestHeaders(
            buildOptimisticLockHeader(role.updatedAt),
            () =>
              apiCallOrThrow(`/api/customers/${basePath}/${entityId}/roles?roleId=${role.id}`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ userId }),
              }),
          ),
        { roleId: role.id, userId },
      )
      setChangingUser(false)
      onUpdated()
    } catch (error) {
      logger.error('customers.roles.update failed', { err: error })
      setChangingUser(false)
      if (surfaceRecordConflict(error, t, { onRefresh: onUpdated })) {
        onUpdated()
        return
      }
      flash(resolveRoleMutationErrorMessage(error, fallbackMessage, t), 'error')
      if (isStaleRoleMutationError(error)) {
        onUpdated()
      }
    }
  }, [entityId, entityType, onUpdated, role.id, role.updatedAt, role.userId, runMutationWithContext, t])

  const handleRemove = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('customers.roles.removeConfirm', 'Remove this role assignment?'),
      variant: 'default',
    })
    if (!confirmed) return

    setRemoving(true)
    const basePath = entityType === 'company' ? 'companies' : 'people'
    const fallbackMessage = t('customers.roles.removeFailed', 'Failed to remove role assignment.')
    try {
      await runMutationWithContext(
        () =>
          // optimistic-lock-exempt: role assignment add/remove
          apiCallOrThrow(`/api/customers/${basePath}/${entityId}/roles?roleId=${role.id}`, {
            method: 'DELETE',
          }),
        { roleId: role.id },
      )
      onRemoved()
    } catch (error) {
      logger.error('customers.roles.remove failed', { err: error })
      flash(resolveRoleMutationErrorMessage(error, fallbackMessage, t), 'error')
      if (isStaleRoleMutationError(error)) {
        onRemoved()
      }
    } finally {
      setRemoving(false)
    }
  }, [confirm, entityId, entityType, onRemoved, role.id, runMutationWithContext, t])

  const currentUserOptions = React.useMemo<LookupSelectItem[]>(
    () =>
      role.userId
        ? [{
            id: role.userId,
            title: role.userName ?? role.userEmail ?? role.userId,
            subtitle: role.userName && role.userEmail ? role.userEmail : null,
          }]
        : [],
    [role.userEmail, role.userId, role.userName],
  )

  const userLabel = React.useMemo(() => {
    return role.userName ?? role.userEmail ?? '?'
  }, [role.userEmail, role.userName])

  const displayName = role.userName ?? role.userEmail ?? role.userId
  const assignedLabel = formatAssignedAt(role.createdAt, t)

  return (
    <>
      {ConfirmDialogElement}
      <div className="flex h-full min-w-0 flex-col overflow-hidden rounded-xl border bg-card p-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <Badge variant="outline" className="h-auto min-h-6 max-w-full break-words rounded-full px-2 py-0 text-left text-xs font-semibold">
            {roleTypeLabel}
          </Badge>
          {canManageRoles ? (
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleRemove}
              disabled={removing}
              aria-label={t('customers.roles.remove', 'Remove role')}
            >
              <X className="size-4" />
            </IconButton>
          ) : null}
        </div>

        <div className="mt-4 flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start">
          <Avatar label={userLabel} size="lg" variant="monochrome" />
          <div className="min-w-0 flex-1">
            <div className="break-all text-sm font-semibold leading-5 text-foreground">{displayName}</div>
            {role.userEmail ? (
              <div className="mt-1 break-all text-xs text-muted-foreground">{role.userEmail}</div>
            ) : null}
            {assignedLabel ? (
              <div className="mt-2 text-overline uppercase tracking-[0.08em] text-muted-foreground">
                {assignedLabel}
              </div>
            ) : null}
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {role.userEmail ? (
            <IconButton asChild variant="outline" size="sm" className="shrink-0">
              <a href={`mailto:${role.userEmail}`} aria-label={t('customers.roles.email', 'Send email')}>
                <Mail className="size-4" />
              </a>
            </IconButton>
          ) : (
            <IconButton
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              disabled
              aria-label={t('customers.roles.emailUnavailable', 'Email unavailable')}
            >
              <Mail className="size-4" />
            </IconButton>
          )}
          {role.userPhone ? (
            <IconButton asChild variant="outline" size="sm" className="shrink-0">
              <a href={`tel:${role.userPhone}`} aria-label={t('customers.roles.call', 'Call')}>
                <Phone className="size-4" />
              </a>
            </IconButton>
          ) : (
            <IconButton
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              disabled
              aria-label={t('customers.roles.phoneUnavailable', 'Phone unavailable')}
            >
              <Phone className="size-4" />
            </IconButton>
          )}
          {canManageRoles ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto w-full justify-start px-2 py-1 text-xs sm:ml-auto sm:w-auto"
              onClick={() => {
                if (onChangeUser) {
                  onChangeUser()
                  return
                }
                setChangingUser((current) => !current)
              }}
            >
              {t('customers.roles.changeUser', 'Change user')}
            </Button>
          ) : null}
        </div>

        {canManageRoles && changingUser && !onChangeUser ? (
          <div className="mt-4 border-t pt-4">
            <LookupSelect
              defaultOpen
              value={role.userId}
              onChange={async (userId) => {
                await handleUserChange(userId)
              }}
              fetchItems={searchUsers}
              options={currentUserOptions}
              placeholder={t('customers.roles.searchPlaceholder', 'Search team member...')}
            />
          </div>
        ) : null}
      </div>
    </>
  )
}
