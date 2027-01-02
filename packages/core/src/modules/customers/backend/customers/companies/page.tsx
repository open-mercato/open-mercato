"use client"

import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTableWithFieldDefinitions, type DataTableExportFormat, withDataTableNamespaces } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { buildCrudExportUrl } from '@open-mercato/ui/backend/utils/crud'
import { groupBulkDeleteFailures, runBulkDelete } from '@open-mercato/ui/backend/utils/bulkDelete'
import { coalesceLastOperations } from '@open-mercato/ui/backend/operations/store'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { E } from '#generated/entities.ids.generated'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate, todayInZone } from '@open-mercato/ui/primitives/date-format'
import { hasFeature } from '@open-mercato/shared/security/features'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ErrorMessage } from '@open-mercato/ui/backend/detail/ErrorMessage'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import type { FilterOption } from '@open-mercato/ui/backend/FilterOverlay'
import type { FilterFieldDef, FilterOption as AdvancedFilterOption } from '@open-mercato/shared/lib/query/advanced-filter'
import type { AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { createEmptyTree, makeRuleTree, treeToFlat } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { deserializeAdvancedFilter, deserializeTree, flatToTree, mapDictionaryColorToTone, serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { useCurrentUserId } from '@open-mercato/ui/backend/utils/useCurrentUserId'
import { useBackendChrome, useBackendChromePolicy, useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useIsomorphicLayoutEffect } from '@open-mercato/ui/hooks/useIsomorphicLayoutEffect'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import {
  DictionaryValue,
  createEmptyCustomerDictionaryMaps,
  dictionaryValueAppearance,
  renderDictionaryIcon,
  type CustomerDictionaryKind,
  type CustomerDictionaryMap,
} from '../../../lib/dictionaries'
import {
  COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD,
  COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND,
  normalizeCompanyRelationshipToken,
} from '../../../lib/companyRelationshipTypeConstants'
import {
  normalizeRelationshipHealth,
  RELATIONSHIP_HEALTH_LEGACY_CF_KEY,
  RELATIONSHIP_HEALTH_ROUTE_KIND,
} from '../../../lib/relationshipHealthConstants'
import { findRelationshipHealthEntry, resolveEffectiveRelationshipHealth } from '../../../components/detail/relationshipHealthDisplay'
import { useCustomFieldDefinitionsPayload, type CustomFieldDefDto } from '@open-mercato/ui/backend/utils/customFieldDefs'
import {
  mapCustomFieldKindToFilterType,
  normalizeCustomFieldFilterOptions,
  supportsCustomFieldColumn,
} from '@open-mercato/ui/backend/utils/customFieldColumns'
import { useAutoDiscoveredFields } from '@open-mercato/ui/backend/utils/useAutoDiscoveredFields'
import { useAdvancedFilterTree } from '@open-mercato/ui/backend/hooks/useAdvancedFilter'
import { AdvancedFilterPanel } from '@open-mercato/ui/backend/filters/AdvancedFilterPanel'
import { ActiveFilterChips } from '@open-mercato/ui/backend/filters/ActiveFilterChips'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import type { FilterPreset } from '@open-mercato/ui/backend/filters/QuickFilters'
import { useQueryClient } from '@tanstack/react-query'
import { ensureCustomerDictionary } from '../../../components/detail/hooks/useCustomerDictionary'
import {
  ensureCurrentUserFilterOption,
  fetchAssignableStaffMembers,
  mapAssignableStaffToFilterOptions,
} from '@open-mercato/core/modules/customers/lib/assignableStaff'
import { CollectionPreviewCell, normalizeCollectionLabels } from '../../../components/list/CollectionPreviewCell'
import {
  appendCustomerListSortParams,
  applyCustomerListColumnSorting,
  parseCustomerListPageParam,
  parseCustomerListSortParams,
} from '../listSorting'
import { expandCreatedAtDayRules } from '../../../lib/createdAtDayFilter'
import { getUserTimeZone } from '../../../lib/localDay'
import { formatInTimeZone } from 'date-fns-tz'

type DictionaryOptionWithTone = AdvancedFilterOption & FilterOption

const EMPTY_CUSTOM_FIELD_DEFINITIONS: CustomFieldDefDto[] = []
const FIELD_DEFINITION_ENTITY_IDS = [E.customers.customer_entity, E.customers.customer_company_profile]

function makeCompaniesPresets(): FilterPreset[] {
  return [
    {
      id: 'my-accounts',
      labelKey: 'customers.companies.presets.myAccounts',
      requiresUser: true,
      build: ({ userId }) => makeRuleTree({ field: 'owner_user_id', operator: 'is', value: userId }),
    },
    {
      id: 'recently-created',
      labelKey: 'customers.companies.presets.recentlyCreated',
      iconName: 'clock',
      build: ({ now }) => {
        const dayBeforeWindow = new Date(`${formatInTimeZone(now, getUserTimeZone(), 'yyyy-MM-dd')}T00:00:00.000Z`)
        dayBeforeWindow.setUTCDate(dayBeforeWindow.getUTCDate() - 8)
        return makeRuleTree({ field: 'created_at', operator: 'is_after', value: dayBeforeWindow.toISOString().slice(0, 10) })
      },
    },
    {
      id: 'inactive-60',
      labelKey: 'customers.companies.presets.inactive60',
      build: ({ now }) => {
        const cutoff = todayInZone(undefined, new Date(now.getTime() - 60 * 24 * 3600 * 1000))
        return makeRuleTree({ field: 'next_interaction_at', operator: 'is_before', value: cutoff })
      },
    },
  ]
}


type CompanyRow = {
  id: string
  name: string
  description?: string | null
  email?: string | null
  phone?: string | null
  legalName?: string | null
  brandName?: string | null
  domain?: string | null
  websiteUrl?: string | null
  industry?: string | null
  sizeBucket?: string | null
  annualRevenue?: string | null
  taxId?: string | null
  status?: string | null
  lifecycleStage?: string | null
  relationshipHealth: string | null
  relationshipType: string[]
  nextInteractionAt?: string | null
  nextInteractionName?: string | null
  nextInteractionIcon?: string | null
  nextInteractionColor?: string | null
  organizationId?: string | null
  source?: string | null
  ownerUserId?: string | null
  last_contacted_at?: string | null
  createdAt?: string | null
} & Record<string, unknown>

type CompaniesResponse = {
  items?: Array<Record<string, unknown>>
  total?: number
  page?: number
  totalPages?: number
  totalIsCapped?: boolean
}

type DictionaryKindKey = CustomerDictionaryKind
type DictionaryMap = CustomerDictionaryMap

function formatDate(value: string | null | undefined, fallback: string, locale?: string): string {
  if (!value) return fallback
  return formatDisplayDate(value, locale) ?? fallback
}

function mapApiItem(item: Record<string, unknown>): CompanyRow | null {
  const id = typeof item.id === 'string' ? item.id : null
  if (!id) return null
  const name = typeof item.display_name === 'string' ? item.display_name : ''
  const description = typeof item.description === 'string' ? item.description : null
  const email = typeof item.primary_email === 'string' ? item.primary_email : null
  const phone = typeof item.primary_phone === 'string' ? item.primary_phone : null
  const legalName = typeof item.legal_name === 'string' ? item.legal_name : null
  const brandName = typeof item.brand_name === 'string' ? item.brand_name : null
  const domain = typeof item.domain === 'string' ? item.domain : null
  const websiteUrl = typeof item.website_url === 'string' ? item.website_url : null
  const industry = typeof item.industry === 'string' ? item.industry : null
  const sizeBucket = typeof item.size_bucket === 'string' ? item.size_bucket : null
  const taxId = typeof item.tax_id === 'string' ? item.tax_id : null
  const annualRevenue =
    typeof item.annual_revenue === 'string'
      ? item.annual_revenue
      : typeof item.annual_revenue === 'number'
        ? String(item.annual_revenue)
        : null
  const status = typeof item.status === 'string' ? item.status : null
  const lifecycleStage = typeof item.lifecycle_stage === 'string' ? item.lifecycle_stage : null
  const relationshipType = Array.isArray(item.relationship_type)
    ? item.relationship_type.filter((value): value is string => typeof value === 'string')
    : []
  const nextInteractionAt = typeof item.next_interaction_at === 'string' ? item.next_interaction_at : null
  const nextInteractionName = typeof item.next_interaction_name === 'string' ? item.next_interaction_name : null
  const nextInteractionIcon = typeof item.next_interaction_icon === 'string' ? item.next_interaction_icon : null
  const nextInteractionColor = typeof item.next_interaction_color === 'string' ? item.next_interaction_color : null
  const organizationId = typeof item.organization_id === 'string' ? item.organization_id : null
  const source = typeof item.source === 'string' ? item.source : null
  const createdAt = typeof item.created_at === 'string' ? item.created_at : null
  const ownerUserId = typeof item.owner_user_id === 'string' ? item.owner_user_id : null
  const customFields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(item)) {
    if (key.startsWith('cf_')) {
      customFields[key] = value
    }
  }
  return withDataTableNamespaces({
    id,
    name,
    description,
    email,
    phone,
    legalName,
    brandName,
    domain,
    websiteUrl,
    industry,
    sizeBucket,
    annualRevenue,
    taxId,
    status,
    lifecycleStage,
    relationshipHealth: normalizeRelationshipHealth(item.relationship_health),
    relationshipType,
    nextInteractionAt,
    nextInteractionName,
    nextInteractionIcon,
    nextInteractionColor,
    organizationId,
    source,
    ownerUserId,
    ...(typeof item.last_contacted_at === 'string' || item.last_contacted_at === null
      ? { last_contacted_at: item.last_contacted_at }
      : {}),
    createdAt,
    ...customFields,
  }, item)
}

export default function CustomersCompaniesPage() {
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { payload: chrome, isReady: isChromeReady = true } = useBackendChrome()
  const chromePolicy = useBackendChromePolicy()
  const grantedFeatures = chromePolicy.features ?? chrome?.grantedFeatures
  const canManageCompanies = chromePolicy.state === 'ready' && isChromeReady && hasFeature(grantedFeatures, 'customers.companies.manage')
  const canManageCompaniesRef = React.useRef(canManageCompanies)
  useIsomorphicLayoutEffect(() => {
    canManageCompaniesRef.current = canManageCompanies
  }, [canManageCompanies])
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [rows, setRows] = React.useState<CompanyRow[]>([])
  const [page, setPage] = React.useState(() => parseCustomerListPageParam(searchParams))
  const [pageSize, setPageSize] = React.useState(20)
  const [sorting, setSorting] = React.useState<SortingState>(() => parseCustomerListSortParams(searchParams))
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [search, setSearch] = React.useState(() => searchParams?.get('search')?.trim() ?? '')
  // One-shot URL hydration used as the hook's initial value. The hook is the
  // single source of truth from this point on — the page MUST NOT keep a
  // parallel `useState<AdvancedFilterTree>` (see spec "Migration & Backward
  // Compatibility" → state ownership).
  const initialFilterTree = React.useMemo<AdvancedFilterTree>(() => {
    if (!searchParams) return createEmptyTree()
    const record: Record<string, string> = {}
    searchParams.forEach((value, key) => {
      if (key.startsWith('filter[')) record[key] = value
    })
    const v2 = deserializeTree(record)
    if (v2) return v2
    const flat = deserializeAdvancedFilter(record)
    if (flat) return flatToTree(flat)
    return createEmptyTree()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // `filterPanel` lives at the top of the component so derived state below
  // (URL params, data fetch, export config) can read `filterPanel.appliedTree`
  // directly. Real `FilterFieldDef[]` arrives later from `useAutoDiscoveredFields`
  // (it depends on columns) and is synced into the hook via a small effect at
  // the bottom of the component. The hook reads fields through a ref at
  // validation time only — first validation cannot fire before user input, by
  // which point fields have settled, so the empty initial value is safe.
  const [panelFields, setPanelFields] = React.useState<FilterFieldDef[]>([])
  const [filtersOpen, setFiltersOpen] = React.useState(false)
  const filtersTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const filterPanel = useAdvancedFilterTree({
    initial: initialFilterTree,
    fields: panelFields,
    onApply: () => setPage(1),
  })
  const advancedFilterState = filterPanel.appliedTree
  const handleAdvancedFilterClear = React.useCallback(() => {
    filterPanel.clear()
    setPage(1)
  }, [filterPanel])
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [cacheStatus, setCacheStatus] = React.useState<'hit' | 'miss' | null>(null)
  const [dictionaryMaps, setDictionaryMaps] = React.useState<Record<DictionaryKindKey, DictionaryMap>>(createEmptyCustomerDictionaryMaps())
  const scopeVersion = useOrganizationScopeVersion()
  const queryClient = useQueryClient()
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const handlePageSizeChange = React.useCallback((newSize: number) => {
    setPageSize(newSize)
    setPage(1)
  }, [])
  const handleSortingChange = React.useCallback((nextSorting: SortingState) => {
    setSorting((prev) => {
      const same = prev.length === nextSorting.length && prev.every((item, index) => (
        item.id === nextSorting[index]?.id && Boolean(item.desc) === Boolean(nextSorting[index]?.desc)
      ))
      if (!same) setPage(1)
      return same ? prev : nextSorting
    })
  }, [])
  const handleSearchChange = React.useCallback((value: string) => {
    setSearch((prev) => {
      if (prev === value) return prev
      setPage(1)
      return value
    })
  }, [])

  const bulkMutationContextId = 'customers-companies-list:bulk-delete'
  const { runMutation: runBulkMutation, retryLastMutation: retryBulkMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: bulkMutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const singleMutationContextId = 'customers-companies-list:single-delete'
  const { runMutation: runSingleMutation, retryLastMutation: retrySingleMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: singleMutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const dictionaryOptions = React.useMemo(() => {
    const toOptions = (map?: DictionaryMap | null): DictionaryOptionWithTone[] =>
      Object.values(map ?? {})
        .map((entry) => {
          const tone = mapDictionaryColorToTone(entry.color)
          const option: DictionaryOptionWithTone = { value: entry.value, label: entry.label }
          if (tone) option.tone = tone
          return option
        })
        .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
    return {
      statuses: toOptions(dictionaryMaps.statuses),
      sources: toOptions(dictionaryMaps.sources),
      lifecycleStages: toOptions(dictionaryMaps['lifecycle-stages']),
      relationshipHealth: toOptions(dictionaryMaps[RELATIONSHIP_HEALTH_ROUTE_KIND]),
      relationshipTypes: toOptions(dictionaryMaps[COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND]),
    }
  }, [dictionaryMaps])

  const [dictionaryAttempt, retryDictionaries] = React.useReducer((previous: number) => previous + 1, 0)
  const [dictionaryLoadFailed, setDictionaryLoadFailed] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    setDictionaryMaps(createEmptyCustomerDictionaryMaps())
    setDictionaryLoadFailed(false)
    async function fetchDictionaryEntries(kind: DictionaryKindKey) {
      let data: Awaited<ReturnType<typeof ensureCustomerDictionary>>
      try {
        data = await ensureCustomerDictionary(queryClient, kind, scopeVersion)
      } catch (err) {
        if (cancelled) return
        setDictionaryLoadFailed(true)
        reportTelemetryError(err, { module: 'customers', code: 'customers.companies_list_dictionary_lookup_failed' })
        return
      }
      if (cancelled) return
      const map = kind === COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND
        ? Object.fromEntries(data.entries.map((entry) => {
            const value = normalizeCompanyRelationshipToken(entry.value)
            return [value, { ...entry, value }] as const
          }))
        : data.map
      setDictionaryMaps((prev) => ({ ...prev, [kind]: map }))
    }
    void Promise.all([
      fetchDictionaryEntries('statuses'),
      fetchDictionaryEntries('sources'),
      fetchDictionaryEntries('lifecycle-stages'),
      fetchDictionaryEntries(RELATIONSHIP_HEALTH_ROUTE_KIND),
      fetchDictionaryEntries(COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND),
    ])
    return () => {
      cancelled = true
    }
  }, [queryClient, scopeVersion, reloadToken, dictionaryAttempt])

  const { data: allFieldDefinitions, isLoading: customFieldDefsLoading, refetch: refetchCustomFieldDefs } = useCustomFieldDefinitionsPayload(
    FIELD_DEFINITION_ENTITY_IDS,
  )
  const fieldDefinitions = React.useMemo(() => allFieldDefinitions && ({
    ...allFieldDefinitions,
    items: allFieldDefinitions.items?.filter((definition) => definition.key !== RELATIONSHIP_HEALTH_LEGACY_CF_KEY),
  }), [allFieldDefinitions])
  const customFieldDefs = fieldDefinitions?.items ?? EMPTY_CUSTOM_FIELD_DEFINITIONS
  const currentUserId = useCurrentUserId()
  const activeOrgId = useCurrentOrganization()?.id ?? null
  const staffEnabled = useModuleEnabled('staff') === true
  const [ownerFilterOptions, setOwnerFilterOptions] = React.useState<AdvancedFilterOption[]>([])
  React.useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    void fetchAssignableStaffMembers('', { pageSize: 100, activeOrgId, staffEnabled, signal: controller.signal })
      .then((items) => {
        if (!cancelled) setOwnerFilterOptions(mapAssignableStaffToFilterOptions(items))
      })
      .catch(() => {
        if (!cancelled) setOwnerFilterOptions([])
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [activeOrgId, scopeVersion, staffEnabled])
  const resolvedOwnerFilterOptions = React.useMemo(
    () => ensureCurrentUserFilterOption(
      ownerFilterOptions,
      currentUserId,
      t('customers.filters.currentUser', 'Current user'),
    ),
    [currentUserId, ownerFilterOptions, t],
  )
  const loadOwnerFilterOptions = React.useCallback(async (query?: string): Promise<AdvancedFilterOption[]> => {
    const items = await fetchAssignableStaffMembers(query ?? '', { pageSize: 100, activeOrgId, staffEnabled })
    return mapAssignableStaffToFilterOptions(items)
  }, [activeOrgId, staffEnabled])

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    appendCustomerListSortParams(params, sorting)
    if (search.trim()) params.set('search', search.trim())
    const advancedParams = serializeTree(expandCreatedAtDayRules(advancedFilterState, getUserTimeZone()))
    for (const [key, val] of Object.entries(advancedParams)) {
      params.set(key, val)
    }
    return params.toString()
  }, [advancedFilterState, page, pageSize, search, sorting])

  const currentParams = React.useMemo(() => Object.fromEntries(new URLSearchParams(queryParams)), [queryParams])

  // Mirror page state into the URL so refresh restores the same filter tree,
  // including nested subgroups. Same pattern as the Deals page; without it
  // refreshes silently dropped everything past whatever a stale localStorage
  // perspective snapshot happened to contain.
  const queryRef = React.useRef(searchParams?.toString() ?? '')
  React.useEffect(() => {
    if (!pathname) return
    const params = new URLSearchParams()
    if (search.trim().length) params.set('search', search.trim())
    if (page > 1) params.set('page', String(page))
    appendCustomerListSortParams(params, sorting)
    const advancedParams = serializeTree(advancedFilterState)
    for (const [key, val] of Object.entries(advancedParams)) {
      params.set(key, val)
    }
    const next = params.toString()
    if (queryRef.current === next) return
    queryRef.current = next
    router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false })
  }, [pathname, router, page, search, sorting, advancedFilterState])

  const exportConfig = React.useMemo(() => ({
    view: {
      getUrl: (format: DataTableExportFormat) =>
        buildCrudExportUrl('customers/companies', { ...currentParams, exportScope: 'view' }, format),
    },
    full: {
      getUrl: (format: DataTableExportFormat) =>
        buildCrudExportUrl('customers/companies', { ...currentParams, exportScope: 'full', all: 'true' }, format),
    },
  }), [currentParams])

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      setIsLoading(true)
      setCacheStatus(null)
      try {
        const call = await apiCall<CompaniesResponse>(`/api/customers/companies?${queryParams}`, { signal })
        if (signal.aborted) return
        if (!call.ok) {
          const errorPayload = call.result as { error?: string } | undefined
          const message = typeof errorPayload?.error === 'string' ? errorPayload.error : t('customers.companies.list.error.load')
          flash(message, 'error')
          setCacheStatus(null)
          setLoadError(message)
          return
        }
        const payload = call.result ?? {}
        setLoadError(null)
        setCacheStatus(call.cacheStatus ?? null)
        const items = Array.isArray(payload.items) ? payload.items : []
        const resolvedTotal = typeof payload.total === 'number' ? payload.total : items.length
        const resolvedTotalPages = Math.max(1, typeof payload.totalPages === 'number' && Number.isFinite(payload.totalPages) ? payload.totalPages : 1)
        const resolvedIsCapped = payload?.totalIsCapped === true
        const requestedPage = Number.parseInt(new URLSearchParams(queryParams).get('page') ?? '1', 10)
        if (!resolvedIsCapped && resolvedTotal > 0 && Number.isFinite(requestedPage) && requestedPage > resolvedTotalPages) {
          setTotal(resolvedTotal)
          setTotalPages(resolvedTotalPages)
          setTotalIsCapped(false)
          setPage(resolvedTotalPages)
          return
        }
        setRows(items.map((item) => mapApiItem(item as Record<string, unknown>)).filter((row): row is CompanyRow => !!row))
        setTotal(resolvedTotal)
        setTotalPages(resolvedTotalPages)
        setTotalIsCapped(resolvedIsCapped)
      } catch (err) {
        if (!signal.aborted) {
          setCacheStatus(null)
          const message = err instanceof Error && !(err instanceof TypeError)
            ? err.message
            : t('customers.companies.list.error.load')
          flash(message, 'error')
          setLoadError(message)
        }
      } finally {
        if (!signal.aborted) setIsLoading(false)
      }
    }
    load()
    return () => { controller.abort() }
  }, [queryParams, reloadToken, scopeVersion, t])

  const handleRefresh = React.useCallback(() => {
    void refetchCustomFieldDefs()
    setReloadToken((token) => token + 1)
  }, [refetchCustomFieldDefs])

  const handleDelete = React.useCallback(async (company: CompanyRow) => {
    if (!company?.id || !canManageCompaniesRef.current) return
    const name = company.name || t('customers.companies.list.deleteFallbackName')
    const confirmed = await confirm({
      title: t('customers.companies.list.deleteConfirm', undefined, { name }),
      variant: 'destructive',
    })
    if (!confirmed || !canManageCompaniesRef.current) return
    try {
      await runSingleMutation({
        operation: async () => {
          // optimistic-lock-exempt: delete-only mutation — no field-level lost-update
          await apiCallOrThrow(
            `/api/customers/companies?id=${encodeURIComponent(company.id)}`,
            {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
            },
            { errorMessage: t('customers.companies.list.deleteError') },
          )
        },
        context: {
          formId: singleMutationContextId,
          resourceKind: 'customers.company',
          resourceId: company.id,
          retryLastMutation: retrySingleMutation,
        },
      })
      setRows((prev) => prev.filter((row) => row.id !== company.id))
      setTotal((prev) => Math.max(prev - 1, 0))
      handleRefresh()
      flash(t('customers.companies.list.deleteSuccess'), 'success')
    } catch (err) {
      const message = err instanceof Error ? err.message : t('customers.companies.list.deleteError')
      flash(message, 'error')
    }
  }, [confirm, handleRefresh, retrySingleMutation, runSingleMutation, singleMutationContextId, t])

  const handleBulkDelete = React.useCallback(async (selectedRows: CompanyRow[]) => {
    if (!canManageCompaniesRef.current || selectedRows.length === 0) return false
    const confirmed = await confirm({
      title: t('customers.companies.list.bulkDelete.title', 'Delete {count} companies?', { count: selectedRows.length }),
      description: t('customers.companies.list.bulkDelete.description', 'This action cannot be undone.'),
      variant: 'destructive',
    })
    if (!confirmed || !canManageCompaniesRef.current) return false

    const { succeeded, failures } = await runBulkMutation({
      operation: async () =>
        runBulkDelete(
          selectedRows,
          async (row) => {
            // optimistic-lock-exempt: bulk delete-only mutation — no field-level lost-update
            await apiCallOrThrow(`/api/customers/companies?id=${encodeURIComponent(row.id)}`, {
              method: 'DELETE',
              headers: { 'content-type': 'application/json' },
            })
          },
          {
            fallbackErrorMessage: t('customers.companies.list.deleteError', 'Failed to delete company.'),
            logTag: 'customers.companies.list',
            progress: {
              jobType: 'customers.companies.bulk_delete',
              name: t('customers.companies.list.bulkDelete.progressName', 'Delete selected companies'),
              description: t(
                'customers.companies.list.bulkDelete.progressDescription',
                '{count} companies selected for deletion',
                { count: selectedRows.length },
              ),
              meta: { source: 'customers.companies.list' },
            },
          },
        ),
      context: {
        formId: bulkMutationContextId,
        resourceKind: 'customers.company',
        retryLastMutation: retryBulkMutation,
      },
    })

    if (succeeded.length > 0) {
      const succeededIds = new Set(succeeded.map((r) => r.id))
      setRows((prev) => prev.filter((r) => !succeededIds.has(r.id)))
      setTotal((prev) => Math.max(0, prev - succeeded.length))
      setReloadToken((prev) => prev + 1)
      if (succeeded.length > 1) {
        coalesceLastOperations(succeeded.length, {
          commandId: 'customers.companies.delete',
          actionLabel: t('customers.companies.list.bulkDelete.operationLabel', 'Delete {count} companies', { count: succeeded.length }),
          resourceKind: 'customers.company',
        })
      }
      if (failures.length === 0) {
        flash(
          t('customers.companies.list.bulkDelete.success', '{count} companies deleted', { count: succeeded.length }),
          'success',
        )
      } else {
        flash(
          t('customers.companies.list.bulkDelete.partial', '{deleted} of {total} companies deleted; {failed} failed', {
            deleted: succeeded.length,
            total: selectedRows.length,
            failed: failures.length,
          }),
          'warning',
        )
      }
    }

    for (const group of groupBulkDeleteFailures(failures)) {
      const message = group.count === 1
        ? group.sampleMessage
        : t(
            'customers.companies.list.bulkDelete.failedGroup',
            '{count} companies could not be deleted: {message}',
            { count: group.count, message: group.sampleMessage },
          )
      flash(message, 'error')
    }

    const succeededIds = succeeded.map((r) => r.id)
    const failedIds = failures
      .map((failure) => failure.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    return {
      ok: failures.length === 0,
      succeededIds,
      failedIds,
      failures: failures.map((failure) => ({ id: failure.id, message: failure.message })),
      suppressFlash: true,
    }
  }, [bulkMutationContextId, confirm, retryBulkMutation, runBulkMutation, t])

  const columns = React.useMemo<ColumnDef<CompanyRow>[]>(() => {
    const noValue = <span className="text-muted-foreground text-sm">{t('customers.companies.list.noValue')}</span>
    const renderDictionaryCell = (kind: DictionaryKindKey, rawValue: string | null | undefined) => (
      <DictionaryValue
        value={rawValue}
        map={dictionaryMaps[kind]}
        fallback={rawValue ? <span>{rawValue}</span> : noValue}
        appearance={dictionaryValueAppearance(kind)}
      />
    )

    const renderCustomFieldCell = (value: unknown) => {
      if (value == null) return noValue
      if (Array.isArray(value)) {
        if (!value.length) return noValue
        const normalized = normalizeCollectionLabels(
          value.map((item) => {
            if (item == null) return ''
            if (typeof item === 'string') return item
            return String(item)
          }),
        )
        if (!normalized.length) return noValue
        return <CollectionPreviewCell labels={normalized} maxVisible={2} />
      }
      if (typeof value === 'boolean') {
        return (
          <span className="text-sm">
            {value
              ? t('customers.companies.list.booleanYes', 'Yes')
              : t('customers.companies.list.booleanNo', 'No')}
          </span>
        )
      }
      const stringValue = typeof value === 'string' ? value.trim() : String(value)
      if (!stringValue) return noValue
      return <span className="text-sm">{stringValue}</span>
    }

    const baseColumns: ColumnDef<CompanyRow>[] = [
      {
        accessorKey: 'name',
        header: t('customers.companies.list.columns.name'),
        meta: {
          alwaysVisible: true,
          columnChooserGroup: t('customers.columnGroups.basicInfo', 'Basic Info'),
          filterKey: 'display_name',
          filterGroup: t('customers.columnGroups.crm', 'CRM'),
          maxWidth: '260px',
        },
        cell: ({ row }) => (
          <Link href={`/backend/customers/companies-v2/${row.original.id}`} className="font-medium hover:underline">
            {row.original.name}
          </Link>
        ),
      },
      {
        accessorKey: 'email',
        header: t('customers.companies.list.columns.email'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.contact', 'Contact'),
          filterKey: 'primary_email',
          filterGroup: t('customers.columnGroups.contact', 'Contact'),
          filterIconName: 'mail',
          maxWidth: '220px',
        },
        cell: ({ row }) => row.original.email || noValue,
      },
      {
        accessorKey: 'phone',
        header: t('customers.companies.detail.highlights.primaryPhone', 'Primary phone'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.contact', 'Contact'),
          hidden: true,
          filterKey: 'primary_phone',
          filterGroup: t('customers.columnGroups.contact', 'Contact'),
          filterIconName: 'phone',
          maxWidth: '180px',
        },
        cell: ({ row }) => row.original.phone || noValue,
      },
      {
        accessorKey: 'status',
        header: t('customers.companies.list.columns.status'),
        meta: {
          filterType: 'select' as const,
          filterOptions: dictionaryOptions.statuses,
          columnChooserGroup: t('customers.columnGroups.basicInfo', 'Basic Info'),
          filterGroup: t('customers.columnGroups.crm', 'CRM'),
        },
        cell: ({ row }) => renderDictionaryCell('statuses', row.original.status),
      },
      {
        accessorKey: 'lifecycleStage',
        header: t('customers.companies.list.columns.lifecycleStage'),
        meta: {
          filterType: 'select' as const,
          filterOptions: dictionaryOptions.lifecycleStages,
          columnChooserGroup: t('customers.columnGroups.basicInfo', 'Basic Info'),
          filterKey: 'lifecycle_stage',
          filterGroup: t('customers.columnGroups.crm', 'CRM'),
        },
        cell: ({ row }) => renderDictionaryCell('lifecycle-stages', row.original.lifecycleStage),
      },
      {
        accessorKey: 'relationshipHealth',
        header: t('customers.relationshipHealth.label'),
        enableSorting: false,
        meta: {
          filterType: 'select',
          filterOptions: dictionaryOptions.relationshipHealth,
          columnChooserGroup: t('customers.columnGroups.basicInfo'),
          filterKey: 'relationship_health',
          filterGroup: t('customers.columnGroups.crm'),
          maxWidth: 'max-w-sm',
        },
        cell: ({ row }) => {
          const { value, source } = resolveEffectiveRelationshipHealth({
            native: row.original.relationshipHealth,
            legacy: row.original.cf_relationship_health,
          })
          if (!value) return noValue
          const entry = findRelationshipHealthEntry(dictionaryMaps[RELATIONSHIP_HEALTH_ROUTE_KIND], value)
          const display = entry ? renderDictionaryCell(RELATIONSHIP_HEALTH_ROUTE_KIND, entry.value) : value
          return source === 'legacy' ? (
            <span className="inline-flex items-center gap-2">
              <Tag variant="warning" className="shrink-0">{t('customers.relationshipHealth.notReconciled')}</Tag>
              {display}
            </span>
          ) : display
        },
      },
      {
        accessorKey: 'relationshipType',
        header: t('customers.companies.relationshipTypes.list.column'),
        enableSorting: false,
        meta: {
          columnChooserGroup: t('customers.columnGroups.basicInfo'),
          filterGroup: t('customers.columnGroups.crm'),
          filterKey: COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD,
          filterType: 'tags',
          filterOptions: dictionaryOptions.relationshipTypes,
        },
        cell: ({ row }) => row.original.relationshipType.length ? (
          <div className="flex flex-wrap gap-1">
            {row.original.relationshipType.map((token) => {
              const entry = dictionaryMaps[COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND][normalizeCompanyRelationshipToken(token)]
              return (
                <Tag
                  key={token}
                  variant={mapDictionaryColorToTone(entry?.color) ?? 'neutral'}
                  leading={renderDictionaryIcon(entry?.icon)}
                >
                  {entry?.label ?? token}
                </Tag>
              )
            })}
          </div>
        ) : noValue,
      },
      {
        accessorKey: 'nextInteractionAt',
        header: t('customers.companies.list.columns.nextInteraction'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.dates', 'Dates'),
          filterKey: 'next_interaction_at',
          filterGroup: t('customers.columnGroups.activity', 'Activity'),
          filterIconName: 'calendar',
        },
        cell: ({ row }) =>
          row.original.nextInteractionAt
            ? (
              <div className="flex items-start gap-2 text-sm">
                <div className="flex flex-col">
                  <span>{formatDate(row.original.nextInteractionAt, t('customers.companies.list.noValue'), locale)}</span>
                  {row.original.nextInteractionName ? (
                    <span className="text-xs text-muted-foreground">{row.original.nextInteractionName}</span>
                  ) : null}
                </div>
              </div>
            )
            : noValue,
      },
      {
        accessorKey: 'last_contacted_at',
        header: t('customers.lastContacted.label', 'Last contacted'),
        enableSorting: false,
        meta: {
          hidden: true,
          filterable: false,
          columnChooserGroup: t('customers.columnGroups.dates', 'Dates'),
        },
        cell: ({ row }) => {
          const value = row.original.last_contacted_at
          return value === undefined ? null : formatDate(value, '—', locale)
        },
      },
      {
        accessorKey: 'createdAt',
        header: t('customers.companies.list.columns.createdAt', 'Created'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.dates', 'Dates'),
          filterKey: 'created_at',
          filterType: 'date' as const,
          filterGroup: t('customers.columnGroups.activity', 'Activity'),
          filterIconName: 'calendar',
        },
        cell: ({ row }) => (
          <span className="text-sm">
            {formatDate(row.original.createdAt, t('customers.companies.list.noValue'), locale)}
          </span>
        ),
      },
      {
        accessorKey: 'source',
        header: t('customers.companies.list.columns.source'),
        meta: {
          filterType: 'select' as const,
          filterOptions: dictionaryOptions.sources,
          columnChooserGroup: t('customers.columnGroups.basicInfo', 'Basic Info'),
          filterGroup: t('customers.columnGroups.crm', 'CRM'),
        },
        cell: ({ row }) => renderDictionaryCell('sources', row.original.source),
      },
      {
        accessorKey: 'ownerUserId',
        header: t('customers.companies.list.columns.owner', 'Owner'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.crm', 'CRM'),
          filterType: 'select',
          filterOptions: resolvedOwnerFilterOptions,
          filterLoadOptions: loadOwnerFilterOptions,
          filterGroup: t('customers.columnGroups.crm', 'CRM'),
          filterIconName: 'user-round',
          filterKey: 'owner_user_id',
          hidden: true,
        },
        cell: ({ row }) => row.original.ownerUserId ?? null,
      },
      {
        accessorKey: 'legalName',
        header: t('customers.companies.detail.fields.legalName', 'Legal name'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.profile', 'Profile'),
          hidden: true,
          filterKey: 'company_profile.legal_name',
          filterGroup: t('customers.columnGroups.profile', 'Profile'),
        },
        cell: ({ row }) => row.original.legalName || noValue,
      },
      {
        accessorKey: 'taxId',
        header: t('customers.companies.detail.fields.taxId', 'VAT ID'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.profile', 'Profile'),
          maxWidth: '180px',
        },
        cell: ({ row }) => row.original.taxId || noValue,
      },
      {
        accessorKey: 'brandName',
        header: t('customers.companies.detail.fields.brandName', 'Brand name'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.profile', 'Profile'),
          hidden: true,
          filterKey: 'company_profile.brand_name',
          filterGroup: t('customers.columnGroups.profile', 'Profile'),
        },
        cell: ({ row }) => row.original.brandName || noValue,
      },
      {
        accessorKey: 'domain',
        header: t('customers.companies.detail.fields.domain', 'Domain'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.profile', 'Profile'),
          hidden: true,
          filterKey: 'company_profile.domain',
          filterGroup: t('customers.columnGroups.profile', 'Profile'),
        },
        cell: ({ row }) => row.original.domain || noValue,
      },
      {
        accessorKey: 'websiteUrl',
        header: t('customers.companies.detail.fields.website', 'Website'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.profile', 'Profile'),
          hidden: true,
          filterKey: 'company_profile.website_url',
          filterGroup: t('customers.columnGroups.profile', 'Profile'),
        },
        cell: ({ row }) => row.original.websiteUrl || noValue,
      },
      {
        accessorKey: 'industry',
        header: t('customers.companies.detail.fields.industry', 'Industry'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.profile', 'Profile'),
          hidden: true,
          filterKey: 'company_profile.industry',
          filterGroup: t('customers.columnGroups.profile', 'Profile'),
        },
        cell: ({ row }) => row.original.industry || noValue,
      },
      {
        accessorKey: 'sizeBucket',
        header: t('customers.companies.detail.fields.sizeBucket', 'Company size'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.profile', 'Profile'),
          hidden: true,
          filterKey: 'company_profile.size_bucket',
          filterGroup: t('customers.columnGroups.profile', 'Profile'),
        },
        cell: ({ row }) => row.original.sizeBucket || noValue,
      },
      {
        accessorKey: 'annualRevenue',
        header: t('customers.companies.detail.highlights.annualRevenue', 'Annual revenue'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.profile', 'Profile'),
          hidden: true,
          filterKey: 'company_profile.annual_revenue',
          filterType: 'number' as const,
          filterGroup: t('customers.columnGroups.profile', 'Profile'),
        },
        cell: ({ row }) => row.original.annualRevenue || noValue,
      },
      {
        accessorKey: 'description',
        header: t('customers.companies.detail.fields.description', 'Description'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.notes', 'Notes'),
          hidden: true,
          filterKey: 'description',
          filterGroup: t('customers.columnGroups.notes', 'Notes'),
        },
        cell: ({ row }) => row.original.description || noValue,
      },
    ]

    const customColumns = customFieldDefs
      .filter((def) => supportsCustomFieldColumn(def))
      .map<ColumnDef<CompanyRow>>((def) => ({
        accessorKey: `cf_${def.key}`,
        header: def.label || def.key,
        enableSorting: true,
        meta: {
          columnChooserGroup: def.group?.title ?? t('ui.columnChooser.customFieldsGroup', 'Custom Fields'),
          filterGroup: def.group?.title ?? t('ui.columnChooser.customFieldsGroup', 'Custom Fields'),
          filterType: mapCustomFieldKindToFilterType(def.kind),
          filterOptions: normalizeCustomFieldFilterOptions(def.options),
          hidden: def.listVisible === false,
          maxWidth: '220px',
        },
        cell: ({ getValue }) => renderCustomFieldCell(getValue()),
      }))

    return applyCustomerListColumnSorting([...baseColumns, ...customColumns])
  }, [customFieldDefs, dictionaryMaps, dictionaryOptions, loadOwnerFilterOptions, locale, resolvedOwnerFilterOptions, t])

  const { advancedFilterFields: discoveredFields } = useAutoDiscoveredFields({ columns, customFieldDefs })
  const advancedFilterFields = React.useMemo(() => discoveredFields.map((field) =>
    field.key === COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD
      ? { ...field, label: t('customers.companies.relationshipTypes.list.filter') }
      : field,
  ), [discoveredFields, t])

  // Sync auto-discovered fields into the `filterPanel` declared at the top of
  // the component. See the comment on the `panelFields` state for why this
  // late-binding is safe. Bail out by content (field-key list) — every render
  // of `useAutoDiscoveredFields` produces fresh `FilterFieldDef` object refs
  // even when the set of fields hasn't actually changed, so a naive reference
  // setState would loop ("Maximum update depth exceeded").
  React.useEffect(() => {
    setPanelFields((prev) => {
      if (prev === advancedFilterFields) return prev
      if (prev.length === advancedFilterFields.length) {
        let same = true
        for (let i = 0; i < prev.length; i++) {
          if (prev[i].key !== advancedFilterFields[i].key) { same = false; break }
        }
        if (same) return prev
      }
      return advancedFilterFields
    })
  }, [advancedFilterFields])

  const companiesPresets = React.useMemo<FilterPreset[]>(() => makeCompaniesPresets(), [])

  return (
    <Page>
      <PageBody>
        {dictionaryLoadFailed ? (
          <ErrorMessage
            className="mb-4"
            label={t('customers.companies.list.dictionaryLoadError')}
            action={(
              <Button type="button" size="sm" variant="outline" onClick={retryDictionaries}>
                {t('customers.companies.detail.error.retry')}
              </Button>
            )}
          />
        ) : null}
        <DataTableWithFieldDefinitions<CompanyRow>
          error={loadError}
          stickyFirstColumn
          stickyActionsColumn
          title={t('customers.companies.list.title')}
          titleHeadingLevel={1}
          refreshButton={{
            label: t('customers.companies.list.actions.refresh'),
            onRefresh: () => { setSearch(''); setPage(1); handleRefresh() },
          }}
          actions={canManageCompanies ? (
            <Button asChild>
              <Link href="/backend/customers/companies/create">
                {t('customers.companies.list.actions.new')}
              </Link>
            </Button>
          ) : undefined}
          columns={columns}
          columnChooser={{ auto: true }}
          data={rows}
          exporter={exportConfig}
          searchValue={search}
          onSearchChange={handleSearchChange}
          searchPlaceholder={t('customers.companies.list.searchPlaceholder')}
          entityIds={FIELD_DEFINITION_ENTITY_IDS}
          definitions={fieldDefinitions}
          onRowClick={(row) => router.push(`/backend/customers/companies-v2/${row.id}`)}
          perspective={{ tableId: extensionPoints.hosts.companiesTable.tableId }}
          sortable
          manualSorting
          sorting={sorting}
          onSortingChange={handleSortingChange}
          bulkActions={canManageCompanies ? [
            {
              id: 'delete',
              label: t('customers.companies.list.actions.bulkDelete', 'Delete selected'),
              destructive: true,
              onExecute: handleBulkDelete,
            },
          ] : undefined}
          rowActions={(row) => (
            <RowActions
              items={[
                {
                  id: 'view',
                  label: t('customers.companies.list.actions.view'),
                  onSelect: () => { router.push(`/backend/customers/companies-v2/${row.id}`) },
                },
                {
                  id: 'open-new-tab',
                  label: t('customers.companies.list.actions.openInNewTab'),
                  onSelect: () => window.open(`/backend/customers/companies-v2/${row.id}`, '_blank', 'noopener'),
                },
                ...(canManageCompanies ? [{
                  id: 'delete',
                  label: t('customers.companies.list.actions.delete'),
                  destructive: true,
                  onSelect: () => handleDelete(row),
                }] : []),
              ]}
            />
          )}
          advancedFilter={{
            auto: true,
            value: filterPanel.tree,
            onChange: filterPanel.setTree,
            onApply: () => filterPanel.flush(),
            onClear: handleAdvancedFilterClear,
            triggerRef: filtersTriggerRef,
            externalPopover: true,
            onTriggerClick: () => setFiltersOpen((prev) => !prev),
            onApplyTree: (tree) => {
              filterPanel.replaceTree(tree)
              setPage(1)
            },
          }}
          activeFilterChips={(
            <>
              <ActiveFilterChips
                tree={filterPanel.appliedTree}
                fields={advancedFilterFields}
                popoverOpen={filtersOpen}
                onRemoveNode={(id) => filterPanel.dispatch({ type: 'removeNode', nodeId: id })}
                onOpen={() => setFiltersOpen(true)}
              />
              {treeToFlat(advancedFilterState).conditions.some((rule) => rule.field === 'relationship_health') ? (
                <p className="px-4 py-2 text-sm text-muted-foreground">{t('customers.relationshipHealth.filterHelp')}</p>
              ) : null}
            </>
          )}
          filterAwareEmptyState={{
            active: advancedFilterState.root.children.length > 0,
            entityNamePlural: t('customers.companies.entityPlural', 'companies'),
            canRemoveLast: filterPanel.tree.root.children.length > 0,
            onClearAll: handleAdvancedFilterClear,
            onRemoveLast: () => filterPanel.dispatch({ type: 'removeLast' }),
          }}
          emptyState={(
            <ListEmptyState
              entityName={t('customers.companies.entityPlural', 'companies')}
              createHref={canManageCompanies ? '/backend/customers/companies/create' : undefined}
              createLabel={canManageCompanies ? t('customers.companies.list.actions.new') : undefined}
            />
          )}
          virtualized
          pagination={{ page, pageSize, total, totalPages, totalIsCapped, onPageChange: setPage, pageSizeOptions: [10, 25, 50, 100], onPageSizeChange: handlePageSizeChange, cacheStatus }}
          isLoading={isLoading || customFieldDefsLoading}
        />
        <AdvancedFilterPanel
          fields={advancedFilterFields}
          value={filterPanel.tree}
          onChange={filterPanel.setTree}
          onApply={filterPanel.flush}
          onClear={handleAdvancedFilterClear}
          onFlush={filterPanel.flush}
          pendingErrors={filterPanel.pendingErrors}
          userId={currentUserId}
          presets={companiesPresets}
          open={filtersOpen}
          onOpenChange={setFiltersOpen}
          triggerRef={filtersTriggerRef}
          savedFilterStorageKey="customers.companies.list"
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
