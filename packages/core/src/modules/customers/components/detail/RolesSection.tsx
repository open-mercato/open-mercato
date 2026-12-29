'use client'

import * as React from 'react'
import Link from 'next/link'
import { Plus, Settings, UserCheck } from 'lucide-react'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { Button } from '@open-mercato/ui/primitives/button'
import { hasFeature } from '@open-mercato/shared/security/features'
import type { DictionaryEntryOption } from '@open-mercato/core/modules/dictionaries/lib/clientEntries'
import { CUSTOMER_ROLE_TYPE_ROUTE_KIND, PERSON_COMPANY_ROLE_ROUTE_KIND } from '../../lib/customerRoleTypes'
import { getCustomerDictionaryManageHref } from '../../lib/dictionaries'
import { RoleAssignmentRow, type RoleAssignment } from './RoleAssignmentRow'
import { AssignRoleDialog } from './AssignRoleDialog'
import { isStaleRoleMutationError, resolveRoleMutationErrorMessage } from './roleMutationError'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('customers')

function reportRoleError(error: unknown, code: string) {
  try {
    reportTelemetryError(error, { module: 'customers', code })
  } catch (reportingError) {
    logger.warn('Failed to report role error', { err: reportingError })
  }
}

interface RolesSectionProps {
  entityType: 'company' | 'person'
  entityId: string
  entityName?: string | null
  readOnly?: boolean
}

type GuardedMutationRunner = <T,>(
  operation: () => Promise<T>,
  mutationPayload?: Record<string, unknown>,
) => Promise<T>

async function readRosterPage(signal: AbortSignal, search?: string) {
  const params = new URLSearchParams({ page: '1', pageSize: '100' })
  if (search) params.set('search', search)
  const { ok, result } = await apiCall<{
    items?: Array<{ userId: string; displayName?: string | null }>
    total?: number
  }>(`/api/staff/team-members/assignable?${params}`, {
    headers: { 'x-om-forbidden-redirect': '0' },
    signal,
  })
  if (!ok || !Array.isArray(result?.items)) return null
  return { items: result.items, total: result.total ?? result.items.length }
}

async function resolveRosterNames(roles: RoleAssignment[], signal: AbortSignal) {
  const names = new Map<string, string>()
  const roster = await readRosterPage(signal)
  if (!roster || signal.aborted) return names
  for (const member of roster.items) {
    const name = member.displayName?.trim()
    if (name) names.set(member.userId, name)
  }
  if (roster.items.length >= roster.total) return names

  const unresolvedEmails = new Map<string, string>()
  for (const role of roles) {
    const email = role.userEmail?.trim()
    if (email && !names.has(role.userId)) unresolvedEmails.set(role.userId, email)
  }
  await Promise.allSettled(Array.from(unresolvedEmails, async ([userId, email]) => {
    const matches = await readRosterPage(signal, email)
    const name = matches?.items.find((member) => member.userId === userId)?.displayName?.trim()
    if (name) names.set(userId, name)
  }))
  return names
}

async function loadRoleTypeOptions(routeKind: string): Promise<DictionaryEntryOption[]> {
  const payload = await readApiResultOrThrow<{ items?: Array<Record<string, unknown>> }>(
    `/api/customers/dictionaries/${routeKind}`,
  )
  return (Array.isArray(payload?.items) ? payload.items : [])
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
}

export function RolesSection(props: RolesSectionProps) {
  const { payload, isReady: isChromeReady = true } = useBackendChrome()
  const staffEnabled = useModuleEnabled('staff')
  const features = payload?.grantedFeatures ?? []
  if (!isChromeReady || !hasFeature(features, 'customers.roles.view')) return null

  return (
    <RolesSectionContent
      {...props}
      canReadRoleTypes={hasFeature(features, 'customers.people.view')}
      canManageRoleTypes={hasFeature(features, 'customers.settings.manage')}
      canManageRoles={!props.readOnly && hasFeature(features, 'customers.roles.manage')}
      canReadRoster={staffEnabled !== false && (hasFeature(features, 'customers.roles.manage') || hasFeature(features, 'customers.activities.manage'))}
      organizationId={payload?.currentOrganization?.id ?? null}
    />
  )
}

