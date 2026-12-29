"use client"

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/customer_accounts/extension-points'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Check, Globe, Settings } from 'lucide-react'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { EmailInput } from '@open-mercato/ui/primitives/email-input'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import { OrganizationSelect } from '@open-mercato/core/modules/directory/components/OrganizationSelect'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { buildPortalRootUrl, buildPortalUrlPattern } from '../../../lib/portalUrl'
import { useDemoPortalAccounts } from '../useDemoPortalAccounts'

type UserRow = {
  id: string
  displayName: string
  email: string
  emailVerified: boolean
  isActive: boolean
  lastLoginAt: string | null
  roles: Array<{ id: string; name: string; slug: string }>
  createdAt: string
  updatedAt?: string | null
  personEntityId: string | null
  customerEntityId: string | null
  organizationId: string | null
  organizationName: string | null
}

type UsersResponse = {
  items?: UserRow[]
  total?: number
  totalPages?: number
  totalIsCapped?: boolean
}

function formatDate(value: string | null | undefined, fallback: string, locale: string): string {
  return formatDisplayDate(value, locale) ?? fallback
}

type RoleOption = { value: string; label: string; id: string }

type OrganizationRolesState =
  | { organizationId: string; status: 'loading' | 'error' }
  | { organizationId: string; status: 'loaded'; options: RoleOption[] }

async function fetchRoleFilterOptions(organizationId?: string | null): Promise<RoleOption[] | null> {
  try {
    const params = new URLSearchParams({ pageSize: '100' })
    if (organizationId) params.set('organizationId', organizationId)
    const call = await apiCall<{ items?: Array<{ id: string; name: string }> }>(
      `/api/customer_accounts/admin/roles?${params.toString()}`,
    )
    if (!call.ok || !Array.isArray(call.result?.items)) return null
    const items = call.result.items
    return items
      .filter((item) => typeof item?.id === 'string' && typeof item?.name === 'string')
      .map((item) => ({ value: item.id, label: item.name, id: item.id }))
  } catch {
    return null
  }
}

