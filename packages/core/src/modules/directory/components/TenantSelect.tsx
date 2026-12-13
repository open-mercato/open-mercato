"use client"
import * as React from 'react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export type TenantRecord = {
  id: string
  name: string
  isActive: boolean
}

function normalizeTenant(tenant: TenantRecord | null | undefined): TenantRecord | null {
  if (!tenant || typeof tenant.id !== 'string' || tenant.id.trim().length === 0) return null
  const id = tenant.id.trim()
  const name = typeof tenant.name === 'string' && tenant.name.trim().length > 0 ? tenant.name.trim() : id
  const isActive = tenant.isActive !== false
  return { id, name, isActive }
}

function sanitizeTenantList(list?: TenantRecord[] | null): TenantRecord[] {
  if (!Array.isArray(list)) return []
  const seen = new Map<string, TenantRecord>()
  for (const tenant of list) {
    const normalized = normalizeTenant(tenant)
    if (!normalized) continue
    seen.set(normalized.id, normalized)
  }
  return Array.from(seen.values())
}

function mergeTenantLists(...lists: TenantRecord[][]): TenantRecord[] {
  const map = new Map<string, TenantRecord>()
  for (const list of lists) {
    for (const tenant of list) {
      if (!tenant || typeof tenant.id !== 'string' || tenant.id.trim().length === 0) continue
      const id = tenant.id.trim()
      const existing = map.get(id)
      if (!existing) {
        map.set(id, {
          id,
          name: typeof tenant.name === 'string' && tenant.name.length > 0 ? tenant.name : id,
          isActive: tenant.isActive !== false,
        })
      } else {
        const name = typeof tenant.name === 'string' && tenant.name.length > 0 ? tenant.name : existing.name
        const isActive = tenant.isActive !== undefined ? tenant.isActive !== false : existing.isActive
        map.set(id, { id, name, isActive })
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name))
}

function filterTenantsByStatus(list: TenantRecord[], status: 'all' | 'active' | 'inactive'): TenantRecord[] {
  if (status === 'active') return list.filter((tenant: TenantRecord) => tenant.isActive)
  if (status === 'inactive') return list.filter((tenant: TenantRecord) => !tenant.isActive)
  return list
}

const DIRECTORY_TENANTS_PAGE_SIZE = 100
const DIRECTORY_TENANTS_MAX_PAGES = 200

function normalizeTenantItems(items: unknown[]): TenantRecord[] {
  return items
    .map((item: unknown): TenantRecord | null => {
      if (!item || typeof item !== 'object') return null
      const entry = item as Record<string, unknown>
      const rawId = entry.id
      const id = typeof rawId === 'string' ? rawId : null
      if (!id || !id.length) return null
      const rawName = entry.name
      const name = typeof rawName === 'string' && rawName.length > 0 ? rawName : id
      const isActive = entry.isActive !== false
      return { id, name, isActive }
    })
    .filter((tenant: TenantRecord | null): tenant is TenantRecord => tenant !== null)
}

async function fetchDirectoryTenants(status: 'all' | 'active' | 'inactive', errorMessage: string): Promise<TenantRecord[]> {
  const collected: TenantRecord[] = []
  let page = 1
  let totalPages = 1
  do {
    const search = new URLSearchParams()
    search.set('page', String(page))
    search.set('pageSize', String(DIRECTORY_TENANTS_PAGE_SIZE))
    search.set('sortField', 'name')
    search.set('sortDir', 'asc')
    if (status === 'active') search.set('isActive', 'true')
    if (status === 'inactive') search.set('isActive', 'false')
    const json = await readApiResultOrThrow<{ items?: unknown[]; totalPages?: unknown }>(
      `/api/directory/tenants?${search.toString()}`,
      { headers: { 'x-om-forbidden-redirect': '0' } },
      { errorMessage, allowNullResult: true },
    )
    const items = Array.isArray(json?.items) ? json.items : []
    collected.push(...normalizeTenantItems(items))
    totalPages = typeof json?.totalPages === 'number' && Number.isFinite(json.totalPages)
      ? Math.max(1, Math.floor(json.totalPages))
      : 1
    if (items.length < DIRECTORY_TENANTS_PAGE_SIZE) break
    page += 1
  } while (page <= totalPages && page <= DIRECTORY_TENANTS_MAX_PAGES)
  return mergeTenantLists(filterTenantsByStatus(collected, status))
}

async function fetchTenantsFromOrganizationSwitcher(status: 'all' | 'active' | 'inactive', errorMessage: string): Promise<TenantRecord[]> {
  const payload = await readApiResultOrThrow<Record<string, unknown>>(
    '/api/directory/organization-switcher',
    undefined,
    { errorMessage, allowNullResult: true },
  )
  const json = payload ?? {}
  const rawTenants = Array.isArray(json.tenants) ? json.tenants : []
  const sanitized = sanitizeTenantList(rawTenants as TenantRecord[] | null)
  if (sanitized.length === 0 && typeof json.tenantId === 'string' && json.tenantId.trim().length > 0) {
    const id = json.tenantId.trim()
    const name = typeof json.tenantName === 'string' && json.tenantName.trim().length > 0
      ? json.tenantName.trim()
      : id
    return mergeTenantLists(filterTenantsByStatus([{ id, name, isActive: true }], status))
  }
  return mergeTenantLists(filterTenantsByStatus(sanitized, status))
}

export type TenantSelectProps = {
  value?: string | null
  onChange?: (value: string | null) => void
  disabled?: boolean
  required?: boolean
  className?: string
  id?: string
  name?: string
  includeEmptyOption?: boolean
  autoSelectSingle?: boolean
  emptyOptionLabel?: string
  fetchOnMount?: boolean
  status?: 'all' | 'active' | 'inactive'
  tenants?: TenantRecord[] | null
}

export const TenantSelect = React.forwardRef<HTMLSelectElement, TenantSelectProps>(function TenantSelect(
  {
    value,
    onChange,
    disabled = false,
    required = false,
    className,
    id,
    name,
    includeEmptyOption = false,
    autoSelectSingle = false,
    emptyOptionLabel,
    fetchOnMount = true,
    status = 'all',
    tenants: providedTenantsInput = null,
  },
  ref,
) {
  const t = useT()
  const providedTenants = React.useMemo(() => sanitizeTenantList(providedTenantsInput), [providedTenantsInput])
  const [remoteTenants, setRemoteTenants] = React.useState<TenantRecord[]>([])
  const [fetchStatus, setFetchStatus] = React.useState<'idle' | 'loading' | 'success' | 'error'>(fetchOnMount ? 'loading' : 'idle')

  React.useEffect(() => {
    const fetchErrorMessage = t('tenantSelect.error', 'Failed to load tenants')
    if (!fetchOnMount) {
      setFetchStatus((prev) => (prev === 'loading' ? 'idle' : prev))
      return
    }
    let cancelled = false
    const loadTenants = async () => {
      setFetchStatus('loading')
      const autoSelect = (tenants: TenantRecord[]) => {
        if (!value && tenants.length > 0 && (!includeEmptyOption || (autoSelectSingle && tenants.length === 1))) {
          onChange?.(tenants[0].id)
        }
      }
      try {
        const tenants = await fetchDirectoryTenants(status, fetchErrorMessage)
        if (cancelled) return
        setRemoteTenants(tenants)
        autoSelect(tenants)
        setFetchStatus('success')
        return
      } catch {
        try {
          const fallbackTenants = await fetchTenantsFromOrganizationSwitcher(status, fetchErrorMessage)
          if (cancelled) return
          setRemoteTenants(fallbackTenants)
          autoSelect(fallbackTenants)
          setFetchStatus('success')
          return
        } catch {
          if (cancelled) return
          setFetchStatus('error')
        }
      }
    }
    void loadTenants()
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- value/onChange/includeEmptyOption are read once at fetch time for auto-select
  }, [fetchOnMount, status, t])

  const mergedTenants = React.useMemo(
    () => mergeTenantLists(providedTenants, remoteTenants),
    [providedTenants, remoteTenants],
  )

  const fallbackTenant = React.useMemo(() => {
    const tenantId = typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
    if (!tenantId) return null
    if (mergedTenants.some((tenant) => tenant.id === tenantId)) return null
    return { id: tenantId, name: tenantId, isActive: true }
  }, [mergedTenants, value])

  const tenantsForRender = React.useMemo(
    () => (fallbackTenant ? mergeTenantLists(mergedTenants, [fallbackTenant]) : mergedTenants),
    [mergedTenants, fallbackTenant],
  )

  const showLoading = fetchStatus === 'loading' && tenantsForRender.length === 0
  const showError = fetchStatus === 'error' && tenantsForRender.length === 0

  const handleChange = React.useCallback((event: React.ChangeEvent<HTMLSelectElement>) => {
    if (!onChange) return
    const next = event.target.value
    onChange(next ? next : null)
  }, [onChange])

  const selectValue = value ?? ''
  const resolvedEmptyOptionLabel = emptyOptionLabel ?? t('tenantSelect.empty')
  const loadingLabel = t('tenantSelect.loading')
  const errorLabel = t('tenantSelect.error')
  const inactiveSuffix = ` (${t('tenantSelect.inactive')})`

  return (
    <select
      ref={ref}
      id={id}
      name={name}
      value={selectValue}
      onChange={handleChange}
      disabled={disabled || (showError && tenantsForRender.length === 0)}
      required={required}
      className={className}
    >
      {includeEmptyOption ? (
        <option value="">
          {resolvedEmptyOptionLabel}
        </option>
      ) : null}
      {showLoading ? (
        <option value="" disabled>{loadingLabel}</option>
      ) : null}
      {showError ? (
        <option value="" disabled>{errorLabel}</option>
      ) : null}
      {!showLoading && tenantsForRender.length > 0
        ? tenantsForRender.map((tenant) => (
          <option key={tenant.id} value={tenant.id}>
            {tenant.name}{tenant.isActive ? '' : inactiveSuffix}
          </option>
        ))
        : null}
    </select>
  )
})
