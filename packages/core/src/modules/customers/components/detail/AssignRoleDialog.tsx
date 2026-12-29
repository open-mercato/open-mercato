'use client'

import * as React from 'react'
import Link from 'next/link'
import { Search, Check, CheckCheck, Settings2 } from 'lucide-react'
import { Avatar } from '@open-mercato/ui/primitives/avatar'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { StepIndicator, type StepIndicatorStep } from '@open-mercato/ui/primitives/step-indicator'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasMoreFromPage } from '@open-mercato/shared/lib/pagination/load-more'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import type { DictionaryEntryOption } from '@open-mercato/core/modules/dictionaries/lib/clientEntries'
import type { RoleAssignment } from './RoleAssignmentRow'
import { useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { fetchAssignableStaffMembersPage } from '@open-mercato/core/modules/customers/lib/assignableStaff'
import { CUSTOMER_ROLE_TYPE_ROUTE_KIND } from '../../lib/customerRoleTypes'
import { getCustomerDictionaryManageHref } from '../../lib/dictionaries'

const MANAGE_ROLE_TYPES_HREF = getCustomerDictionaryManageHref(CUSTOMER_ROLE_TYPE_ROUTE_KIND)

type StaffMember = {
  id: string
  displayName: string
  email: string | null
  teamName: string | null
}

interface AssignRoleDialogProps {
  open: boolean
  onClose: () => void
  onAssign: (roleType: string, userId: string) => Promise<void>
  /** Called instead of `onAssign` when the dialog edits `editingAssignment`. */
  onReassign?: (assignmentId: string, userId: string) => Promise<void>
  /** Existing assignment to change: the role stays fixed and the incumbent is preselected. */
  editingAssignment?: RoleAssignment | null
  roleTypes: DictionaryEntryOption[]
  entityName: string
  existingRoleTypes?: Set<string>
  existingAssignments?: RoleAssignment[]
  initialRoleType?: string | null
  canManageRoleTypes?: boolean
  onRestoreFocus?: () => boolean
}

type StepId = 1 | 2 | 3

type TeamFilter = {
  id: string
  label: string
  count: number
}

const ASSIGNABLE_STAFF_PAGE_SIZE = 24

export function AssignRoleDialog({
  open,
  onClose,
  onAssign,
  onReassign,
  editingAssignment = null,
  roleTypes,
  entityName,
  existingRoleTypes,
  existingAssignments = [],
  initialRoleType = null,
  canManageRoleTypes = false,
  onRestoreFocus,
}: AssignRoleDialogProps) {
  const t = useT()
  const activeOrgId = useCurrentOrganization()?.id ?? null
  const [step, setStep] = React.useState<StepId>(1)
  const [selectedRoleType, setSelectedRoleType] = React.useState('')
  const [pickedUser, setPickedUser] = React.useState<StaffMember | null>(null)
  const [searchQuery, setSearchQuery] = React.useState('')
  const [users, setUsers] = React.useState<StaffMember[]>([])
  const [loading, setLoading] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [activeTeam, setActiveTeam] = React.useState('all')
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [totalUsers, setTotalUsers] = React.useState(0)
  // Short-page termination instead of `users.length >= totalUsers` — see
  // `hasMoreFromPage`. Measured on the served count, not on `users`, which is
  // deduped by id.
  const [hasMore, setHasMore] = React.useState(false)
  const [currentPage, setCurrentPage] = React.useState(1)
  const deferredSearchQuery = React.useDeferredValue(searchQuery)
  const requestSequenceRef = React.useRef(0)
  const saveButtonRef = React.useRef<HTMLButtonElement>(null)
  const restoreSaveFocusRef = React.useRef(false)
  const previousFocusRef = React.useRef<HTMLElement | null>(null)
  const wasOpenRef = React.useRef(false)

  React.useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    }
    wasOpenRef.current = open
  }, [open])

  React.useEffect(() => {
    if (open && !saving && restoreSaveFocusRef.current) {
      restoreSaveFocusRef.current = false
      saveButtonRef.current?.focus()
    }
  }, [open, saving])

  const isEditing = editingAssignment !== null
  const editingAssignmentId = editingAssignment?.id
  const editingRoleType = editingAssignment?.roleType
  const editingUserId = editingAssignment?.userId
  const incumbentRosterMember = React.useMemo(
    () => (editingUserId ? users.find((user) => user.id === editingUserId) ?? null : null),
    [editingUserId, users],
  )
  const incumbentDisplayName =
    incumbentRosterMember?.displayName
    ?? editingAssignment?.userName
    ?? editingAssignment?.userEmail
    ?? editingAssignment?.userId
    ?? ''
  const selectedUser = React.useMemo(() => pickedUser ?? (editingAssignment ? {
    id: editingAssignment.userId,
    displayName: incumbentDisplayName,
    email: incumbentRosterMember?.email ?? editingAssignment.userEmail ?? null,
    teamName: incumbentRosterMember?.teamName ?? null,
  } : null), [editingAssignment, incumbentDisplayName, incumbentRosterMember, pickedUser])
  const availableRoleTypes = React.useMemo(
    () =>
      roleTypes.filter(
        (roleType) =>
          !existingRoleTypes?.has(roleType.value) || roleType.value === editingAssignment?.roleType,
      ),
    [editingAssignment?.roleType, existingRoleTypes, roleTypes],
  )

  React.useEffect(() => {
    restoreSaveFocusRef.current = false
    if (!open) {
      setStep(1)
      setSelectedRoleType('')
      setPickedUser(null)
      setSearchQuery('')
      setUsers([])
      setActiveTeam('all')
      setLoadError(null)
      setTotalUsers(0)
      setHasMore(false)
      setCurrentPage(1)
      requestSequenceRef.current = 0
      return
    }
    const resolvedInitialRoleType = editingRoleType ?? (typeof initialRoleType === 'string' ? initialRoleType.trim() : '')
    setStep(resolvedInitialRoleType ? 2 : 1)
    setSelectedRoleType(resolvedInitialRoleType)
    setPickedUser(null)
    setSearchQuery('')
    setUsers([])
    setActiveTeam('all')
    setLoadError(null)
    setTotalUsers(0)
    setHasMore(false)
    setCurrentPage(1)
    requestSequenceRef.current = 0
  }, [editingAssignmentId, editingRoleType, editingUserId, initialRoleType, open])

  const searchUsers = React.useCallback(
    async ({
      query,
      page,
      append,
    }: {
      query: string
      page: number
      append: boolean
    }) => {
      const requestId = append ? requestSequenceRef.current : requestSequenceRef.current + 1
      requestSequenceRef.current = requestId

      if (append) {
        setLoadingMore(true)
      } else {
        setLoading(true)
      }

      try {
        const result = await fetchAssignableStaffMembersPage(query, {
          page,
          pageSize: ASSIGNABLE_STAFF_PAGE_SIZE,
          activeOrgId,
        })
        if (requestSequenceRef.current !== requestId) return

        const nextUsers = result.items.map((member) => ({
          id: member.userId,
          displayName: member.displayName,
          email: member.email,
          teamName: member.teamName,
        }))

        setUsers((current) => {
          if (!append) return nextUsers
          const merged = new Map(current.map((user) => [user.id, user]))
          nextUsers.forEach((user) => merged.set(user.id, user))
          return Array.from(merged.values())
        })
        setTotalUsers(result.total)
        setHasMore(hasMoreFromPage(result.servedCount, ASSIGNABLE_STAFF_PAGE_SIZE))
        setCurrentPage(result.page)
        setLoadError(null)
      } catch {
        if (requestSequenceRef.current !== requestId) return
        if (!append) {
          setUsers([])
          setTotalUsers(0)
          setHasMore(false)
          setCurrentPage(1)
        }
        setLoadError(
          t(
            'customers.assignableStaff.loadError',
            'Unable to load team members. Check your permissions and try again.',
          ),
        )
      } finally {
        if (requestSequenceRef.current !== requestId) return
        if (append) {
          setLoadingMore(false)
        } else {
          setLoading(false)
        }
      }
    },
    [activeOrgId, t],
  )

  React.useEffect(() => {
    if (step >= 2) {
      // fire-and-forget: search results populate async; errors shown in list UI
      searchUsers({ query: deferredSearchQuery, page: 1, append: false }).catch(() => {})
    }
  }, [deferredSearchQuery, searchUsers, step])

  const handleLoadMore = React.useCallback(() => {
    if (loading || loadingMore || !hasMore) return
    // fire-and-forget: search results populate async; errors shown in list UI
    searchUsers({
      query: deferredSearchQuery,
      page: currentPage + 1,
      append: true,
    }).catch(() => {})
  }, [currentPage, deferredSearchQuery, hasMore, loading, loadingMore, searchUsers])

  const selectedRole = React.useMemo(
    () => roleTypes.find((roleType) => roleType.value === selectedRoleType) ?? null,
    [roleTypes, selectedRoleType],
  )

  const roleTypeLabelMap = React.useMemo(
    () => new Map(roleTypes.map((roleType) => [roleType.value, roleType.label])),
    [roleTypes],
  )

  const conflictsByUserId = React.useMemo(() => {
    const next = new Map<string, string[]>()
    existingAssignments.forEach((assignment) => {
      if (!assignment.userId) return
      if (assignment.roleType === selectedRoleType) return
      const label = roleTypeLabelMap.get(assignment.roleType) ?? assignment.roleType
      const current = next.get(assignment.userId) ?? []
      if (!current.includes(label)) {
        current.push(label)
        next.set(assignment.userId, current)
      }
    })
    return next
  }, [existingAssignments, roleTypeLabelMap, selectedRoleType])

  const selectedUserConflict = React.useMemo(() => {
    if (!selectedUser) return null
    return conflictsByUserId.get(selectedUser.id) ?? null
  }, [conflictsByUserId, selectedUser])

  const teamFilters = React.useMemo<TeamFilter[]>(() => {
    const counts = new Map<string, number>()
    users.forEach((user) => {
      const key =
        user.teamName?.trim() || t('customers.roles.dialog.team.unassigned', 'No team')
      counts.set(key, (counts.get(key) ?? 0) + 1)
    })
    return [
      { id: 'all', label: t('customers.roles.dialog.team.all', 'All'), count: users.length },
      ...Array.from(counts.entries()).map(([label, count]) => ({ id: label, label, count })),
    ]
  }, [t, users])

  const filteredUsers = React.useMemo(() => {
    if (activeTeam === 'all') return users
    return users.filter(
      (user) =>
        (user.teamName?.trim() || t('customers.roles.dialog.team.unassigned', 'No team')) ===
        activeTeam,
    )
  }, [activeTeam, t, users])

  const visibleCountLabel = React.useMemo(() => {
    if (totalUsers <= 0) return null
    return t(
      'customers.roles.dialog.visibleCount',
      'Showing {{shown}} of {{total}} team members',
      {
        shown: String(users.length),
        total: String(totalUsers),
      },
    )
  }, [t, totalUsers, users.length])

  const canLoadMore = hasMore

  const isUnchangedAssignee = isEditing && selectedUser?.id === editingAssignment?.userId

  const handleAssign = React.useCallback(async () => {
    if (!selectedRoleType || !selectedUser) return
    if (editingAssignment && selectedUser.id === editingAssignment.userId) {
      onClose()
      return
    }
    setSaving(true)
    try {
      if (editingAssignment) {
        await onReassign?.(editingAssignment.id, selectedUser.id)
      } else {
        await onAssign(selectedRoleType, selectedUser.id)
      }
      onClose()
    } catch {
      restoreSaveFocusRef.current = true
    } finally {
      setSaving(false)
    }
  }, [editingAssignment, onAssign, onClose, onReassign, selectedRoleType, selectedUser])

  const handleKeyDown = React.useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        if (step === 3 && !saving && selectedUser && selectedRoleType) {
          handleAssign()
        } else if (step === 1 && selectedRoleType && availableRoleTypes.length) {
          setStep(2)
        } else if (step === 2 && selectedUser) {
          setStep(3)
        }
      }
    },
    [availableRoleTypes.length, handleAssign, saving, selectedRoleType, selectedUser, step],
  )

  const previewCard =
    selectedUser && selectedRole ? (
      <div className="rounded-lg border border-border/70 bg-muted/30 px-4 py-4">
        <p className="text-overline font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          {t('customers.roles.dialog.preview', 'Assignment preview')}
        </p>
        <div className="mt-3 flex items-center gap-3">
          <Avatar
            label={selectedUser.displayName}
            size="lg"
            className="bg-background text-foreground"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
              <span>{selectedUser.displayName}</span>
              <span className="text-muted-foreground">→</span>
              <span>{selectedRole.label}</span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              {selectedUser.email ? <span>{selectedUser.email}</span> : null}
              {selectedUser.teamName ? <span>{selectedUser.teamName}</span> : null}
            </div>
            {isUnchangedAssignee ? (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('customers.roles.dialog.unchangedHint', 'Pick a different team member to change the assignee.')}
              </p>
            ) : null}
            {selectedUserConflict?.length ? (
              <div className="mt-2 space-y-1.5">
                <Badge variant="info">
                  {t('customers.roles.dialog.alreadyAssigned', 'Already assigned: {{roles}}', {
                    roles: selectedUserConflict.join(', '),
                  })}
                </Badge>
                <p className="text-xs text-muted-foreground">
                  {t('customers.roles.dialog.multipleRolesHint', 'One person can hold several roles on this record.')}
                </p>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    ) : null

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
    >
      <DialogContent
        className="min-h-0 max-h-[min(90vh,760px)] overflow-hidden p-0 sm:max-w-[580px]"
        onKeyDown={handleKeyDown}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const restored = onRestoreFocus?.() ?? false
          if (!restored && previousFocusRef.current?.isConnected) {
            previousFocusRef.current.focus()
          }
          previousFocusRef.current = null
        }}
      >
        <DialogHeader className="border-b border-border/70 px-6 py-5">
          <DialogTitle className="text-2xl font-semibold leading-none">
            {isEditing
              ? t('customers.roles.dialog.reassignTitle', 'Change assignee')
              : t('customers.roles.dialog.title', 'Assign role')}
          </DialogTitle>
          <DialogDescription className="mt-2 text-sm text-muted-foreground">
            {isEditing
              ? t('customers.roles.dialog.reassignSubtitle', 'Change who holds {{role}} for {{name}}', {
                  role: selectedRole?.label ?? selectedRoleType,
                  name: entityName,
                })
              : t('customers.roles.dialog.subtitle', 'Multi-role assignment for {{name}}', {
                  name: entityName,
                })}
          </DialogDescription>
        </DialogHeader>

        <div className="border-b border-border/70 px-6 py-4">
          <StepIndicator
            className="justify-center"
            steps={[
              ...(isEditing
                ? []
                : [{
                    id: '1',
                    label: t('customers.roles.dialog.step1', 'Role type'),
                    status: step > 1 ? 'complete' : step === 1 ? 'current' : 'pending',
                  } satisfies StepIndicatorStep]),
              {
                id: '2',
                label: t('customers.roles.dialog.step2', 'Select person'),
                status: step > 2 ? 'complete' : step === 2 ? 'current' : 'pending',
              },
              {
                id: '3',
                label: t('customers.roles.dialog.step3', 'Confirm'),
                status: step === 3 ? 'current' : 'pending',
              },
            ] satisfies StepIndicatorStep[]}
          />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="space-y-5 px-6 py-5">
            {step === 1 ? (
              <div className="space-y-4">
                <div className="rounded-lg bg-muted/30 px-4 py-4">
                  <p
                    id="assign-role-dialog-type-label"
                    className="text-overline font-semibold uppercase tracking-[0.12em] text-muted-foreground"
                  >
                    {t('customers.roles.dialog.roleTypeLabel', 'Role type')}
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <select
                      aria-labelledby="assign-role-dialog-type-label"
                      value={selectedRoleType}
                      onChange={(event) => setSelectedRoleType(event.target.value)}
                      className="h-10 w-full rounded-md border border-border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/30"
                    >
                      <option value="">
                        {t('customers.roles.selectRoleType', 'Select role type...')}
                      </option>
                      {availableRoleTypes.map((roleType) => (
                        <option key={roleType.id} value={roleType.value}>
                          {roleType.label}
                        </option>
                      ))}
                    </select>
                    {selectedRole ? (
                      <Badge
                        variant="outline"
                        className="rounded-md px-2 py-1 text-xs"
                      >
                        {t('customers.roles.dialog.sourceBadge.dictionary', 'Dictionary')}
                      </Badge>
                    ) : null}
                  </div>
                  {canManageRoleTypes ? (
                    <Link
                      href={MANAGE_ROLE_TYPES_HREF}
                      className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
                      data-testid="assign-role-dialog-manage-role-types"
                    >
                      <Settings2 className="size-3.5" aria-hidden="true" />
                      {t('customers.roles.dialog.manageRoleTypes', 'Manage role types')}
                    </Link>
                  ) : null}
                </div>

                {!availableRoleTypes.length ? (
                  <EmptyState
                    size="sm"
                    icon={<CheckCheck className="h-8 w-8" aria-hidden="true" />}
                    title={t(
                      'customers.roles.dialog.noAvailableRoles',
                      'All available role types are already assigned.',
                    )}
                  />
                ) : null}
              </div>
            ) : null}

            {step === 2 ? (
              <div className="space-y-4">
                <div className="rounded-lg bg-muted/30 px-4 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-overline font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                        {t('customers.roles.dialog.roleTypeLabel', 'Role type')}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <span className="break-words text-lg font-semibold text-foreground">
                          {selectedRole?.label ?? selectedRoleType}
                        </span>
                        <Badge
                          variant="outline"
                          className="rounded-md px-2 py-1 text-xs"
                        >
                          {t('customers.roles.dialog.sourceBadge.dictionary', 'Dictionary')}
                        </Badge>
                      </div>
                      {editingAssignment ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {t('customers.roles.dialog.currentAssignee', 'Currently: {{name}}', {
                            name: incumbentDisplayName,
                          })}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {canManageRoleTypes ? (
                        <Button asChild variant="ghost" size="sm">
                          <Link
                            href={MANAGE_ROLE_TYPES_HREF}
                            data-testid="assign-role-dialog-manage-role-types-step2"
                          >
                            <Settings2 className="mr-1 size-3.5" aria-hidden="true" />
                            {t('customers.roles.dialog.manageRoleTypes', 'Manage role types')}
                          </Link>
                        </Button>
                      ) : null}
                      {isEditing ? null : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setStep(1)}
                        >
                          {t('customers.roles.dialog.change', 'Change')}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <p className="text-overline font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                    {t('customers.roles.dialog.teamLabel', 'Select a team member')}
                  </p>
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      placeholder={t(
                        'customers.roles.dialog.searchPlaceholder',
                        'Search by name, e-mail or team...',
                      )}
                      className="h-10 rounded-md border-border/80 pl-9 shadow-none"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {teamFilters.map((teamFilter) => {
                    const isActive = activeTeam === teamFilter.id
                    return (
                      <Button
                        key={teamFilter.id}
                        type="button"
                        variant={isActive ? 'default' : 'outline'}
                        size="sm"
                        onClick={() => setActiveTeam(teamFilter.id)}
                        className="h-7 rounded-md px-2.5 text-xs"
                      >
                        {teamFilter.label}
                        <span className="rounded-full bg-background/80 px-1 text-xs text-muted-foreground">
                          {teamFilter.count}
                        </span>
                      </Button>
                    )
                  })}
                </div>

                <div className="space-y-2">
                  {visibleCountLabel ? (
                    <p className="text-xs text-muted-foreground">{visibleCountLabel}</p>
                  ) : null}
                  {loading ? (
                    <div className="rounded-lg border border-dashed border-border/80 px-4 py-8 text-center text-sm text-muted-foreground">
                      {t('customers.roles.loading', 'Loading...')}
                    </div>
                  ) : loadError ? (
                    <div className="rounded-lg border border-dashed border-status-error-border bg-status-error-bg/70 px-4 py-8 text-center text-sm text-status-error-text">
                      {loadError}
                    </div>
                  ) : filteredUsers.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border/80 px-4 py-8 text-center text-sm text-muted-foreground">
                      {t(
                        'customers.roles.dialog.noResults',
                        'No matching team members found.',
                      )}
                    </div>
                  ) : (
                    filteredUsers.map((user) => {
                      const isSelected = selectedUser?.id === user.id
                      const userConflicts = conflictsByUserId.get(user.id) ?? []
                      return (
                        <Button
                          key={user.id}
                          type="button"
                          variant="ghost"
                          aria-pressed={isSelected}
                          onClick={() => setPickedUser(user)}
                          className={`h-auto flex w-full items-center gap-3 whitespace-normal break-words rounded-lg border px-4 py-3 text-left transition-colors ${
                            isSelected
                              ? 'border-foreground bg-background shadow-sm'
                              : 'border-border/70 bg-background hover:bg-accent/40'
                          }`}
                        >
                          <Avatar label={user.displayName} size="lg" variant="monochrome" />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-semibold text-foreground">
                                {user.displayName}
                              </span>
                              {user.teamName ? (
                                <Badge
                                  variant="muted"
                                  className="rounded-md px-2 py-0.5 text-xs font-medium"
                                >
                                  {user.teamName}
                                </Badge>
                              ) : null}
                              {editingAssignment?.userId === user.id ? (
                                <Badge variant="muted">
                                  {t('customers.roles.dialog.currentBadge', 'Current')}
                                </Badge>
                              ) : null}
                              {userConflicts.length ? (
                                <Badge variant="info">
                                  {t('customers.roles.dialog.alreadyAssigned', 'Already assigned: {{roles}}', {
                                    roles: userConflicts.join(', '),
                                  })}
                                </Badge>
                              ) : null}
                            </div>
                            {user.email ? (
                              <div className="mt-1 text-xs text-muted-foreground">
                                {user.email}
                              </div>
                            ) : null}
                          </div>
                          <span
                            className={`flex size-6 shrink-0 items-center justify-center rounded-full border ${
                              isSelected
                                ? 'border-foreground bg-foreground text-background'
                                : 'border-border/80 bg-background text-transparent'
                            }`}
                          >
                            <Check className="size-3.5" />
                          </span>
                        </Button>
                      )
                    })
                  )}
                  {canLoadMore && !loadError ? (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={handleLoadMore}
                      disabled={loadingMore}
                      className="w-full"
                    >
                      {loadingMore
                        ? t('customers.roles.dialog.loadingMore', 'Loading more...')
                        : t('customers.roles.dialog.loadMore', 'Load more')}
                    </Button>
                  ) : null}
                </div>

                {previewCard}
              </div>
            ) : null}

            {step === 3 ? (
              <div className="space-y-4">
                {previewCard}
                <p className="text-sm text-muted-foreground">
                  {t(
                    'customers.roles.dialog.constraint',
                    'Each role has one assignee. The assignment can be changed at any time.',
                  )}
                </p>
              </div>
            ) : null}
          </div>
        </div>

        <DialogFooter
          bordered={false}
          className="shrink-0 border-t border-border/70 px-6 py-4"
          leading={
            <p className="text-xs text-muted-foreground sm:max-w-2xs">
              {t(
                'customers.roles.dialog.footerNote',
                'Each role has one assignee. Can be changed at any time.',
              )}
            </p>
          }
        >
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {t('customers.roles.cancelAdd', 'Cancel')}
            </Button>
            {step === 1 ? (
              <Button
                type="button"
                onClick={() => setStep(2)}
                disabled={!selectedRoleType || !availableRoleTypes.length}
              >
                {t('customers.roles.dialog.next', 'Next')}
              </Button>
            ) : null}
            {step === 2 ? (
              <Button type="button" onClick={() => setStep(3)} disabled={!selectedUser}>
                {t('customers.roles.dialog.next', 'Next')}
              </Button>
            ) : null}
            {step === 3 ? (
              <Button
                type="button"
                ref={saveButtonRef}
                onClick={handleAssign}
                disabled={saving || !selectedUser || !selectedRoleType}
              >
                {saving
                  ? t('customers.roles.assigning', 'Assigning...')
                  : isEditing
                    ? t('customers.roles.dialog.confirmReassign', 'Save change')
                    : t('customers.roles.dialog.assign', 'Assign role')}
              </Button>
            ) : null}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

