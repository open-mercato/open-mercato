'use client'

import * as React from 'react'
import Link from 'next/link'
import { Plus, Settings, UserCheck } from 'lucide-react'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { Button } from '@open-mercato/ui/primitives/button'
import { hasFeature } from '@open-mercato/shared/security/features'
import type { DictionaryEntryOption } from '@open-mercato/core/modules/dictionaries/lib/clientEntries'
import { RoleAssignmentRow, type RoleAssignment } from './RoleAssignmentRow'
import { AssignRoleDialog } from './AssignRoleDialog'
import { isStaleRoleMutationError, resolveRoleMutationErrorMessage } from './roleMutationError'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('customers')

function reportRoleMutationError(error: unknown, code: string) {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'customers', code })
  } catch (reportingError) {
    logger.warn('Failed to report role mutation error', { err: reportingError })
  }
}

interface RolesSectionProps {
  entityType: 'company' | 'person'
  entityId: string
  entityName?: string | null
}

type GuardedMutationRunner = <T,>(
  operation: () => Promise<T>,
  mutationPayload?: Record<string, unknown>,
) => Promise<T>

export function RolesSection(props: RolesSectionProps) {
  const { payload } = useBackendChrome()
  const features = payload?.grantedFeatures ?? []
  if (!hasFeature(features, 'customers.roles.view')) return null

  return (
    <RolesSectionContent
      {...props}
      canManageRoles={hasFeature(features, 'customers.roles.manage')}
      canReadRoleTypes={hasFeature(features, 'customers.people.view')}
      canManageRoleTypes={hasFeature(features, 'customers.settings.manage')}
    />
  )
}