function CreateUserDialog({
  open,
  onOpenChange,
  onCreated,
  onRunMutation,
  activeOrganizationId,
}: {
  open: boolean
  onOpenChange: (next: boolean) => void
  onCreated: () => void
  onRunMutation: <T>(operation: () => Promise<T>) => Promise<T>
  activeOrganizationId: string | null
}) {
  const t = useT()
  const [email, setEmail] = React.useState('')
  const [displayName, setDisplayName] = React.useState('')
  const [password, setPassword] = React.useState('')
  const [organizationId, setOrganizationId] = React.useState<string | null>(null)
  const [organizationRoles, setOrganizationRoles] = React.useState<OrganizationRolesState | null>(null)
  const [roleReloadToken, setRoleReloadToken] = React.useState(0)
  const [selectedRoleIds, setSelectedRoleIds] = React.useState<string[]>([])
  const [isSubmitting, setIsSubmitting] = React.useState(false)

  const resetForm = React.useCallback(() => {
    setEmail('')
    setDisplayName('')
    setPassword('')
    setOrganizationId(null)
    setSelectedRoleIds([])
  }, [])

  const requireOrganization = !activeOrganizationId
  const roleOrganizationId = organizationId ?? activeOrganizationId

  React.useEffect(() => {
    if (!open || !roleOrganizationId) {
      setOrganizationRoles(null)
      return
    }
    let cancelled = false
    setOrganizationRoles({ organizationId: roleOrganizationId, status: 'loading' })
    fetchRoleFilterOptions(roleOrganizationId).then((opts) => {
      if (cancelled) return
      setOrganizationRoles(opts === null
        ? { organizationId: roleOrganizationId, status: 'error' }
        : { organizationId: roleOrganizationId, status: 'loaded', options: opts })
    })
    return () => { cancelled = true }
  }, [open, roleOrganizationId, roleReloadToken])

  const currentOrganizationRoles = organizationRoles?.organizationId === roleOrganizationId ? organizationRoles : null
  const availableRoleOptions = currentOrganizationRoles?.status === 'loaded' ? currentOrganizationRoles.options : []

  const handleOrganizationChange = React.useCallback((next: string | null) => {
    setOrganizationId(next ?? null)
    setSelectedRoleIds([])
  }, [])

  const handleSubmit = React.useCallback(async (event: React.FormEvent) => {
    event.preventDefault()
    if (!email.trim() || !displayName.trim() || !password.trim()) {
      flash(t('customer_accounts.admin.createUser.error.required', 'Email, name, and password are required'), 'error')
      return
    }
    if (requireOrganization && !organizationId) {
      flash(t('customer_accounts.admin.createUser.error.organizationRequired', 'Select an organization for the new user'), 'error')
      return
    }
    setIsSubmitting(true)
    try {
      await onRunMutation(async () => {
        const call = await apiCall<{ ok: boolean; error?: string }>(
          '/api/customer_accounts/admin/users',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              email: email.trim(),
              displayName: displayName.trim(),
              password,
              roleIds: selectedRoleIds.length > 0 ? selectedRoleIds : undefined,
              organizationId: organizationId ?? undefined,
            }),
          },
        )
        if (!call.ok) {
          flash(call.result?.error || t('customer_accounts.admin.createUser.error.save', 'Failed to create user'), 'error')
          return
        }
        flash(t('customer_accounts.admin.createUser.flash.created', 'User created'), 'success')
        resetForm()
        onOpenChange(false)
        onCreated()
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.createUser.error.save', 'Failed to create user')
      flash(message, 'error')
    } finally {
      setIsSubmitting(false)
    }
  }, [displayName, email, onCreated, onOpenChange, onRunMutation, organizationId, password, requireOrganization, resetForm, selectedRoleIds, t])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      const form = (event.target as HTMLElement).closest('form')
      if (form) form.requestSubmit()
    }
  }, [])

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) resetForm(); onOpenChange(next) }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('customer_accounts.admin.createUser.title', 'Create Customer User')}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => { void handleSubmit(event) }} onKeyDown={handleKeyDown} className="space-y-4">
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="create-email">
              {t('customer_accounts.admin.createUser.fields.email', 'Email')}
            </label>
            <EmailInput
              id="create-email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder={t('customer_accounts.admin.createUser.fields.emailPlaceholder', 'user@example.com')}
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="create-name">
              {t('customer_accounts.admin.createUser.fields.displayName', 'Display Name')}
            </label>
            <Input
              id="create-name"
              type="text"
              required
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder={t('customer_accounts.admin.createUser.fields.displayNamePlaceholder', 'John Doe')}
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="create-password">
              {t('customer_accounts.admin.createUser.fields.password', 'Password')}
            </label>
            <PasswordInput
              id="create-password"
              required
              minLength={8}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={t('customer_accounts.admin.createUser.fields.passwordPlaceholder', 'Min. 8 characters')}
              autoComplete="new-password"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="create-organization">
              {t('customer_accounts.admin.createUser.fields.organization', 'Organization')}
            </label>
            <OrganizationSelect
              id="create-organization"
              value={organizationId}
              onChange={handleOrganizationChange}
              required={requireOrganization}
              includeEmptyOption
              emptyOptionLabel={requireOrganization
                ? t('customer_accounts.admin.createUser.fields.organizationPlaceholder', 'Select an organization')
                : t('customer_accounts.admin.createUser.fields.organizationCurrent', 'Current organization')}
              className="w-full h-9 rounded border px-2 text-sm"
            />
          </div>
          {roleOrganizationId && (
            <div className="space-y-2">
              <p className="text-sm font-medium">{t('customer_accounts.admin.createUser.fields.roles', 'Roles')}</p>
              {currentOrganizationRoles?.status === 'error' ? (
                <ErrorMessage
                  label={t('customer_accounts.admin.createUser.error.loadRoles', 'Could not load roles for this organization')}
                  action={
                    <Button type="button" variant="outline" size="sm" onClick={() => setRoleReloadToken((token) => token + 1)}>
                      {t('customer_accounts.admin.createUser.actions.retryRoles', 'Retry')}
                    </Button>
                  }
                />
              ) : currentOrganizationRoles?.status !== 'loaded' ? (
                <LoadingMessage label={t('customer_accounts.admin.createUser.loadingRoles', 'Loading roles...')} />
              ) : availableRoleOptions.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t('customer_accounts.admin.createUser.noRoles', 'No roles are available for this organization')}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {availableRoleOptions.map((role) => {
                  const isSelected = selectedRoleIds.includes(role.id)
                  return (
                    <Button
                      key={role.id}
                      type="button"
                      size="2xs"
                      variant={isSelected ? 'secondary' : 'outline'}
                      aria-pressed={isSelected}
                      onClick={() => setSelectedRoleIds((prev) =>
                        prev.includes(role.id) ? prev.filter((rid) => rid !== role.id) : [...prev, role.id],
                      )}
                      className="rounded-full"
                    >
                      <span className="size-3">
                        {isSelected && <Check aria-hidden="true" className="size-full" />}
                      </span>
                      {role.label}
                    </Button>
                  )
                })}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => { resetForm(); onOpenChange(false) }}>
              {t('customer_accounts.admin.createUser.actions.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting
                ? t('customer_accounts.admin.createUser.actions.creating', 'Creating...')
                : t('customer_accounts.admin.createUser.actions.create', 'Create User')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export type PortalUsersPageClientProps = {
  portalOrigin: string
  portalOrgSlug?: string | null
  activeOrganizationId?: string | null
}

export function PortalUsersPageClient({
  portalOrigin,
  portalOrgSlug = null,
  activeOrganizationId = null,
}: PortalUsersPageClientProps) {
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const [rows, setRows] = React.useState<UserRow[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(50)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [search, setSearch] = useUrlSearchState()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [roleOptions, setRoleOptions] = React.useState<Array<{ value: string; label: string; id: string }>>([])
  const [createDialogOpen, setCreateDialogOpen] = React.useState(false)
  const { accounts: demoAccounts } = useDemoPortalAccounts()

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    entityType: string
    entityId?: string
  }>({
    contextId: 'customer_accounts:users-list',
  })

  const runMutationWithContext = React.useCallback(
    async <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>): Promise<T> => {
      return runMutation({
        operation,
        mutationPayload,
        context: { entityType: 'customer_accounts:user' },
      })
    },
    [runMutation],
  )

  React.useEffect(() => {
    let cancelled = false
    fetchRoleFilterOptions().then((opts) => {
      if (!cancelled) setRoleOptions(opts ?? [])
    })
    return () => { cancelled = true }
  }, [])

  const filters = React.useMemo<FilterDef[]>(() => [
    {
      id: 'status',
      label: t('customer_accounts.admin.filters.status', 'Status'),
      type: 'select',
      options: [
        { value: 'active', label: t('customer_accounts.admin.filters.active', 'Active') },
        { value: 'inactive', label: t('customer_accounts.admin.filters.inactive', 'Inactive') },
      ],
    },
    {
      id: 'roleId',
      label: t('customer_accounts.admin.filters.role', 'Role'),
      type: 'select',
      options: roleOptions,
    },
  ], [roleOptions, t])

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    if (search.trim()) params.set('search', search.trim())
    const status = filterValues.status
    if (typeof status === 'string' && status.trim()) params.set('status', status)
    const roleId = filterValues.roleId
    if (typeof roleId === 'string' && roleId.trim()) params.set('roleId', roleId)
    return params.toString()
  }, [filterValues, page, pageSize, search])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      try {
        const fallback: UsersResponse = { items: [], total: 0, totalPages: 1 }
        const payload = await readApiResultOrThrow<UsersResponse>(
          `/api/customer_accounts/admin/users?${queryParams}`,
          undefined,
          { errorMessage: t('customer_accounts.admin.error.loadUsers', 'Failed to load customer users'), fallback },
        )
        if (cancelled) return
        const items = Array.isArray(payload?.items) ? payload.items : []
        setRows(items)
        setTotal(typeof payload?.total === 'number' ? payload.total : items.length)
        setTotalPages(typeof payload?.totalPages === 'number' ? payload.totalPages : 1)
        setTotalIsCapped(payload?.totalIsCapped === true)
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : t('customer_accounts.admin.error.loadUsers', 'Failed to load customer users')
          flash(message, 'error')
        }
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [queryParams, reloadToken, t])

  const handleToggleActive = React.useCallback(async (user: UserRow) => {
    const nextActive = !user.isActive
    const actionLabel = nextActive
      ? t('customer_accounts.admin.actions.activate', 'Activate')
      : t('customer_accounts.admin.actions.deactivate', 'Deactivate')
    const confirmed = await confirm({
      title: t('customer_accounts.admin.confirm.toggleActive', '{{action}} user "{{name}}"?', {
        action: actionLabel,
        name: user.displayName || user.email,
      }),
      variant: nextActive ? 'default' : 'destructive',
    })
    if (!confirmed) return
    try {
      await runMutationWithContext(async () => {
        const call = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(user.updatedAt),
          () => apiCall(
            `/api/customer_accounts/admin/users/${encodeURIComponent(user.id)}`,
            {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ isActive: nextActive }),
            },
          ),
        )
        if (!call.ok) {
          flash(t('customer_accounts.admin.error.toggleActive', 'Failed to update user status'), 'error')
          return
        }
        flash(
          nextActive
            ? t('customer_accounts.admin.flash.activated', 'User activated')
            : t('customer_accounts.admin.flash.deactivated', 'User deactivated'),
          'success',
        )
        setReloadToken((token) => token + 1)
      }, { userId: user.id, isActive: nextActive })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.error.toggleActive', 'Failed to update user status')
      flash(message, 'error')
    }
  }, [confirm, runMutationWithContext, t])

  const handleDelete = React.useCallback(async (user: UserRow) => {
    const confirmed = await confirm({
      title: t('customer_accounts.admin.confirm.delete', 'Delete user "{{name}}"?', {
        name: user.displayName || user.email,
      }),
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await runMutationWithContext(async () => {
        const call = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(user.updatedAt),
          () => apiCall(
            `/api/customer_accounts/admin/users/${encodeURIComponent(user.id)}`,
            { method: 'DELETE' },
          ),
        )
        if (!call.ok) {
          flash(t('customer_accounts.admin.error.delete', 'Failed to delete user'), 'error')
          return
        }
        flash(t('customer_accounts.admin.flash.deleted', 'User deleted'), 'success')
        setReloadToken((token) => token + 1)
      }, { id: user.id })
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customer_accounts.admin.error.delete', 'Failed to delete user')
      flash(message, 'error')
    }
  }, [confirm, runMutationWithContext, t])

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    setFilterValues(values)
    setPage(1)
  }, [])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const columns = React.useMemo<ColumnDef<UserRow>[]>(() => {
    const noValue = <span className="text-muted-foreground text-sm">-</span>
    return [
      {
        accessorKey: 'displayName',
        header: t('customer_accounts.admin.columns.displayName', 'Name'),
        cell: ({ row }) => (
          <Link
            href={`/backend/customer_accounts/users/${row.original.id}`}
            className="font-medium hover:underline"
          >
            {row.original.displayName || row.original.email}
          </Link>
        ),
      },
      {
        accessorKey: 'email',
        header: t('customer_accounts.admin.columns.email', 'Email'),
      },
      {
        accessorKey: 'organizationName',
        header: t('customer_accounts.admin.columns.organization', 'Organization'),
        cell: ({ row }) => {
          const label = row.original.organizationName || row.original.organizationId
          if (!label) return noValue
          return <span className="text-sm">{label}</span>
        },
      },
      {
        accessorKey: 'emailVerified',
        header: t('customer_accounts.admin.columns.emailVerified', 'Verified'),
        cell: ({ row }) => (
          <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
            row.original.emailVerified
              ? 'bg-status-success-bg text-status-success-text'
              : 'bg-status-warning-bg text-status-warning-text'
          }`}>
            {row.original.emailVerified
              ? t('customer_accounts.admin.verified', 'Yes')
              : t('customer_accounts.admin.unverified', 'No')}
          </span>
        ),
      },
      {
        accessorKey: 'isActive',
        header: t('customer_accounts.admin.columns.status', 'Status'),
        cell: ({ row }) => (
          <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
            row.original.isActive
              ? 'bg-status-success-bg text-status-success-text'
              : 'bg-status-error-bg text-status-error-text'
          }`}>
            {row.original.isActive
              ? t('customer_accounts.admin.active', 'Active')
              : t('customer_accounts.admin.inactive', 'Inactive')}
          </span>
        ),
      },
      {
        accessorKey: 'lastLoginAt',
        header: t('customer_accounts.admin.columns.lastLogin', 'Last Login'),
        cell: ({ row }) => formatDate(row.original.lastLoginAt, '-', locale) || noValue,
      },
      {
        accessorKey: 'roles',
        header: t('customer_accounts.admin.columns.roles', 'Roles'),
        cell: ({ row }) => {
          const roles = row.original.roles
          if (!roles || !roles.length) return noValue
          return <span className="text-sm">{roles.map((r) => r.name).join(', ')}</span>
        },
      },
      {
        accessorKey: 'createdAt',
        header: t('customer_accounts.admin.columns.createdAt', 'Created'),
        cell: ({ row }) => formatDate(row.original.createdAt, '-', locale),
      },
    ]
  }, [locale, t])

  return (
    <>
      <div className="rounded-lg border border-status-info-border bg-status-info-bg p-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-sm font-medium text-status-info-text">
              {t('customer_accounts.admin.portalInfo.title', 'Customer Portal')}
            </h3>
            <p className="mt-1 text-sm text-status-info-text">
              {t('customer_accounts.admin.portalInfo.description', 'Manage customer portal accounts. Customers can self-register, log in, and access orders, quotes, and invoices through the portal.')}
            </p>
            <p className="mt-1.5 text-xs text-status-info-text">
              {t('customer_accounts.admin.portalInfo.url', 'Portal URL: {url}', {
                url: buildPortalUrlPattern(portalOrigin),
              })}
            </p>
            {demoAccounts.length > 0 ? (
              <p className="mt-0.5 text-xs text-status-info-text">
                {t('customer_accounts.admin.portalInfo.credentials', 'Seeded demo credentials: {email} / {password}', {
                  email: demoAccounts[0].email,
                  password: demoAccounts[0].password,
                })}
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-col gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              asChild
            >
              <Link href="/backend/customer_accounts/settings">
                <Settings className="size-4" />
                {t('customer_accounts.admin.portalInfo.openConfiguration', 'Open Configuration')}
              </Link>
            </Button>
            {portalOrgSlug ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                asChild
              >
                <a href={buildPortalRootUrl(portalOrigin, portalOrgSlug)} target="_blank" rel="noopener noreferrer">
                  <Globe className="size-4" />
                  {t('customer_accounts.admin.portalInfo.open', 'Open Portal')}
                </a>
              </Button>
            ) : null}
          </div>
        </div>
      </div>
      <DataTable<UserRow>
        stickyActionsColumn
        title={t('customer_accounts.admin.title', 'Users')}
        titleHeadingLevel={1}
        actions={(
          <Button onClick={() => setCreateDialogOpen(true)}>
            {t('customer_accounts.admin.actions.createUser', 'Create User')}
          </Button>
        )}
        columns={columns}
        data={rows}
        searchValue={search}
        onSearchChange={(value) => { setSearch(value); setPage(1) }}
        searchPlaceholder={t('customer_accounts.admin.searchPlaceholder', 'Search by name or email...')}
        filters={filters}
        filterValues={filterValues}
        onFiltersApply={handleFiltersApply}
        onFiltersClear={handleFiltersClear}
        perspective={{ tableId: extensionPoints.hosts.usersTable.tableId }}
        emptyState={(
          <ListEmptyState
            entityName={t('customer_accounts.admin.title', 'Users')}
            onCreate={() => setCreateDialogOpen(true)}
            createLabel={t('customer_accounts.admin.actions.createUser', 'Create User')}
          />
        )}
        onRowClick={(row) => router.push(`/backend/customer_accounts/users/${row.id}`)}
        rowActions={(row) => (
          <RowActions
            items={[
              {
                id: 'view',
                label: t('customer_accounts.admin.actions.view', 'View'),
                onSelect: () => { router.push(`/backend/customer_accounts/users/${row.id}`) },
              },
              {
                id: 'toggle-active',
                label: row.isActive
                  ? t('customer_accounts.admin.actions.deactivate', 'Deactivate')
                  : t('customer_accounts.admin.actions.activate', 'Activate'),
                onSelect: () => { void handleToggleActive(row) },
              },
              {
                id: 'delete',
                label: t('customer_accounts.admin.actions.delete', 'Delete'),
                destructive: true,
                onSelect: () => { void handleDelete(row) },
              },
            ]}
          />
        )}
        pagination={{ page, pageSize, total, totalPages, totalIsCapped, onPageChange: setPage }}
        isLoading={isLoading}
      />
      <CreateUserDialog
        open={createDialogOpen}
        onOpenChange={setCreateDialogOpen}
        onCreated={() => setReloadToken((token) => token + 1)}
        onRunMutation={runMutationWithContext}
        activeOrganizationId={activeOrganizationId}
      />
      {ConfirmDialogElement}
    </>
  )
}
