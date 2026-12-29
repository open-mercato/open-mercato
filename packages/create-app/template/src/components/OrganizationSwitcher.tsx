"use client"
import * as React from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import {
  confirmOrganizationSwitch,
  emitOrganizationScopeChanged,
  subscribeOrganizationScopeSync,
  type OrganizationScopeChangedDetail,
  type OrganizationScopeSyncResult,
} from '@open-mercato/shared/lib/frontend/organizationEvents'
import { OrganizationSelect, type OrganizationTreeNode } from '@open-mercato/core/modules/directory/components/OrganizationSelect'
import { TenantSelect, type TenantRecord } from '@open-mercato/core/modules/directory/components/TenantSelect'
import { Building2, Check, ChevronDown, Settings2 } from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@open-mercato/ui/primitives/popover'
import { Button } from '@open-mercato/ui/primitives/button'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type OrganizationMenuNode = {
  id: string
  name: string
  depth: number
  selectable: boolean
  children: OrganizationMenuNode[]
}

type SwitcherState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'hidden' }
  | {
      status: 'ready'
      nodes: OrganizationMenuNode[]
      selectedId: string | null
      canManage: boolean
      canViewAllOrganizations: boolean
      tenantId: string | null
      tenants: TenantRecord[]
      isSuperAdmin: boolean
    }

type SelectedCookieState = {
  value: string
  hasCookie: boolean
  raw: string | null
}

type TenantCookieState = {
  value: string
  hasCookie: boolean
  raw: string | null
}

type OrganizationSwitcherPayload = {
  items?: unknown
  selectedId?: string | null
  canManage?: boolean
  canViewAllOrganizations?: boolean
  tenantId?: string | null
  tenants?: unknown
  isSuperAdmin?: boolean
}

function readSelectedOrganizationCookie(): SelectedCookieState {
  if (typeof document === 'undefined') return { value: '', hasCookie: false, raw: null }
  const cookies = document.cookie.split(';')
  for (const entry of cookies) {
    const trimmed = entry.trim()
    if (trimmed.startsWith('om_selected_org=')) {
      const raw = trimmed.slice('om_selected_org='.length)
      try {
        const decoded = decodeURIComponent(raw)
        if (!decoded) {
          return { value: '', hasCookie: true, raw: '' }
        }
        if (decoded === ALL_ORGANIZATIONS_COOKIE_VALUE) {
          return { value: '', hasCookie: true, raw: decoded }
        }
        return { value: decoded, hasCookie: true, raw: decoded }
      } catch {
        if (!raw) {
          return { value: '', hasCookie: true, raw }
        }
        if (raw === ALL_ORGANIZATIONS_COOKIE_VALUE) {
          return { value: '', hasCookie: true, raw }
        }
        return { value: raw, hasCookie: true, raw }
      }
    }
  }
  return { value: '', hasCookie: false, raw: null }
}

function readSelectedTenantCookie(): TenantCookieState {
  if (typeof document === 'undefined') return { value: '', hasCookie: false, raw: null }
  const cookies = document.cookie.split(';')
  for (const entry of cookies) {
    const trimmed = entry.trim()
    if (trimmed.startsWith('om_selected_tenant=')) {
      const raw = trimmed.slice('om_selected_tenant='.length)
      try {
        const decoded = decodeURIComponent(raw)
        return { value: decoded || '', hasCookie: true, raw: decoded }
      } catch {
        return { value: raw || '', hasCookie: true, raw }
      }
    }
  }
  return { value: '', hasCookie: false, raw: null }
}

function findFirstSelectable(nodes: OrganizationMenuNode[] | undefined): string | null {
  if (!Array.isArray(nodes)) return null
  for (const node of nodes) {
    if (!node) continue
    if (node.selectable !== false && typeof node.id === 'string' && node.id) return node.id
    const child = findFirstSelectable(node.children)
    if (child) return child
  }
  return null
}

type OrganizationSwitcherExternalProps = {
  compact?: boolean
  initialOrganizationId?: string
  initialTenantId?: string | null
}