function RolesSectionContent({
  entityType,
  entityId,
  entityName,
  canReadRoleTypes,
  canManageRoleTypes,
  canManageRoles,
  canReadRoster,
  organizationId,
}: RolesSectionProps & {
  canReadRoleTypes: boolean
  canManageRoleTypes: boolean
  canManageRoles: boolean
  canReadRoster: boolean
  organizationId: string | null
}) {
  const t = useT()
  const [roles, setRoles] = React.useState<RoleAssignment[]>([])
  const [roster, setRoster] = React.useState<{ scope: string; names: Map<string, string> } | null>(null)
  const [roleTypes, setRoleTypes] = React.useState<DictionaryEntryOption[]>([])
  const [roleTypesLoaded, setRoleTypesLoaded] = React.useState(false)
  const [legacyRoleTypes, setLegacyRoleTypes] = React.useState<DictionaryEntryOption[]>([])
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
  const rosterScope = `${organizationId ?? ''}/${entityType}/${entityId}`
  const rosterNames = canReadRoster && roster?.scope === rosterScope ? roster.names : null
  const displayRoles = React.useMemo(() => {
    if (!rosterNames?.size) return roles
    return roles.map((role) => {
      const name = rosterNames.get(role.userId)
      return name ? { ...role, userName: name } : role
    })
  }, [roles, rosterNames])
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
    rolesRequest.current?.abort()
    const controller = new AbortController()
    rolesRequest.current = controller
    try {
      const data = await readApiResultOrThrow<{ items?: RoleAssignment[] }>(
        `/api/customers/${basePath}/${entityId}/roles`,
      )
      if (controller.signal.aborted) return
      const assignments = Array.isArray(data?.items) ? data.items : []
      setRoles(assignments)
      if (canReadRoster && assignments.length > 0) {
        void resolveRosterNames(assignments, controller.signal).then((names) => {
          if (!controller.signal.aborted) setRoster({ scope: rosterScope, names })
        }).catch((error) => {
          if (!controller.signal.aborted) reportRoleError(error, 'customers.role_roster_failed')
        })
      }
    } catch (error) {
      if (controller.signal.aborted) return
      logger.error('customers.roles.load failed', { err: error })
      flash(t('customers.roles.loadFailed', 'Failed to load role assignments.'), 'error')
      setRoles([])
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }, [basePath, canReadRoster, entityId, rosterScope, t])

  React.useEffect(() => {
    void loadRoles()
    return () => rolesRequest.current?.abort()
  }, [loadRoles])

  React.useEffect(() => {
    if (!canReadRoleTypes) {
      setRoleTypes([])
      return
    }

    let active = true

    loadRoleTypeOptions(CUSTOMER_ROLE_TYPE_ROUTE_KIND)
      .then((entries) => {
        if (active) setRoleTypes(entries)
      })
      .catch((error) => {
        if (!active) return
        logger.error('customers.roles.roleTypes failed', { err: error })
        setRoleTypes([])
      })
      .finally(() => {
        if (active) setRoleTypesLoaded(true)
      })

    return () => {
      active = false
    }
  }, [canReadRoleTypes])

  // Assignments made before staff role types had their own dictionary store a contact role value.
  const hasLegacyAssignment = roleTypesLoaded
    && roles.some((role) => !roleTypes.some((roleType) => roleType.value === role.roleType))

  React.useEffect(() => {
    if (!canReadRoleTypes || !hasLegacyAssignment) return
    let active = true
    loadRoleTypeOptions(PERSON_COMPANY_ROLE_ROUTE_KIND)
      .then((entries) => {
        if (active) setLegacyRoleTypes(entries)
      })
      .catch((error) => {
        if (active) logger.error('customers.roles.legacyRoleTypes failed', { err: error })
      })
    return () => {
      active = false
    }
  }, [canReadRoleTypes, hasLegacyAssignment])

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
      reportRoleError(error, 'customers.role_assign_failed')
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
    const expectedUpdatedAt = editingAssignment?.id === assignmentId ? editingAssignment.updatedAt : undefined
    try {
      await runMutationWithContext(
        () =>
          withScopedApiRequestHeaders(
            buildOptimisticLockHeader(expectedUpdatedAt),
            () =>
              apiCallOrThrow(`/api/customers/${basePath}/${entityId}/roles?roleId=${assignmentId}`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ userId }),
              }),
          ),
        { roleId: assignmentId, userId },
      )
    } catch (error) {
      logger.error('customers.roles.update failed', { err: error })
      reportRoleError(error, 'customers.role_reassign_failed')
      if (surfaceRecordConflict(error, t, { onRefresh: () => { void loadRoles() } })) {
        await loadRoles()
        return
      }
      flash(resolveRoleMutationErrorMessage(error, fallbackMessage, t), 'error')
      if (isStaleRoleMutationError(error)) {
        await loadRoles()
        return
      }
      throw error
    }
    flash(t('customers.roles.reassigned', 'Assignee changed'), 'success')
    await loadRoles()
  }, [basePath, editingAssignment, entityId, loadRoles, runMutationWithContext, t])

  const getRoleTypeLabel = React.useCallback(
    (value: string) =>
      [...roleTypes, ...legacyRoleTypes].find((roleType) => roleType.value === value)?.label ?? value,
    [legacyRoleTypes, roleTypes],
  )

  const cards = React.useMemo(() => {
    const roleByType = new Map(displayRoles.map((role) => [role.roleType, role]))
    const configuredCards = roleTypes.map((roleType) => ({
      roleType: roleType.value,
      roleTypeLabel: roleType.label,
      role: roleByType.get(roleType.value) ?? null,
    }))
    const configuredRoleTypes = new Set(roleTypes.map((roleType) => roleType.value))
    const extraAssignedCards = displayRoles
      .filter((role) => !configuredRoleTypes.has(role.roleType))
      .map((role) => ({
        roleType: role.roleType,
        roleTypeLabel: getRoleTypeLabel(role.roleType),
        role,
      }))

    return [...configuredCards, ...extraAssignedCards]
  }, [displayRoles, getRoleTypeLabel, roleTypes])

  const displayEditingAssignment = editingAssignment && (
    displayRoles.find(
      (role) =>
        role.id === editingAssignment.id
        && role.userId === editingAssignment.userId
        && (role.updatedAt ?? null) === (editingAssignment.updatedAt ?? null),
    )
    ?? editingAssignment
  )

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
    <div ref={sectionRef} className="min-w-0 space-y-4">
      <div className="min-w-0 space-y-1">
        <div className="min-w-0 wrap-anywhere text-sm font-semibold">{groupTitle}</div>
        <p className="min-w-0 break-words text-xs text-muted-foreground">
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
                  readOnly={!canManageRoles}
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
                  {canManageRoles
                    ? t('customers.roles.emptyState', 'No roles assigned yet. Click below to assign a person.')
                    : t('customers.roles.emptySlot', 'Not assigned')}
                </p>
                {canManageRoles ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-4 self-start"
                    onClick={() => openDialog(entry.roleType)}
                  >
                    {t('customers.roles.choosePerson', 'Choose person')}
                  </Button>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : hasConfiguredRoleTypes ? (
        <EmptyState
          size="sm"
          icon={<UserCheck className="h-8 w-8" aria-hidden="true" />}
          title={canManageRoles
            ? t('customers.roles.emptyState', 'No roles assigned yet. Click below to assign a person.')
            : t('customers.roles.emptySlot', 'Not assigned')}
          actions={canManageRoles ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openDialog(null)}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {t('customers.roles.choosePerson', 'Choose person')}
            </Button>
          ) : undefined}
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
          actions={canManageRoleTypes ? (
            <Button asChild type="button" variant="outline" size="sm">
              <Link href={getCustomerDictionaryManageHref(CUSTOMER_ROLE_TYPE_ROUTE_KIND)}>
                {t('customers.roles.configureRoleTypes', 'Configure role types')}
              </Link>
            </Button>
          ) : undefined}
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
      ) : canManageRoleTypes && cards.length > 0 ? (
        <Button asChild type="button" variant="ghost" size="sm">
          <Link href={getCustomerDictionaryManageHref(CUSTOMER_ROLE_TYPE_ROUTE_KIND)}>
            {t('customers.roles.configureRoleTypes', 'Configure role types')}
          </Link>
        </Button>
      ) : null}

      <AssignRoleDialog
        open={canManageRoles && dialogOpen}
        onClose={() => {
          setDialogOpen(false)
          setInitialRoleType(null)
          setEditingAssignment(null)
        }}
        onAssign={handleDialogAssign}
        onReassign={handleDialogReassign}
        editingAssignment={displayEditingAssignment}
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