function RolesSectionContent({
  entityType,
  entityId,
  entityName,
  canReadRoleTypes,
  canManageRoles,
  canManageRoleTypes,
}: RolesSectionProps & { canManageRoles: boolean; canReadRoleTypes: boolean; canManageRoleTypes: boolean }) {
  const t = useT()
  const [roles, setRoles] = React.useState<RoleAssignment[]>([])
  const [roleTypes, setRoleTypes] = React.useState<DictionaryEntryOption[]>([])
  const [loading, setLoading] = React.useState(true)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [initialRoleType, setInitialRoleType] = React.useState<string | null>(null)
  const [editingAssignment, setEditingAssignment] = React.useState<RoleAssignment | null>(null)
  const rolesRequest = React.useRef<AbortController | null>(null)
  const sectionRef = React.useRef<HTMLDivElement>(null)
  const lastDialogTriggerRef = React.useRef<HTMLElement | null>(null)
  const lastDialogRoleTypeRef = React.useRef<string | null>(null)
  const hasConfiguredRoleTypes = roleTypes.length > 0

  const basePath = entityType === 'company' ? 'companies' : 'people'
  const resourceKind = entityType === 'company' ? 'customers.company' : 'customers.person'
  const mutationContextId = React.useMemo(
    () => `customer-roles:${entityType}:${entityId}`,
    [entityId, entityType],
  )
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    entityType: 'company' | 'person'
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const mutationContext = React.useMemo(
    () => ({
      formId: mutationContextId,
      resourceKind,
      resourceId: entityId,
      entityType,
      retryLastMutation,
    }),
    [entityId, entityType, mutationContextId, resourceKind, retryLastMutation],
  )
  const runMutationWithContext = React.useCallback<GuardedMutationRunner>(
    async <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>) => {
      return runMutation({
        operation,
        mutationPayload,
        context: mutationContext,
      })
    },
    [mutationContext, runMutation],
  )

  const loadRoles = React.useCallback(async () => {
    try {
      const data = await readApiResultOrThrow<{ items?: RoleAssignment[] }>(
        `/api/customers/${basePath}/${entityId}/roles`,
      )
      setRoles(Array.isArray(data?.items) ? data.items : [])
    } catch (error) {
      logger.error('customers.roles.load failed', { err: error })
      flash(t('customers.roles.loadFailed', 'Failed to load role assignments.'), 'error')
      setRoles([])
    }
    setLoading(false)
  }, [basePath, entityId, t])

  React.useEffect(() => {
    loadRoles()
  }, [loadRoles])

  React.useEffect(() => {
    if (!canReadRoleTypes) {
      setRoleTypes([])
      return
    }

    let active = true

    readApiResultOrThrow<{ items?: Array<Record<string, unknown>> }>(
      '/api/customers/dictionaries/person-company-roles',
    )
      .then((payload) => {
        if (!active) return
        const entries = (Array.isArray(payload?.items) ? payload.items : [])
          .map((item) => {
            const id = typeof item.id === 'string' ? item.id : null
            const value = typeof item.value === 'string' ? item.value.trim() : ''
            if (!id || value.length === 0) return null
            return {
              id,
              value,
              label:
                typeof item.label === 'string' && item.label.trim().length > 0
                  ? item.label.trim()
                  : value,
              color: typeof item.color === 'string' ? item.color : null,
              icon: typeof item.icon === 'string' ? item.icon : null,
            } satisfies DictionaryEntryOption
          })
          .filter((entry): entry is DictionaryEntryOption => entry !== null)

        setRoleTypes(entries)
      })
      .catch((error) => {
        if (!active) return
        logger.error('customers.roles.roleTypes failed', { err: error })
        setRoleTypes([])
      })

    return () => {
      active = false
    }
  }, [canReadRoleTypes])

  const assignedRoleTypes = React.useMemo(
    () => new Set(roles.map((role) => role.roleType)),
    [roles],
  )

  const unassignedRoleTypes = React.useMemo(
    () => roleTypes.filter((roleType) => !assignedRoleTypes.has(roleType.value)),
    [assignedRoleTypes, roleTypes],
  )

  const handleDialogAssign = React.useCallback(async (roleType: string, userId: string) => {
    const fallbackMessage = t('customers.roles.assignError', 'Failed to assign role')
    try {
      await runMutationWithContext(
        () =>
          apiCallOrThrow(`/api/customers/${basePath}/${entityId}/roles`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ roleType, userId }),
          }),
        { roleType, userId },
      )
    } catch (error) {
      logger.error('customers.roles.assign failed', { err: error })
      reportRoleMutationError(error, 'customers.role_assign_failed')
      flash(resolveRoleMutationErrorMessage(error, fallbackMessage, t), 'error')
      if (isStaleRoleMutationError(error)) {
        await loadRoles()
        return
      }
      throw error
    }
    flash(t('customers.roles.assigned', 'Role assigned'), 'success')
    await loadRoles()
  }, [basePath, entityId, loadRoles, runMutationWithContext, t])

  const handleDialogReassign = React.useCallback(async (assignmentId: string, userId: string) => {
    const fallbackMessage = t('customers.roles.updateFailed', 'Failed to update role assignment.')
    try {
      await runMutationWithContext(
        () =>
          // optimistic-lock-exempt: role assignment add/remove
          apiCallOrThrow(`/api/customers/${basePath}/${entityId}/roles?roleId=${assignmentId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ userId }),
          }),
        { roleId: assignmentId, userId },
      )
    } catch (error) {
      logger.error('customers.roles.update failed', { err: error })
      reportRoleMutationError(error, 'customers.role_reassign_failed')
      flash(resolveRoleMutationErrorMessage(error, fallbackMessage, t), 'error')
      if (isStaleRoleMutationError(error)) {
        await loadRoles()
        return
      }
      throw error
    }
    flash(t('customers.roles.reassigned', 'Assignee changed'), 'success')
    await loadRoles()
  }, [basePath, entityId, loadRoles, runMutationWithContext, t])

  const getRoleTypeLabel = React.useCallback(
    (value: string) => roleTypes.find((roleType) => roleType.value === value)?.label ?? value,
    [roleTypes],
  )

  const cards = React.useMemo(() => {
    const roleByType = new Map(roles.map((role) => [role.roleType, role]))
    const configuredCards = roleTypes.map((roleType) => ({
      roleType: roleType.value,
      roleTypeLabel: roleType.label,
      role: roleByType.get(roleType.value) ?? null,
    }))
    const configuredRoleTypes = new Set(roleTypes.map((roleType) => roleType.value))
    const extraAssignedCards = roles
      .filter((role) => !configuredRoleTypes.has(role.roleType))
      .map((role) => ({
        roleType: role.roleType,
        roleTypeLabel: getRoleTypeLabel(role.roleType),
        role,
      }))

    return [...configuredCards, ...extraAssignedCards]
  }, [getRoleTypeLabel, roleTypes, roles])

  const openDialog = React.useCallback((roleType?: string | null) => {
    if (!canManageRoles || !hasConfiguredRoleTypes) return
    lastDialogTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    lastDialogRoleTypeRef.current = roleType ?? null
    setEditingAssignment(null)
    setInitialRoleType(roleType ?? null)
    setDialogOpen(true)
  }, [canManageRoles, hasConfiguredRoleTypes])

  const openReassignDialog = React.useCallback((assignment: RoleAssignment) => {
    if (!canManageRoles) return
    lastDialogTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    lastDialogRoleTypeRef.current = assignment.roleType
    setEditingAssignment(assignment)
    setInitialRoleType(assignment.roleType)
    setDialogOpen(true)
  }, [canManageRoles])

  const restoreDialogFocus = React.useCallback((): boolean => {
    const trigger = lastDialogTriggerRef.current
    if (trigger?.isConnected) {
      trigger.focus()
      return true
    }
    const roleType = lastDialogRoleTypeRef.current
    if (roleType && sectionRef.current) {
      const card = Array.from(sectionRef.current.querySelectorAll<HTMLElement>('[data-role-card]'))
        .find((el) => el.dataset.roleCard === roleType)
      const focusable = card?.querySelector<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')
      if (focusable) {
        focusable.focus()
        return true
      }
    }
    const fallbackButton = sectionRef.current?.querySelector<HTMLElement>('button:not([disabled])')
    if (fallbackButton) {
      fallbackButton.focus()
      return true
    }
    return false
  }, [])

  if (loading) {
    return (
      <div className="py-2 text-sm text-muted-foreground">
        {t('customers.roles.loading', 'Loading roles...')}
      </div>
    )
  }

  const resolvedEntityName =
    entityName && entityName.trim().length
      ? entityName.trim()
      : entityType === 'company'
        ? t('customers.roles.defaultEntityName.company', 'this company')
        : t('customers.roles.defaultEntityName.person', 'this person')
  const groupTitle =
    entityType === 'company'
      ? t('customers.roles.groupTitle.company', 'Roles at {{name}}', { name: resolvedEntityName })
      : t('customers.roles.groupTitle.person', 'My roles with {{name}}', { name: resolvedEntityName })

  return (
    <div ref={sectionRef} className="space-y-4">
      <div className="space-y-1">
        <div className="text-sm font-semibold">{groupTitle}</div>
        <p className="text-xs text-muted-foreground">
          {entityType === 'company'
            ? t('customers.roles.subtitle.company', 'Who is responsible for this company on your side')
            : t('customers.roles.subtitle.person', 'Who owns the relationship on your side')}
        </p>
      </div>

      {cards.length > 0 ? (
        <div
          className="grid items-start gap-4"
          style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 18rem), 1fr))' }}
        >
          {cards.map((entry) => {
            const assignment = entry.role
            return assignment ? (
              <div key={assignment.id} data-role-card={entry.roleType} className="min-w-0">
                <RoleAssignmentRow
                  role={assignment}
                  roleTypeLabel={entry.roleTypeLabel}
                  runMutationWithContext={runMutationWithContext}
                  entityType={entityType}
                  entityId={entityId}
                  onRemoved={loadRoles}
                  onUpdated={loadRoles}
                  onChangeUser={canManageRoles ? () => openReassignDialog(assignment) : undefined}
                />
              </div>
            ) : (
              <div key={entry.roleType} data-role-card={entry.roleType} className="flex h-full min-w-0 flex-col rounded-xl border border-dashed bg-muted/20 p-4">
                <div className="break-words text-overline font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {entry.roleTypeLabel}
                </div>
                <div className="mt-4 text-sm font-medium text-foreground">
                  {t('customers.roles.emptySlot', 'Not assigned')}
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  {t('customers.roles.emptyState', 'No roles assigned yet. Click below to assign a person.')}
                </p>
                {canManageRoles && <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-4 self-start"
                  onClick={() => openDialog(entry.roleType)}
                >
                  {t('customers.roles.choosePerson', 'Choose person')}
                </Button>}
              </div>
            )
          })}
        </div>
      ) : hasConfiguredRoleTypes ? (
        <EmptyState
          size="sm"
          icon={<UserCheck className="h-8 w-8" aria-hidden="true" />}
          title={t('customers.roles.emptyState', 'No roles assigned yet. Click below to assign a person.')}
          actions={canManageRoles &&
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openDialog(null)}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {t('customers.roles.choosePerson', 'Choose person')}
            </Button>
          }
        />
      ) : (
        <EmptyState
          size="sm"
          icon={<Settings className="h-8 w-8" aria-hidden="true" />}
          title={t('customers.roles.noRoleTypesTitle', 'No role types configured')}
          description={t(
            'customers.roles.noRoleTypesDescription',
            'Create role types in Customers config before assigning owners here.',
          )}
          actions={canManageRoles &&
            <Button asChild type="button" variant="outline" size="sm">
              <Link href="/backend/config/customers">
                {t('customers.roles.configureRoleTypes', 'Configure role types')}
              </Link>
            </Button>
          }
        />
      )}

      {hasConfiguredRoleTypes ? (
        canManageRoles && unassignedRoleTypes.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => openDialog(null)}
          >
            <Plus className="mr-1 size-3.5" />
            {t('customers.roles.assignRole', 'Assign role')}
          </Button>
        ) : null
      ) : (
        <Button asChild type="button" variant="ghost" size="sm">
          <Link href="/backend/config/customers">
            {t('customers.roles.configureRoleTypes', 'Configure role types')}
          </Link>
        </Button>
      )}

      <AssignRoleDialog
        open={dialogOpen}
        onClose={() => {
          setDialogOpen(false)
          setInitialRoleType(null)
          setEditingAssignment(null)
        }}
        onAssign={handleDialogAssign}
        onReassign={handleDialogReassign}
        editingAssignment={editingAssignment}
        roleTypes={roleTypes}
        entityName={
          entityName && entityName.trim().length
            ? entityName
            : entityType === 'company'
              ? t('customers.roles.dialog.defaultEntity.company', 'this company')
              : t('customers.roles.dialog.defaultEntity.person', 'this person')
        }
        existingRoleTypes={assignedRoleTypes}
        existingAssignments={roles}
        initialRoleType={initialRoleType}
        canManageRoleTypes={canManageRoleTypes}
        onRestoreFocus={restoreDialogFocus}
      />
    </div>
  )
}