export default function OrganizationSwitcher({ compact, initialOrganizationId, initialTenantId }: OrganizationSwitcherExternalProps = {}) {
  const router = useRouter()
  const pathname = usePathname()
  const t = useT()
  const translateRef = React.useRef(t)
  translateRef.current = t
  const activeLoadAbortRef = React.useRef<{ current: boolean } | null>(null)
  const [state, setState] = React.useState<SwitcherState>({ status: 'loading' })
  const [cookieState, setCookieState] = React.useState<SelectedCookieState>(() => readSelectedOrganizationCookie())
  const [tenantCookieState, setTenantCookieState] = React.useState<TenantCookieState>(() => readSelectedTenantCookie())
  const cookieStateRef = React.useRef(cookieState)
  cookieStateRef.current = cookieState
  const tenantCookieRef = React.useRef(tenantCookieState)
  tenantCookieRef.current = tenantCookieState
  const value = cookieState.value
  const tenantValue = tenantCookieState.value

  const persistTenant = React.useCallback((next: string | null, options?: { refresh?: boolean }) => {
    if (typeof document === 'undefined') return
    if (next) {
      setTenantCookieState({ value: next, hasCookie: true, raw: next })
      const maxAge = 60 * 60 * 24 * 30
      try {
        document.cookie = `om_selected_tenant=${encodeURIComponent(next)}; path=/; max-age=${maxAge}; samesite=lax`
      } catch {
        // ignore failures
      }
    } else {
      // A blank `om_selected_tenant` has no meaning: there is no all-tenants sentinel for this
      // cookie, and the server treats blank as "no selection". Expire it rather than writing one,
      // so the session falls back to the tenant carried in the token.
      setTenantCookieState({ value: '', hasCookie: false, raw: null })
      try {
        document.cookie = 'om_selected_tenant=; path=/; max-age=0; samesite=lax'
      } catch {
        // ignore failures
      }
    }
    if (options?.refresh !== false) {
      try { router.refresh() } catch {}
    }
  }, [router])

  const persistSelection = React.useCallback((tenantId: string | null, next: string | null, options?: {
    refresh?: boolean
    initialServerScope?: OrganizationScopeChangedDetail
  }) => {
    const resolved = next ?? ''
    const cookieValue = next ?? ALL_ORGANIZATIONS_COOKIE_VALUE
    setCookieState({ value: resolved, hasCookie: true, raw: cookieValue })
    const maxAge = 60 * 60 * 24 * 30 // 30 days
    if (typeof document !== 'undefined') {
      document.cookie = `om_selected_org=${encodeURIComponent(cookieValue)}; path=/; max-age=${maxAge}; samesite=lax`
    }
    if (tenantId !== undefined) {
      persistTenant(tenantId ?? null, { refresh: false })
    }
    emitOrganizationScopeChanged({ organizationId: resolved || null, tenantId: tenantId ?? null }, options?.initialServerScope)
    if (options?.refresh !== false) {
      try { router.refresh() } catch {}
    }
  }, [persistTenant, router])

  const handleChange = React.useCallback((next: string | null) => {
    const tenantId = state.status === 'ready' ? state.tenantId ?? null : tenantValue || null
    if ((next || null) === (value || null)) {
      persistSelection(tenantId, next, { refresh: true })
      return
    }
    void confirmOrganizationSwitch().then((allowed) => {
      if (!allowed) return
      persistSelection(tenantId, next, { refresh: true })
    })
  }, [persistSelection, state, tenantValue, value])

  type LoadOptions = {
    tenantId?: string | null
    abortRef?: { current: boolean }
    refreshAfter?: boolean
    onSettled?: (result: OrganizationScopeSyncResult) => void
  }

  const load = React.useCallback(async (options?: LoadOptions) => {
    const abortRef = options?.abortRef
    let settled = false
    const settle = (result: OrganizationScopeSyncResult) => {
      if (settled) return
      settled = true
      options?.onSettled?.(result)
    }
    const targetTenant = typeof options?.tenantId === 'string' && options.tenantId.trim().length > 0 ? options.tenantId.trim() : null
    setState({ status: 'loading' })
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        // Read live cookies right before and after the request so an external cookie update
        // (for example switching to `__all__` in another tab or before a reload) is never
        // misinterpreted against stale mount-time state and overwritten with a fallback org.
        const requestOrgCookie = typeof document !== 'undefined' ? readSelectedOrganizationCookie() : cookieStateRef.current
        const requestTenantCookie = typeof document !== 'undefined' ? readSelectedTenantCookie() : tenantCookieRef.current
        const params = new URLSearchParams()
        if (targetTenant) params.set('tenantId', targetTenant)
        const search = params.toString()
        const url = `/api/directory/organization-switcher${search ? `?${search}` : ''}`
        const call = await apiCall<OrganizationSwitcherPayload>(url)
        if (abortRef?.current) {
          settle({ ok: false, scope: null, aborted: true })
          return
        }
        if (call.status === 401 || call.status === 403) {
          setState({ status: 'hidden' })
          settle({ ok: false, scope: null })
          return
        }
        if (!call.ok) {
          await raiseCrudError(call.response, translateRef.current('organizationSwitcher.error', 'Failed to load'))
        }
        const json = (call.result ?? {}) as OrganizationSwitcherPayload
        if (abortRef?.current) {
          settle({ ok: false, scope: null, aborted: true })
          return
        }
        const liveOrgCookie = typeof document !== 'undefined' ? readSelectedOrganizationCookie() : cookieStateRef.current
        const liveTenantCookie = typeof document !== 'undefined' ? readSelectedTenantCookie() : tenantCookieRef.current
        const orgCookieChangedInFlight =
          liveOrgCookie.hasCookie !== requestOrgCookie.hasCookie
          || liveOrgCookie.raw !== requestOrgCookie.raw
        const tenantCookieChangedInFlight =
          liveTenantCookie.hasCookie !== requestTenantCookie.hasCookie
          || liveTenantCookie.raw !== requestTenantCookie.raw
        if (orgCookieChangedInFlight || tenantCookieChangedInFlight) {
          cookieStateRef.current = liveOrgCookie
          tenantCookieRef.current = liveTenantCookie
          setCookieState(liveOrgCookie)
          setTenantCookieState(liveTenantCookie)
          if (attempt === 0) continue
          setState({ status: 'error' })
          settle({ ok: false, scope: null })
          return
        }
        if (
          liveOrgCookie.hasCookie !== cookieStateRef.current.hasCookie
          || liveOrgCookie.raw !== cookieStateRef.current.raw
        ) {
          cookieStateRef.current = liveOrgCookie
          setCookieState(liveOrgCookie)
        }
        if (
          liveTenantCookie.hasCookie !== tenantCookieRef.current.hasCookie
          || liveTenantCookie.raw !== tenantCookieRef.current.raw
        ) {
          tenantCookieRef.current = liveTenantCookie
          setTenantCookieState(liveTenantCookie)
        }
        const rawItems = Array.isArray(json.items) ? json.items : []
        const selected = typeof json.selectedId === 'string' ? json.selectedId : null
        const manage = Boolean(json.canManage)
        const resolvedTenantId = typeof json.tenantId === 'string' && json.tenantId.trim().length > 0 ? json.tenantId.trim() : null
        const tenantList = Array.isArray(json.tenants)
          ? (json.tenants as unknown[]).map((entry) => {
              if (!entry || typeof entry !== 'object') return null
              const record = entry as Record<string, unknown>
              const id = typeof record.id === 'string' ? record.id : null
              if (!id) return null
              const name = typeof record.name === 'string' && record.name.length > 0 ? record.name : id
              const isActive = record.isActive !== false
              return { id, name, isActive }
            }).filter((tenant): tenant is TenantRecord => tenant !== null)
          : []
        const cookieInfo = liveOrgCookie
        const shouldFallbackToFirst =
          !selected
          && (
            !cookieInfo.hasCookie
            || (cookieInfo.raw !== null && cookieInfo.raw !== ALL_ORGANIZATIONS_COOKIE_VALUE)
          )
        const fallbackSelected = selected ?? (shouldFallbackToFirst ? findFirstSelectable(rawItems) : null)
        const isSuperAdmin = Boolean(json.isSuperAdmin)
        const canViewAllOrganizations = Boolean(json.canViewAllOrganizations)
        if (!rawItems.length && !manage && !isSuperAdmin && tenantList.length === 0) {
          setState({ status: 'hidden' })
          if (fallbackSelected) {
            persistSelection(resolvedTenantId, fallbackSelected, { refresh: false })
          }
          settle({ ok: true, scope: { organizationId: fallbackSelected, tenantId: resolvedTenantId ?? null } })
          if (options?.refreshAfter) {
            try { router.refresh() } catch {}
          }
          return
        }
        setState({
          status: 'ready',
          nodes: rawItems as OrganizationMenuNode[],
          selectedId: fallbackSelected,
          canManage: manage,
          canViewAllOrganizations,
          tenantId: resolvedTenantId,
          tenants: tenantList,
          isSuperAdmin,
        })
        const currentTenantCookie = liveTenantCookie
        const initialServerScope = !targetTenant && !cookieInfo.hasCookie && !currentTenantCookie.hasCookie
          && selected && selected === initialOrganizationId && resolvedTenantId && resolvedTenantId === initialTenantId
          ? { organizationId: selected, tenantId: resolvedTenantId }
          : undefined
        if (resolvedTenantId !== null) {
          if (!currentTenantCookie.hasCookie || currentTenantCookie.value !== resolvedTenantId) {
            persistTenant(resolvedTenantId, { refresh: false })
          }
        } else if (currentTenantCookie.hasCookie && currentTenantCookie.value === '') {
          // Covers a cookie left blank by an earlier build. The old condition was `value !== ''`,
          // which excluded exactly the blank cookie it needed to clear; scoping to `value === ''`
          // clears it without discarding an explicit tenant selection.
          persistTenant(null, { refresh: false })
        }
        const currentCookie = liveOrgCookie
        if (fallbackSelected) {
          // With no tenant to match, an absent cookie is the correct state — the blank cookie this
          // used to compare against is exactly what is no longer written.
          const tenantMatches = resolvedTenantId === null
            ? true
            : currentTenantCookie.hasCookie && currentTenantCookie.value === resolvedTenantId
          if (
            !currentCookie.hasCookie ||
            currentCookie.value !== fallbackSelected ||
            currentCookie.raw !== fallbackSelected ||
            !tenantMatches
          ) {
            persistSelection(resolvedTenantId, fallbackSelected, { refresh: false, initialServerScope })
          } else {
            emitOrganizationScopeChanged({ organizationId: fallbackSelected, tenantId: resolvedTenantId ?? null })
          }
        } else {
          if (
            !currentCookie.hasCookie ||
            currentCookie.raw !== ALL_ORGANIZATIONS_COOKIE_VALUE ||
            currentCookie.value !== '' ||
            (resolvedTenantId !== null && currentTenantCookie.value !== resolvedTenantId)
          ) {
            persistSelection(resolvedTenantId, null, { refresh: false })
          } else {
            emitOrganizationScopeChanged({ organizationId: null, tenantId: resolvedTenantId ?? null })
          }
        }
        settle({ ok: true, scope: { organizationId: fallbackSelected, tenantId: resolvedTenantId ?? null } })
        if (options?.refreshAfter) {
          try { router.refresh() } catch {}
        }
        return
      }
      settle({ ok: false, scope: null })
    } catch {
      if (abortRef?.current) {
        settle({ ok: false, scope: null, aborted: true })
        return
      }
      setState({ status: 'error' })
      settle({ ok: false, scope: null })
    }
  }, [initialOrganizationId, initialTenantId, persistSelection, persistTenant, router])

  const startLoad = React.useCallback((options?: Omit<LoadOptions, 'abortRef'>) => {
    if (activeLoadAbortRef.current) {
      activeLoadAbortRef.current.current = true
    }
    const abortRef = { current: false }
    activeLoadAbortRef.current = abortRef
    void load({ ...options, abortRef })
    return abortRef
  }, [load])

  const handleTenantChange = React.useCallback((nextTenantId: string | null) => {
    const normalized = typeof nextTenantId === 'string' && nextTenantId.trim().length > 0 ? nextTenantId.trim() : null
    const currentTenant = state.status === 'ready' ? state.tenantId : (tenantValue || null)
    if ((currentTenant ?? null) === (normalized ?? null)) return
    void confirmOrganizationSwitch().then((allowed) => {
      if (!allowed) return
      persistTenant(normalized, { refresh: false })
      startLoad({ tenantId: normalized ?? undefined, refreshAfter: true })
    })
  }, [persistTenant, startLoad, state, tenantValue])

  React.useEffect(() => {
    const abortRef = startLoad()
    return () => {
      abortRef.current = true
      if (activeLoadAbortRef.current === abortRef) {
        activeLoadAbortRef.current = null
      }
    }
  }, [pathname, startLoad])

  React.useEffect(() => {
    return subscribeOrganizationScopeSync((detail) => {
      startLoad({ refreshAfter: true, onSettled: detail.onSettled })
    })
  }, [startLoad])

  React.useEffect(() => () => {
    if (activeLoadAbortRef.current) {
      activeLoadAbortRef.current.current = true
      activeLoadAbortRef.current = null
    }
  }, [])

  const nodes = React.useMemo<OrganizationTreeNode[]>(() => {
    if (state.status !== 'ready') return []
    const items = state.nodes
    const map = (node: OrganizationMenuNode, parents: string[]): OrganizationTreeNode => {
      const nextPath = [...parents, node.name]
      return {
        id: node.id,
        name: node.name,
        depth: node.depth,
        pathLabel: nextPath.join(' / '),
        selectable: node.selectable,
        children: node.children.map((child) => map(child, nextPath)),
      }
    }
    return items.map((node) => map(node, []))
  }, [state])

  const hasOptions = nodes.length > 0 && state.status === 'ready'
  const canManage = state.status === 'ready' && state.canManage
  const showAllOption = state.status === 'ready' && state.canViewAllOrganizations
  const tenantSelectOptions = state.status === 'ready' ? state.tenants : []
  const tenantSelectValue = state.status === 'ready'
    ? state.tenantId ?? ''
    : tenantValue
  const showTenantSelect = state.status === 'ready' && state.isSuperAdmin && tenantSelectOptions.length > 0
  const hasSwitcherContent = hasOptions || showAllOption || showTenantSelect

  const flatOrgOptions = React.useMemo(() => {
    const out: Array<{ id: string; label: string; selectable: boolean; depth: number }> = []
    const walk = (list: OrganizationTreeNode[]) => {
      for (const node of list) {
        const depth = typeof node.depth === 'number' ? node.depth : 0
        const indent = depth > 0 ? `${'  '.repeat(depth)}` : ''
        out.push({
          id: node.id,
          label: `${indent}${node.name}`,
          selectable: node.selectable !== false,
          depth,
        })
        if (Array.isArray(node.children) && node.children.length > 0) walk(node.children as OrganizationTreeNode[])
      }
    }
    walk(nodes)
    return out
  }, [nodes])

  const [popoverOpen, setPopoverOpen] = React.useState(false)

  const activeOrgLabel = React.useMemo(() => {
    if (!value) {
      return showAllOption
        ? t('organizationSwitcher.allOrganizations', 'All organizations')
        : t('organizationSwitcher.label', 'Organization')
    }
    return flatOrgOptions.find((opt) => opt.id === value)?.label.trim()
      || t('organizationSwitcher.label', 'Organization')
  }, [value, showAllOption, flatOrgOptions, t])

  if (state.status === 'hidden') {
    return null
  }

  if (compact) {
    return (
      <div className="flex flex-col gap-2 w-full text-sm">
        {showTenantSelect ? (
          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground" htmlFor="tenant-switcher-compact">
              {t('organizationSwitcher.tenantLabel', 'Tenant')}
            </label>
            <TenantSelect
              id="tenant-switcher-compact"
              value={tenantSelectValue}
              onChange={handleTenantChange}
              tenants={tenantSelectOptions}
              fetchOnMount={false}
              includeEmptyOption={false}
              className="h-10 w-full rounded border px-2 text-sm"
              aria-label={t('organizationSwitcher.tenantLabel', 'Tenant')}
            />
          </div>
        ) : null}
        <div className="flex flex-col gap-1">
          <label className="text-xs text-muted-foreground" htmlFor="org-switcher-compact">{t('organizationSwitcher.label')}</label>
          {state.status === 'loading' ? (
            <span className="text-xs text-muted-foreground">{t('organizationSwitcher.loading')}</span>
          ) : state.status === 'error' ? (
            <span className="text-xs text-destructive">{t('organizationSwitcher.error')}</span>
          ) : hasOptions ? (
            <OrganizationSelect
              id="org-switcher-compact"
              value={value || null}
              onChange={handleChange}
              nodes={nodes}
              fetchOnMount={false}
              includeAllOption={showAllOption}
              aria-label={t('organizationSwitcher.label')}
              className="h-10 w-full rounded border px-2 text-sm"
            />
          ) : (
            <span className="text-xs text-muted-foreground">{t('organizationSwitcher.empty')}</span>
          )}
        </div>
        {canManage ? (
          <Link href="/backend/directory/organizations" className="text-xs text-muted-foreground hover:text-foreground">
            {t('organizationSwitcher.manage')}
          </Link>
        ) : null}
      </div>
    )
  }

  if (state.status === 'loading') {
    return <span className="hidden md:inline text-xs text-muted-foreground">{t('organizationSwitcher.loading')}</span>
  }
  if (state.status === 'error') {
    return <span className="hidden md:inline text-xs text-destructive">{t('organizationSwitcher.error')}</span>
  }
  if (!hasSwitcherContent) {
    return <span className="hidden md:inline text-xs text-muted-foreground">{t('organizationSwitcher.empty')}</span>
  }

  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`${t('organizationSwitcher.label')}: ${activeOrgLabel}`}
          title={activeOrgLabel}
          className="w-8 px-0 hover:bg-muted/40 data-[state=open]:bg-muted/40 sm:w-auto sm:justify-start sm:px-3 sm:max-w-48 md:max-w-64"
        >
          <Building2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="hidden sm:block truncate flex-1 text-left">{activeOrgLabel}</span>
          <ChevronDown className="hidden sm:block size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        {showTenantSelect ? (
          <div className="border-b p-3 space-y-2">
            <div className="text-overline font-medium uppercase tracking-wider text-muted-foreground/80 leading-none">
              {t('organizationSwitcher.tenantLabel', 'Tenant')}
            </div>
            <Select
              value={tenantSelectValue || undefined}
              onValueChange={(next) => handleTenantChange(next || null)}
            >
              <SelectTrigger
                aria-label={t('organizationSwitcher.tenantLabel', 'Tenant')}
                className="w-full [&>span]:truncate"
              >
                <SelectValue placeholder={t('organizationSwitcher.tenantLabel', 'Tenant')} />
              </SelectTrigger>
              <SelectContent>
                {tenantSelectOptions.map((tenant) => (
                  <SelectItem key={tenant.id} value={tenant.id} disabled={!tenant.isActive}>
                    {tenant.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <div className="p-2">
          <div className="px-2 py-1.5 text-overline font-medium uppercase tracking-wider text-muted-foreground/80 leading-none">
            {t('organizationSwitcher.label')}
          </div>
          <div className="max-h-72 overflow-y-auto">
            {showAllOption ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  handleChange(null)
                  setPopoverOpen(false)
                }}
                className="h-auto w-full justify-between rounded-sm px-2 py-1.5 text-left font-normal hover:bg-muted/40 focus-visible:bg-muted/40"
              >
                <span className="truncate min-w-0">{t('organizationSwitcher.allOrganizations', 'All organizations')}</span>
                {!value ? <Check className="size-4 shrink-0 text-accent-indigo" aria-hidden="true" /> : null}
              </Button>
            ) : null}
            {flatOrgOptions.map((opt) => {
              const isActive = value === opt.id
              return (
                <Button
                  key={opt.id}
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!opt.selectable}
                  onClick={() => {
                    if (!opt.selectable) return
                    handleChange(opt.id)
                    setPopoverOpen(false)
                  }}
                  // DS-SKIP: dynamic tree indentation depends on organization depth.
                  style={{ paddingLeft: `${0.5 + opt.depth * 0.75}rem` }}
                  className="h-auto w-full justify-between rounded-sm py-1.5 pr-2 text-left font-normal hover:bg-muted/40 disabled:bg-transparent disabled:text-muted-foreground disabled:shadow-none focus-visible:bg-muted/40"
                >
                  <span className="truncate min-w-0">{opt.label.trim()}</span>
                  {isActive ? <Check className="size-4 shrink-0 text-accent-indigo" aria-hidden="true" /> : null}
                </Button>
              )
            })}
            {!flatOrgOptions.length ? (
              <div className="px-2 py-1.5 text-sm text-muted-foreground">
                {t('organizationSwitcher.empty', 'No organizations')}
              </div>
            ) : null}
          </div>
        </div>
        {canManage ? (
          <div className="border-t p-2">
            <Link
              href="/backend/directory/organizations"
              onClick={() => setPopoverOpen(false)}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground focus:outline-none focus-visible:bg-muted/40"
            >
              <Settings2 className="size-4 shrink-0" aria-hidden="true" />
              <span>{t('organizationSwitcher.manage')}</span>
            </Link>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
