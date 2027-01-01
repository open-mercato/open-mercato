"use client"

import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { pipelinesQueryOptions } from '../../../components/pipelineQueries'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import type { FilterDef } from '@open-mercato/ui/backend/FilterOverlay'
import { useInjectionDataWidgets } from '@open-mercato/ui/backend/injection/useInjectionDataWidgets'
import { DataTableInjectionSpots } from '@open-mercato/ui/backend/injection/spotIds'
import { DataTable, type DataTableExportFormat, withDataTableNamespaces } from '@open-mercato/ui/backend/DataTable'
import type { AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { createEmptyTree, makeRuleTree, makeMultiRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { mapDictionaryColorToTone, serializeTree, type FilterFieldDef, type FilterOption as AdvancedFilterOption } from '@open-mercato/shared/lib/query/advanced-filter'
import {
  collectDealTypeFilterTokens,
  extractDealListIdsFromParams,
  readDealListFilterTreeFromParams,
  readHasExpectedCloseAtParam,
} from '../../../lib/dealsListHref'
import { useCurrentUserId } from '@open-mercato/ui/backend/utils/useCurrentUserId'
import { useBackendChrome, useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { buildCrudExportUrl, createCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { groupBulkDeleteFailures, runBulkDelete } from '@open-mercato/ui/backend/utils/bulkDelete'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { coalesceLastOperations } from '@open-mercato/ui/backend/operations/store'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { Avatar, AvatarStack } from '@open-mercato/ui/primitives/avatar'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { Briefcase, AlertTriangle, X } from 'lucide-react'
import { isLostDealStatus, isWonDealStatus } from '../../../lib/dealStatus'
import { useDealStatusVocabulary } from '../../../components/hooks/useDealStatusVocabulary'
import { ErrorMessage } from '@open-mercato/ui/backend/detail/ErrorMessage'
import { formatRelativeTime } from '@open-mercato/shared/lib/time'
import { useRegisteredComponent } from '@open-mercato/ui/backend/injection/useRegisteredComponent'
import {
  ViewTabsRow,
  VIEW_TABS_ROW_COMPONENT_ID,
  type ViewTabsRowProps,
} from './pipeline/components/ViewTabsRow'
import { DealsKpiStrip } from '../../../components/DealsKpiStrip'
import { E } from '#generated/entities.ids.generated'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { format } from 'date-fns/format'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate, todayInZone, toUtcDateInputValue } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import {
  DictionaryValue,
  dictionaryValueAppearance,
  type CustomerDictionaryKind,
  type CustomerDictionaryMap,
} from '../../../lib/dictionaries'
import { DEAL_TYPE_FILTER_FIELD, DEAL_TYPE_ROUTE_KIND } from '../../../lib/dealTypeConstants'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { getDealTypeFilterOptions, isCustomerDictionaryOrganizationRequired } from '../../../components/detail/utils'
import {
  ensureCustomerDictionary,
  invalidateCustomerDictionary,
  type CustomerDictionaryQueryData,
} from '../../../components/detail/hooks/useCustomerDictionary'
import {
  useCustomFieldDefs,
} from '@open-mercato/ui/backend/utils/customFieldDefs'
import {
  mapCustomFieldKindToFilterType,
  normalizeCustomFieldFilterOptions,
  supportsCustomFieldColumn,
} from '@open-mercato/ui/backend/utils/customFieldColumns'
import { CollectionPreviewCell, normalizeCollectionLabels } from '../../../components/list/CollectionPreviewCell'
import { useAutoDiscoveredFields } from '@open-mercato/ui/backend/utils/useAutoDiscoveredFields'
import { useAdvancedFilterTree } from '@open-mercato/ui/backend/hooks/useAdvancedFilter'
import { AdvancedFilterPanel } from '@open-mercato/ui/backend/filters/AdvancedFilterPanel'
import { ActiveFilterChips } from '@open-mercato/ui/backend/filters/ActiveFilterChips'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import type { FilterPreset } from '@open-mercato/ui/backend/filters/QuickFilters'
import {
  ensureCurrentUserFilterOption,
  fetchCurrentUserName,
  fetchAssignableStaffMembers,
  mapAssignableStaffToFilterOptions,
} from '../../../lib/assignableStaff'
import { expandCreatedAtDayRules } from '../../../lib/createdAtDayFilter'
import { getUserTimeZone } from '../../../lib/localDay'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { UserCircle2 } from 'lucide-react'
import { ReassignOwnerDialog } from './components/ReassignOwnerDialog'
import type { BulkActionExecuteResult } from '@open-mercato/ui/backend/DataTable'
import { requestBulkOwnerReassignment, buildReassignOwnerSuccess } from '../../../lib/reassignDealOwner'
import { buildDealDuplicatePayload, formatDealDuplicateTitle } from '../../../lib/duplicateDeal'
import { formatCalendarDay } from '../../../lib/displayDate'

const logger = createLogger('customers')

function makeDealsPresets(): FilterPreset[] {
  return [
    {
      id: 'my-deals',
      labelKey: 'customers.deals.presets.myDeals',
      requiresUser: true,
      build: ({ userId }) => makeRuleTree({ field: 'owner_user_id', operator: 'is', value: userId }),
    },
    {
      id: 'closing-month',
      labelKey: 'customers.deals.presets.closingMonth',
      iconName: 'clock',
      build: ({ now }) => {
        const [year, month] = todayInZone(undefined, now).split('-').map(Number)
        const start = format(new Date(year, month - 1, 1), 'yyyy-MM-dd')
        const end = format(new Date(year, month, 0), 'yyyy-MM-dd')
        return makeRuleTree({ field: 'expected_close_at', operator: 'between', value: [start, end] })
      },
    },
    // The Deal entity has no dedicated "at risk" or health-score field — `customer_deals`
    // exposes only `status` (open/win/lost/closed/in_progress, dictionary-driven) and
    // `closure_outcome`. Rather than fabricate a mapping, the "At risk" preset is omitted
    // until the data model exposes a first-class signal.
    {
      id: 'won-quarter',
      labelKey: 'customers.deals.presets.wonQuarter',
      build: ({ now }) => {
        const [year, month] = todayInZone(undefined, now).split('-').map(Number)
        const quarter = Math.floor((month - 1) / 3)
        const start = format(new Date(year, quarter * 3, 1), 'yyyy-MM-dd')
        return makeMultiRuleTree([
          { field: 'status', operator: 'is', value: 'win' },
          { field: 'expected_close_at', operator: 'is_after', value: start },
        ], 'and')
      },
    },
  ]
}

type DealRow = {
  id: string
  title: string
  status?: string | null
  dealType?: string | null
  pipelineStage?: string | null
  pipelineStageId?: string | null
  pipelineId?: string | null
  valueAmount?: number | string | null
  valueCurrency?: string | null
  probability?: number | null
  expectedCloseAt?: string | null
  last_contacted_at?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  ownerUserId?: string | null
  companies: { id: string; label: string }[]
  people: { id: string; label: string }[]
} & Record<string, unknown>

type DealsResponse = {
  items?: Array<Record<string, unknown>>
  total?: number
  totalPages?: number
  totalIsCapped?: boolean
}

type FilterOption = { value: string; label: string }
type DictionaryOptionWithTone = AdvancedFilterOption & FilterOption

type DictionaryKey = Extract<CustomerDictionaryKind, 'deal-statuses' | 'pipeline-stages' | typeof DEAL_TYPE_ROUTE_KIND>

const PAGE_SIZE = 20
const INJECTED_FILTER_ALL_VALUE = '__all__'
const KNOWN_DEAL_LIST_URL_PARAMS = new Set([
  'page',
  'search',
  'personId',
  'companyId',
  'needsAttention',
  'hasExpectedCloseAt',
])
function formatDateValue(value: string | null | undefined, fallback: string, locale?: string): string {
  if (!value) return fallback
  return formatDisplayDate(value, locale) ?? fallback
}

const STATUS_BADGE_VARIANTS: ReadonlySet<StatusBadgeVariant> = new Set([
  'success',
  'warning',
  'error',
  'info',
  'neutral',
])

function coerceStatusBadgeVariant(
  tone: ReturnType<typeof mapDictionaryColorToTone>,
): StatusBadgeVariant {
  if (tone && STATUS_BADGE_VARIANTS.has(tone as StatusBadgeVariant)) {
    return tone as StatusBadgeVariant
  }
  return 'neutral'
}

const groupedAmountFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })

function formatGroupedAmount(amount: number | string | null | undefined): string | null {
  if (amount == null || !Number.isFinite(Number(amount))) return null
  return groupedAmountFormatter.format(Number(amount))
}

export default function CustomersDealsPage() {
  const t = useT()
  const { payload: chrome } = useBackendChrome()
  const canManageDeals = hasFeature(chrome?.grantedFeatures, 'customers.deals.manage')
  // Resolved through the component registry so downstream apps can hide a view
  // (or replace the whole switcher) without forking this page.
  const DealsViewTabsRow = useRegisteredComponent<ViewTabsRowProps>(
    VIEW_TABS_ROW_COMPONENT_ID,
    ViewTabsRow,
  )
  const locale = useLocale()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const scopeVersion = useOrganizationScopeVersion()
  const { vocabulary: dealStatusVocabulary, isLoading: vocabularyLoading, isError: vocabularyError } = useDealStatusVocabulary()
  const { data: customFieldDefs = [], isLoading: customFieldDefsLoading, refetch: refetchCustomFieldDefs } = useCustomFieldDefs([E.customers.customer_deal], {
    keyExtras: [scopeVersion],
  })
  const queryClient = useQueryClient()

  const { widgets: filterWidgets, isLoading: filterWidgetsLoading } = useInjectionDataWidgets(DataTableInjectionSpots.filters(extensionPoints.hosts.dealsTable.tableId))
  const hasUnknownUrlParam = React.useMemo(() => {
    if (!searchParams) return false
    for (const [key] of searchParams.entries()) {
      if (!KNOWN_DEAL_LIST_URL_PARAMS.has(key) && !key.startsWith('filter[')) {
        return true
      }
    }
    return false
  }, [searchParams])
  const waitForFilterWidgets = filterWidgetsLoading && hasUnknownUrlParam
  const injectedFilters = React.useMemo<FilterDef[]>(() => {
    const filters = new Map<string, FilterDef>()
    for (const widget of filterWidgets) {
      if (!('filters' in widget)) continue
      for (const definition of widget.filters ?? []) {
        if (definition.strategy !== 'server' || definition.type !== 'select') continue
        const id = definition.queryParam ?? definition.id
        if (filters.has(id)) continue
        filters.set(id, {
          id,
          label: t(definition.label, definition.label),
          type: 'select',
          options: definition.options?.map((option) => ({ ...option, label: t(option.label, option.label) })),
        })
      }
    }
    return Array.from(filters.values())
  }, [filterWidgets, t])
  const [injectedFilterValues, setInjectedFilterValues] = React.useState<Record<string, unknown>>(() => Object.fromEntries(searchParams ?? []))
  const injectedParams = React.useMemo(() => {
    const params = new URLSearchParams()
    for (const filter of injectedFilters) {
      const value = injectedFilterValues[filter.id]
      if (typeof value === 'string' && value.trim()) params.set(filter.id, value)
      else if (typeof value === 'boolean') params.set(filter.id, String(value))
    }
    return params.toString()
  }, [injectedFilters, injectedFilterValues])

  const [rows, setRows] = React.useState<DealRow[]>([])
  const [page, setPage] = React.useState(() => {
    const raw = Number(searchParams?.get('page') ?? '1')
    return Number.isFinite(raw) && raw > 0 ? raw : 1
  })
  const [pageSize, setPageSize] = React.useState(PAGE_SIZE)
  const [sorting, setSorting] = React.useState<import('@tanstack/react-table').SortingState>([])
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [search, setSearch] = React.useState(() => searchParams?.get('search')?.trim() ?? '')
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [pendingDeleteId, setPendingDeleteId] = React.useState<string | null>(null)
  const [pendingDuplicateId, setPendingDuplicateId] = React.useState<string | null>(null)
  const [needsAttentionOnly, setNeedsAttentionOnly] = React.useState(() => searchParams?.get('needsAttention') === 'true')
  const [hasExpectedCloseAt, setHasExpectedCloseAt] = React.useState<boolean | null>(() => readHasExpectedCloseAtParam(searchParams))
  // One-shot URL hydration used as the hook's initial value. The hook is the
  // single source of truth from this point on — the page MUST NOT keep a
  // parallel `useState<AdvancedFilterTree>` (see spec "Migration & Backward
  // Compatibility" → state ownership).
  const initialFilterTree = React.useMemo<AdvancedFilterTree>(
    () => readDealListFilterTreeFromParams(searchParams),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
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
  const [cacheStatus, setCacheStatus] = React.useState<'hit' | 'miss' | null>(null)

  const initialPersonIds = React.useMemo(
    () => extractDealListIdsFromParams(searchParams, 'personId'),
    [searchParams],
  )
  const initialCompanyIds = React.useMemo(
    () => extractDealListIdsFromParams(searchParams, 'companyId'),
    [searchParams],
  )

  const [selectedPersonIds, setSelectedPersonIds] = React.useState<string[]>(initialPersonIds)
  const [selectedCompanyIds, setSelectedCompanyIds] = React.useState<string[]>(initialCompanyIds)

  const [dictionaryState, setDictionaryState] = React.useState<{
    scopeVersion: number
    data: Partial<Record<DictionaryKey, CustomerDictionaryQueryData>>
  }>({ scopeVersion, data: {} })
  React.useEffect(() => {
    let cancelled = false
    async function fetchDictionaryEntries(kind: DictionaryKey) {
      const data = await ensureCustomerDictionary(queryClient, kind, scopeVersion).catch((error: unknown) => {
        if (!isCustomerDictionaryOrganizationRequired(error)) {
          reportTelemetryError(error, { module: 'customers', code: 'customers.deals_list_dictionary_failed' })
        }
        return undefined
      })
      if (cancelled) return
      setDictionaryState((previous) => ({
        scopeVersion,
        data: { ...(previous.scopeVersion === scopeVersion ? previous.data : {}), [kind]: data },
      }))
    }
    void fetchDictionaryEntries('deal-statuses')
    void fetchDictionaryEntries('pipeline-stages')
    void fetchDictionaryEntries(DEAL_TYPE_ROUTE_KIND)
    return () => { cancelled = true }
  }, [queryClient, reloadToken, scopeVersion])
  const dictionaries = dictionaryState.scopeVersion === scopeVersion ? dictionaryState.data : undefined
  const dealTypeEntries = dictionaries?.[DEAL_TYPE_ROUTE_KIND]?.entries
  const dictionaryMaps = React.useMemo<Record<DictionaryKey, CustomerDictionaryMap>>(() => {
    const dealTypeMap: CustomerDictionaryMap = Object.create(null)
    for (const entry of dealTypeEntries ?? []) dealTypeMap[entry.value] = entry
    return {
      'deal-statuses': dictionaries?.['deal-statuses']?.map ?? {},
      'pipeline-stages': dictionaries?.['pipeline-stages']?.map ?? {},
      [DEAL_TYPE_ROUTE_KIND]: dealTypeMap,
    }
  }, [dealTypeEntries, dictionaries])
  const dealTypeFilterOptions = React.useMemo(
    () => getDealTypeFilterOptions(
      dealTypeEntries ?? [],
      [...rows.map((row) => row.dealType), ...collectDealTypeFilterTokens(advancedFilterState)],
      t('customers.deals.dealType.notInList'),
    ),
    [advancedFilterState, dealTypeEntries, rows, t],
  )
  const dictionaryOptions = React.useMemo(() => {
    const toOptions = (map?: CustomerDictionaryMap | null): DictionaryOptionWithTone[] =>
      Object.values(map ?? {})
        .map((entry) => {
          const tone = mapDictionaryColorToTone(entry.color)
          const option: DictionaryOptionWithTone = { value: entry.value, label: entry.label }
          if (tone) option.tone = tone
          return option
        })
        .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
    return {
      dealStatuses: toOptions(dictionaryMaps['deal-statuses']),
      pipelineStages: toOptions(dictionaryMaps['pipeline-stages']),
    }
  }, [dictionaryMaps])

  const pipelinesQuery = useQuery(pipelinesQueryOptions<{ id: string; name: string }>(scopeVersion))
  const pipelineNames = React.useMemo(() => {
    const map: Record<string, string> = {}
    for (const pipeline of pipelinesQuery.data ?? []) {
      if (pipeline.id && pipeline.name) map[pipeline.id] = pipeline.name
    }
    return map
  }, [pipelinesQuery.data])

  const handleSearchChange = React.useCallback((value: string) => {
    setSearch(value.trim())
    setPage(1)
  }, [])

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams(injectedParams)
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    if (sorting.length > 0) {
      params.set('sort', sorting[0].id)
      params.set('order', sorting[0].desc ? 'desc' : 'asc')
    }
    if (search.trim().length) params.set('search', search.trim())
    if (selectedPersonIds.length) params.set('personId', selectedPersonIds.join(','))
    if (selectedCompanyIds.length) params.set('companyId', selectedCompanyIds.join(','))
    if (needsAttentionOnly) params.set('needsAttention', 'true')
    if (hasExpectedCloseAt !== null) params.set('hasExpectedCloseAt', hasExpectedCloseAt ? 'true' : 'false')
    const advancedParams = serializeTree(expandCreatedAtDayRules(advancedFilterState, getUserTimeZone()))
    for (const [key, val] of Object.entries(advancedParams)) {
      params.set(key, val)
    }
    return params.toString()
  }, [advancedFilterState, injectedParams, hasExpectedCloseAt, needsAttentionOnly, page, pageSize, search, selectedCompanyIds, selectedPersonIds, sorting])

  const currentParams = React.useMemo(
    () => Object.fromEntries(new URLSearchParams(queryParams)),
    [queryParams],
  )

  const exportConfig = React.useMemo(() => ({
    view: {
      getUrl: (format: DataTableExportFormat) =>
        buildCrudExportUrl('customers/deals', { ...currentParams, exportScope: 'view' }, format),
    },
    full: {
      getUrl: (format: DataTableExportFormat) =>
        buildCrudExportUrl('customers/deals', { ...currentParams, exportScope: 'full', all: 'true' }, format),
    },
  }), [currentParams])

  React.useEffect(() => {
    if (waitForFilterWidgets) return
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      setIsLoading(true)
      setCacheStatus(null)
      try {
        const fallback: DealsResponse = { items: [], total: 0, totalPages: 1 }
        const call = await apiCall<DealsResponse>(`/api/customers/deals?${queryParams}`, { signal }, { fallback })
        if (!call.ok) {
          if (signal.aborted) return
          setLoadFailed(true)
          const payload = call.result as { error?: string } | undefined
          flash(typeof payload?.error === 'string' ? payload.error : t('customers.deals.list.error.load'), 'error')
          return
        }
        const payload = call.result ?? fallback
        if (signal.aborted) return
        setLoadFailed(false)
        setCacheStatus(call.cacheStatus ?? null)
        const items = Array.isArray(payload.items) ? payload.items : []
        const mapped = items
          .map((item) => mapDeal(item as Record<string, unknown>))
          .filter((row): row is DealRow => !!row)
        setRows(mapped)
        setTotal(typeof payload.total === 'number' ? payload.total : mapped.length)
        setTotalPages(typeof payload.totalPages === 'number' ? payload.totalPages : 1)
        setTotalIsCapped(payload.totalIsCapped === true)
      } catch (err) {
        if (!signal.aborted) {
          setLoadFailed(true)
          flash(err instanceof Error ? err.message : t('customers.deals.list.error.load'), 'error')
        }
      } finally {
        if (!signal.aborted) setIsLoading(false)
      }
    }
    load()
    return () => { controller.abort() }
  }, [waitForFilterWidgets, queryParams, reloadToken, scopeVersion, t])

  React.useEffect(() => {
    // A capped totalPages is a floor — pages past it hold reachable rows, so
    // clamping would bounce a deep-linked user off data that exists.
    if (!totalIsCapped && totalPages > 0 && page > totalPages) {
      setPage(totalPages)
    }
  }, [page, totalPages, totalIsCapped])

  const queryRef = React.useRef(searchParams?.toString() ?? '')
  React.useEffect(() => {
    if (!pathname || waitForFilterWidgets) return
    const params = new URLSearchParams(injectedParams)
    if (search.trim().length) params.set('search', search.trim())
    if (selectedPersonIds.length) selectedPersonIds.forEach((id) => params.append('personId', id))
    if (selectedCompanyIds.length) selectedCompanyIds.forEach((id) => params.append('companyId', id))
    if (needsAttentionOnly) params.set('needsAttention', 'true')
    if (hasExpectedCloseAt !== null) params.set('hasExpectedCloseAt', hasExpectedCloseAt ? 'true' : 'false')
    if (page > 1) params.set('page', String(page))
    const advancedParams = serializeTree(advancedFilterState)
    for (const [key, val] of Object.entries(advancedParams)) {
      params.set(key, val)
    }
    const next = params.toString()
    if (queryRef.current === next) return
    queryRef.current = next
    router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false })
  }, [waitForFilterWidgets, pathname, router, injectedParams, page, search, selectedPersonIds, selectedCompanyIds, needsAttentionOnly, hasExpectedCloseAt, advancedFilterState])

  const handleRefresh = React.useCallback(() => {
    void Promise.all([
      invalidateCustomerDictionary(queryClient, 'deal-statuses'),
      invalidateCustomerDictionary(queryClient, DEAL_TYPE_ROUTE_KIND),
      invalidateCustomerDictionary(queryClient, 'pipeline-stages'),
    ])
    void refetchCustomFieldDefs()
    setReloadToken((token) => token + 1)
  }, [queryClient, refetchCustomFieldDefs])

  const bulkMutationContextId = 'customers-deals-list:bulk-delete'
  const { runMutation: runBulkMutation, retryLastMutation: retryBulkMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: bulkMutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const singleMutationContextId = 'customers-deals-list:single-delete'
  const { runMutation: runSingleMutation, retryLastMutation: retrySingleMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: singleMutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const handleDeleteDeal = React.useCallback(
    async (dealId: string) => {
      if (pendingDeleteId) return
      const confirmed = await confirm({
        title: t(
          'customers.deals.list.deleteConfirm',
          'Delete this deal? This action cannot be undone.',
        ),
        variant: 'destructive',
      })
      if (!confirmed) return
      const lockVersion = rows.find((row) => row.id === dealId)?.updatedAt ?? null
      setPendingDeleteId(dealId)
      try {
        await runSingleMutation({
          operation: async () => {
            await withScopedApiRequestHeaders(
              buildOptimisticLockHeader(lockVersion),
              () => deleteCrud('customers/deals', {
                body: { id: dealId },
                errorMessage: t('customers.deals.list.deleteError', 'Failed to delete deal.'),
              }),
            )
          },
          context: {
            formId: singleMutationContextId,
            resourceKind: 'customers.deal',
            resourceId: dealId,
            retryLastMutation: retrySingleMutation,
          },
        })
        flash(t('customers.deals.list.deleteSuccess', 'Deal deleted.'), 'success')
        setRows((prev) => prev.filter((row) => row.id !== dealId))
        setTotal((prev) => Math.max(0, prev - 1))
        handleRefresh()
      } catch (err) {
        // A stale delete surfaces the unified conflict bar (via the guarded
        // mutation) — skip the generic error flash to avoid a double message (#2332).
        if (surfaceRecordConflict(err, t)) {
          handleRefresh()
          return
        }
        const message =
          err instanceof Error && err.message
            ? err.message
            : t('customers.deals.list.deleteError', 'Failed to delete deal.')
        flash(message, 'error')
      } finally {
        setPendingDeleteId(null)
      }
    },
    [confirm, handleRefresh, pendingDeleteId, retrySingleMutation, rows, runSingleMutation, singleMutationContextId, t],
  )

  const duplicateMutationContextId = 'customers-deals-list:duplicate'
  const { runMutation: runDuplicateMutation, retryLastMutation: retryDuplicateMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: duplicateMutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const handleDuplicateDeal = React.useCallback(
    async (row: DealRow) => {
      if (pendingDuplicateId) return
      const payload = buildDealDuplicatePayload(
        row,
        formatDealDuplicateTitle(row.title, (title) =>
          t('customers.deals.list.duplicateTitle', '{title} (copy)', { title }),
        ),
      )
      setPendingDuplicateId(row.id)
      try {
        await runDuplicateMutation({
          operation: async () => {
            await createCrud('customers/deals', payload, {
              errorMessage: t('customers.deals.list.duplicateError', 'Failed to duplicate deal.'),
            })
          },
          context: {
            formId: duplicateMutationContextId,
            resourceKind: 'customers.deal',
            resourceId: row.id,
            retryLastMutation: retryDuplicateMutation,
          },
        })
        flash(t('customers.deals.list.duplicateSuccess', 'Deal duplicated.'), 'success')
        handleRefresh()
      } catch (err) {
        const message =
          err instanceof Error && err.message
            ? err.message
            : t('customers.deals.list.duplicateError', 'Failed to duplicate deal.')
        flash(message, 'error')
      } finally {
        setPendingDuplicateId(null)
      }
    },
    [handleRefresh, pendingDuplicateId, retryDuplicateMutation, runDuplicateMutation, t],
  )

  const handlePageSizeChange = React.useCallback((newSize: number) => {
    setPageSize(newSize)
    setPage(1)
  }, [])

  const handleNeedsAttentionFilter = React.useCallback(() => {
    setNeedsAttentionOnly(true)
    setPage(1)
  }, [])

  const handleNeedsAttentionClear = React.useCallback(() => {
    setNeedsAttentionOnly(false)
    setPage(1)
  }, [])

  const closeDatePresenceLabel = hasExpectedCloseAt
    ? t('customers.deals.list.filters.hasCloseDate', 'Has close date')
    : t('customers.deals.list.filters.noCloseDate', 'No close date')

  const handleCloseDatePresenceClear = React.useCallback(() => {
    setHasExpectedCloseAt(null)
    setPage(1)
  }, [])

  // Bulk owner reassignment. The picker needs a user choice, so onExecute parks a resolver
  // and the dialog settles it: `false` on cancel keeps the selection, and the success shape
  // lets DataTable clear the selection and track the queued job in the top bar.
  const [reassignOwnerOpen, setReassignOwnerOpen] = React.useState(false)
  const [reassignOwnerRows, setReassignOwnerRows] = React.useState<DealRow[]>([])
  const [isReassigningOwner, setIsReassigningOwner] = React.useState(false)
  const reassignOwnerResolver = React.useRef<((result: BulkActionExecuteResult | false) => void) | null>(null)

  const settleReassignOwner = React.useCallback((result: BulkActionExecuteResult | false) => {
    const resolve = reassignOwnerResolver.current
    reassignOwnerResolver.current = null
    resolve?.(result)
  }, [])

  const handleBulkReassignOwner = React.useCallback(
    async (selectedRows: DealRow[]): Promise<BulkActionExecuteResult | false> => {
      if (!selectedRows.length) return false
      // A second invocation (double-click) would otherwise overwrite the parked resolver and
      // leave the first `onExecute` awaiting forever.
      settleReassignOwner(false)
      setReassignOwnerRows(selectedRows)
      setReassignOwnerOpen(true)
      return new Promise<BulkActionExecuteResult | false>((resolve) => {
        reassignOwnerResolver.current = resolve
      })
    },
    [settleReassignOwner],
  )

  const handleReassignOwnerCancel = React.useCallback(() => {
    setReassignOwnerOpen(false)
    settleReassignOwner(false)
  }, [settleReassignOwner])

  const handleReassignOwnerConfirm = React.useCallback(
    async (ownerUserId: string) => {
      const ids = reassignOwnerRows.map((row) => row.id)
      if (!ids.length) {
        setReassignOwnerOpen(false)
        settleReassignOwner(false)
        return
      }
      setIsReassigningOwner(true)
      let progressJobId: string | null = null
      try {
        await runBulkMutation({
          operation: async () => {
            const outcome = await requestBulkOwnerReassignment({
              ids,
              ownerUserId,
              errorMessage: t(
                'customers.deals.list.bulkReassignOwner.error',
                'Failed to start bulk owner update.',
              ),
            })
            progressJobId = outcome.progressJobId
          },
          context: {
            formId: bulkMutationContextId,
            resourceKind: 'customers.deals.bulk_owner',
            retryLastMutation: retryBulkMutation,
          },
        })
      } catch (error) {
        logger.error('customers.deals.list bulk owner update failed', { err: error })
        setIsReassigningOwner(false)
        setReassignOwnerOpen(false)
        // `runBulkMutation` already surfaced the failure. Returning a message here would make
        // DataTable flash a second error toast for the same event, so settle silently.
        settleReassignOwner({ ok: false })
        return
      }
      setIsReassigningOwner(false)
      setReassignOwnerOpen(false)
      // DataTable returns right after clearing the selection when a progressJobId is present,
      // so it never calls the refresh hook — reload the rows here instead.
      handleRefresh()
      settleReassignOwner(buildReassignOwnerSuccess({
        ids,
        progressJobId,
        message: t('customers.deals.list.bulkReassignOwner.queued', 'Bulk owner update started ({count} deals).', {
          count: ids.length,
        }),
      }))
    },
    [bulkMutationContextId, handleRefresh, reassignOwnerRows, retryBulkMutation, runBulkMutation, settleReassignOwner, t],
  )

  const handleBulkDelete = React.useCallback(async (selectedRows: DealRow[]) => {
    const confirmed = await confirm({
      title: t('customers.deals.list.bulkDelete.title', 'Delete {count} deals?', { count: selectedRows.length }),
      description: t('customers.deals.list.bulkDelete.description', 'This action cannot be undone.'),
      variant: 'destructive',
    })
    if (!confirmed) return false

    const { succeeded, failures } = await runBulkMutation({
      operation: async () =>
        runBulkDelete(
          selectedRows,
          async (row) => {
            await deleteCrud('customers/deals', {
              body: { id: row.id },
              errorMessage: t('customers.deals.list.deleteError', 'Failed to delete deal.'),
            })
          },
          {
            fallbackErrorMessage: t('customers.deals.list.deleteError', 'Failed to delete deal.'),
            logTag: 'customers.deals.list',
            progress: {
              jobType: 'customers.deals.bulk_delete',
              name: t('customers.deals.list.bulkDelete.progressName', 'Delete selected deals'),
              description: t(
                'customers.deals.list.bulkDelete.progressDescription',
                '{count} deals selected for deletion',
                { count: selectedRows.length },
              ),
              meta: { source: 'customers.deals.list' },
            },
          },
        ),
      context: {
        formId: bulkMutationContextId,
        resourceKind: 'customers.deal',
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
          commandId: 'customers.deals.delete',
          actionLabel: t('customers.deals.list.bulkDelete.operationLabel', 'Delete {count} deals', { count: succeeded.length }),
          resourceKind: 'customers.deal',
        })
      }
      if (failures.length === 0) {
        flash(
          t('customers.deals.list.bulkDelete.success', '{count} deals deleted', { count: succeeded.length }),
          'success',
        )
      } else {
        flash(
          t('customers.deals.list.bulkDelete.partial', '{deleted} of {total} deals deleted; {failed} failed', {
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
            'customers.deals.list.bulkDelete.failedGroup',
            '{count} deals could not be deleted: {message}',
            { count: group.count, message: group.sampleMessage },
          )
      flash(message, 'error')
    }

    return succeeded.length > 0
  }, [bulkMutationContextId, confirm, retryBulkMutation, runBulkMutation, t])

  const currentUserId = useCurrentUserId()
  const activeOrgId = useCurrentOrganization()?.id ?? null
  const staffEnabled = useModuleEnabled('staff') === true
  const [ownerFilterOptions, setOwnerFilterOptions] = React.useState<AdvancedFilterOption[]>([])
  // Single staff load drives both the owner FILTER options and the owner-name
  // map shared with the OWNER cell + the KPI strip (userId → display name).
  // No per-row fetch — see spec audit "Owner names" resolution.
  const [ownerNames, setOwnerNames] = React.useState<Record<string, string>>({})
  React.useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    void fetchAssignableStaffMembers('', { pageSize: 100, activeOrgId, staffEnabled, signal: controller.signal })
      .then((items) => {
        if (cancelled) return
        setOwnerFilterOptions(mapAssignableStaffToFilterOptions(items))
        const names: Record<string, string> = {}
        for (const item of items) {
          if (item.userId) names[item.userId] = item.displayName
        }
        setOwnerNames(names)
      })
      .catch(() => {
        if (cancelled) return
        setOwnerFilterOptions([])
        setOwnerNames({})
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [activeOrgId, scopeVersion, staffEnabled])
  React.useEffect(() => {
    if (!currentUserId || ownerNames[currentUserId]) return
    const controller = new AbortController()
    let cancelled = false
    void fetchCurrentUserName({ signal: controller.signal }).then((name) => {
      if (!cancelled && name) {
        setOwnerNames((current) => ({ [currentUserId]: name, ...current }))
      }
    })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [currentUserId, ownerNames])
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

  const { timeZone: displayTimeZone } = useDateLocaleSettings()
  const today = React.useMemo(() => todayInZone(displayTimeZone), [displayTimeZone])
  const isDealOverdue = React.useCallback(
    (row: DealRow): boolean => {
      const expectedCloseDay = toUtcDateInputValue(row.expectedCloseAt)
      return !!expectedCloseDay && expectedCloseDay < today && row.status === 'open'
    },
    [today],
  )

  const columns = React.useMemo<ColumnDef<DealRow>[]>(() => {
    const noValue = <span className="text-muted-foreground text-sm">{t('customers.deals.list.noValue')}</span>
    const unknownOwner = t('customers.deals.list.unknownOwner')

    const customColumns = customFieldDefs
      .filter((def) => supportsCustomFieldColumn(def))
      .map<ColumnDef<DealRow>>((def) => ({
        accessorKey: `cf_${def.key}`,
        header: def.label || def.key,
        meta: {
          columnChooserGroup: def.group?.title ?? t('ui.columnChooser.customFieldsGroup', 'Custom Fields'),
          filterGroup: def.group?.title ?? t('ui.columnChooser.customFieldsGroup', 'Custom Fields'),
          filterType: mapCustomFieldKindToFilterType(def.kind),
          filterOptions: normalizeCustomFieldFilterOptions(def.options),
          hidden: def.listVisible === false,
          maxWidth: '220px',
        },
        cell: ({ getValue }) => {
          const value = getValue()
          if (value == null) return noValue
          if (Array.isArray(value)) {
            const normalized = normalizeCollectionLabels(
              value
                .map((item) => {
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
                  ? t('customers.deals.list.booleanYes', 'Yes')
                  : t('customers.deals.list.booleanNo', 'No')}
              </span>
            )
          }
          const stringValue = typeof value === 'string' ? value.trim() : String(value)
          if (!stringValue) return noValue
          return <span className="text-sm">{stringValue}</span>
        },
      }))

    return [
      {
        accessorKey: 'title',
        header: t('customers.deals.list.columns.title'),
        meta: {
          alwaysVisible: true,
          columnChooserGroup: t('customers.columnGroups.basicInfo', 'Basic Info'),
          filterKey: 'title',
          filterGroup: t('customers.columnGroups.deal', 'Deal'),
          maxWidth: '280px',
        },
        cell: ({ row }) => (
          <div className="flex items-center gap-2 min-w-0">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <Briefcase className="h-4 w-4" />
            </span>
            <span className="font-medium text-foreground truncate">{row.original.title}</span>
            {isDealOverdue(row.original) ? (
              <AlertTriangle
                className="h-4 w-4 shrink-0 text-status-warning-text"
                aria-label={t('customers.deals.list.close.overdue')}
              />
            ) : null}
          </div>
        ),
      },
      {
        accessorKey: 'status',
        header: t('customers.deals.list.columns.status'),
        meta: {
          filterType: 'select' as const,
          filterOptions: dictionaryOptions.dealStatuses,
          columnChooserGroup: t('customers.columnGroups.basicInfo', 'Basic Info'),
          filterKey: 'status',
          filterGroup: t('customers.columnGroups.deal', 'Deal'),
        },
        cell: ({ row }) => {
          const status = row.original.status
          if (!status) return noValue
          const entry = dictionaryMaps['deal-statuses']?.[status]
          const label = entry?.label ?? status
          const variant = coerceStatusBadgeVariant(mapDictionaryColorToTone(entry?.color))
          return <StatusBadge variant={variant} dot>{label}</StatusBadge>
        },
      },
      {
        accessorKey: 'dealType',
        header: t('customers.deals.fields.dealType'),
        enableSorting: false,
        meta: {
          filterType: 'select' as const,
          filterKey: DEAL_TYPE_FILTER_FIELD,
          filterOptions: dealTypeFilterOptions,
          columnChooserGroup: t('customers.columnGroups.basicInfo'),
          filterGroup: t('customers.columnGroups.deal'),
        },
        cell: ({ row }) => (
          <DictionaryValue
            value={row.original.dealType}
            map={dictionaryMaps[DEAL_TYPE_ROUTE_KIND]}
            appearance={dictionaryValueAppearance(DEAL_TYPE_ROUTE_KIND)}
            fallback={noValue}
          />
        ),
      },
      {
        accessorKey: 'pipelineStage',
        header: t('customers.deals.list.columns.pipelineStage'),
        meta: {
          filterType: 'select' as const,
          filterOptions: dictionaryOptions.pipelineStages,
          columnChooserGroup: t('customers.columnGroups.pipeline', 'Pipeline'),
          filterKey: 'pipeline_stage',
          filterGroup: t('customers.columnGroups.deal', 'Deal'),
        },
        cell: ({ row }) => {
          const stage = row.original.pipelineStage
          if (!stage) return noValue
          const label = dictionaryMaps['pipeline-stages']?.[stage]?.label ?? stage
          return <span className="text-foreground">{label}</span>
        },
      },
      {
        accessorKey: 'pipelineId',
        header: t('customers.deals.list.columns.pipeline', 'Pipeline'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.pipeline', 'Pipeline'),
          filterKey: 'pipeline_id',
          filterGroup: t('customers.columnGroups.deal', 'Deal'),
          maxWidth: '220px',
        },
        cell: ({ row }) => {
          const name = row.original.pipelineId ? pipelineNames[row.original.pipelineId] : null
          return name ? <span className="text-sm">{name}</span> : noValue
        },
      },
      {
        accessorKey: 'valueAmount',
        header: t('customers.deals.list.columns.value'),
        meta: {
          filterType: 'number' as const,
          columnChooserGroup: t('customers.columnGroups.financial', 'Financial'),
          filterKey: 'value_amount',
          filterGroup: t('customers.columnGroups.deal', 'Deal'),
        },
        cell: ({ row }) => {
          const amount = formatGroupedAmount(row.original.valueAmount ?? null)
          if (amount === null) return noValue
          const currency = row.original.valueCurrency
          return (
            <div className="flex flex-col">
              <span className="font-medium text-foreground">{amount}</span>
              {currency ? <span className="text-xs text-muted-foreground">{currency}</span> : null}
            </div>
          )
        },
      },
      {
        accessorKey: 'probability',
        header: t('customers.deals.list.columns.probability'),
        meta: {
          filterType: 'number' as const,
          columnChooserGroup: t('customers.columnGroups.financial', 'Financial'),
          filterKey: 'probability',
          filterGroup: t('customers.columnGroups.deal', 'Deal'),
        },
        cell: ({ row }) => {
          const value = row.original.probability
          if (typeof value === 'number' && Number.isFinite(value)) {
            return <span className="font-medium text-foreground">{`${Math.min(Math.max(value, 0), 100)}%`}</span>
          }
          return noValue
        },
      },
      {
        accessorKey: 'expectedCloseAt',
        header: t('customers.deals.list.columns.expectedClose'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.dates', 'Dates'),
          filterKey: 'expected_close_at',
          filterGroup: t('customers.columnGroups.activity', 'Activity'),
          filterIconName: 'calendar',
        },
        cell: ({ row }) => {
          const expectedCloseAt = row.original.expectedCloseAt
          if (!expectedCloseAt) return noValue
          let subtitle: React.ReactNode = null
          if (isDealOverdue(row.original)) {
            subtitle = (
              <span className="text-xs text-status-error-text">{t('customers.deals.list.close.overdue')}</span>
            )
          } else if (!vocabularyLoading && !vocabularyError && isWonDealStatus(row.original.status, dealStatusVocabulary)) {
            subtitle = (
              <span className="text-xs text-muted-foreground">{t('customers.deals.list.close.won')}</span>
            )
          } else if (!vocabularyLoading && !vocabularyError && isLostDealStatus(row.original.status, dealStatusVocabulary)) {
            subtitle = (
              <span className="text-xs text-muted-foreground">{t('customers.deals.list.close.lost')}</span>
            )
          } else {
            const relative = formatRelativeTime(expectedCloseAt, { locale, translate: t })
            if (relative) {
              subtitle = <span className="text-xs text-muted-foreground">{relative}</span>
            }
          }
          return (
            <div className="flex flex-col">
              <span className="text-foreground">
                {formatCalendarDay(expectedCloseAt, locale) ?? t('customers.deals.list.noValue')}
              </span>
              {subtitle}
            </div>
          )
        },
      },
      {
        accessorKey: 'ownerUserId',
        header: t('customers.deals.list.columns.owner', 'Owner'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.crm', 'CRM'),
          filterType: 'select',
          filterOptions: resolvedOwnerFilterOptions,
          filterLoadOptions: loadOwnerFilterOptions,
          filterGroup: t('customers.columnGroups.crm', 'CRM'),
          filterIconName: 'user-round',
          filterKey: 'owner_user_id',
        },
        cell: ({ row }) => {
          const ownerUserId = row.original.ownerUserId
          if (!ownerUserId) return noValue
          const label = ownerNames[ownerUserId]?.trim() || unknownOwner
          return (
            <div className="flex items-center gap-2 min-w-0">
              <Avatar label={label} size="sm" />
              <span className="text-foreground truncate">{label}</span>
            </div>
          )
        },
      },
      {
        accessorKey: 'companies',
        header: t('customers.deals.list.columns.companies'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.associations', 'Associations'),
          filterable: false,
          filterGroup: t('customers.columnGroups.crm', 'CRM'),
          filterIconName: 'building-2',
          maxWidth: '220px',
          tooltipContent: (row: DealRow) =>
            normalizeCollectionLabels(
              row.companies.map((entry) => (entry.label && entry.label.trim().length ? entry.label : t('customers.deals.list.unnamedCompany'))),
            ).join(', '),
        },
        cell: ({ row }) => {
          const companies = row.original.companies
          if (!companies.length) return noValue
          const first = companies[0]
          const firstLabel =
            first.label && first.label.trim().length ? first.label : t('customers.deals.list.unnamedCompany')
          const overflow = companies.length - 1
          return (
            <div className="flex items-center gap-1.5 min-w-0">
              <Tag variant="neutral" className="max-w-36">
                <span className="truncate">{firstLabel}</span>
              </Tag>
              {overflow > 0 ? <Tag variant="neutral">{`+${overflow}`}</Tag> : null}
            </div>
          )
        },
      },
      {
        accessorKey: 'people',
        header: t('customers.deals.list.columns.people'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.associations', 'Associations'),
          filterable: false,
          filterGroup: t('customers.columnGroups.crm', 'CRM'),
          filterIconName: 'user-round',
          maxWidth: '220px',
          tooltipContent: (row: DealRow) =>
            normalizeCollectionLabels(
              row.people.map((entry) => (entry.label && entry.label.trim().length ? entry.label : t('customers.deals.list.unnamedPerson'))),
            ).join(', '),
        },
        cell: ({ row }) => {
          const people = row.original.people
          if (!people.length) return noValue
          const labels = normalizeCollectionLabels(
            people.map((person) =>
              person.label && person.label.trim().length ? person.label : t('customers.deals.list.unnamedPerson')),
          )
          const tooltip = labels.join(', ')
          return (
            <SimpleTooltip content={tooltip} side="top">
              <span className="inline-flex">
                <AvatarStack max={4} size="sm">
                  {people.map((person) => (
                    <Avatar
                      key={person.id}
                      label={person.label || t('customers.deals.list.unnamedPerson')}
                      size="sm"
                    />
                  ))}
                </AvatarStack>
              </span>
            </SimpleTooltip>
          )
        },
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
          return value === undefined ? null : formatDateValue(value, '—', locale)
        },
      },
      {
        accessorKey: 'createdAt',
        header: t('customers.deals.list.columns.createdAt'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.dates', 'Dates'),
          filterKey: 'created_at',
          filterGroup: t('customers.columnGroups.activity', 'Activity'),
          filterIconName: 'calendar',
        },
        cell: ({ row }) => (
          <span className="text-sm">
            {formatDateValue(row.original.createdAt ?? null, t('customers.deals.list.noValue'), locale)}
          </span>
        ),
      },
      {
        accessorKey: 'updatedAt',
        header: t('customers.deals.list.columns.updatedAt'),
        meta: {
          columnChooserGroup: t('customers.columnGroups.dates', 'Dates'),
          filterKey: 'updated_at',
          filterGroup: t('customers.columnGroups.activity', 'Activity'),
          filterIconName: 'calendar',
        },
        cell: ({ row }) => (
          <span className="text-sm">
            {formatDateValue(row.original.updatedAt ?? null, t('customers.deals.list.noValue'), locale)}
          </span>
        ),
      },
      ...customColumns,
    ]
  }, [customFieldDefs, dealTypeFilterOptions, dealStatusVocabulary, dictionaryMaps, dictionaryOptions, isDealOverdue, loadOwnerFilterOptions, locale, ownerNames, pipelineNames, resolvedOwnerFilterOptions, t, vocabularyError, vocabularyLoading])

  const { advancedFilterFields } = useAutoDiscoveredFields({ columns, customFieldDefs })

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

  const associationFilterFields = React.useMemo<FilterFieldDef[]>(() => {
    const personLabels = new Map<string, string>()
    const companyLabels = new Map<string, string>()
    for (const row of rows) {
      for (const person of row.people) {
        if (selectedPersonIds.includes(person.id) && person.label.trim().length > 0) {
          personLabels.set(person.id, person.label)
        }
      }
      for (const company of row.companies) {
        if (selectedCompanyIds.includes(company.id) && company.label.trim().length > 0) {
          companyLabels.set(company.id, company.label)
        }
      }
    }
    return [
      {
        key: 'people',
        label: t('customers.deals.list.columns.people', 'People'),
        type: 'select',
        options: selectedPersonIds.map((id) => ({ value: id, label: personLabels.get(id) ?? id })),
      },
      {
        key: 'companies',
        label: t('customers.deals.list.columns.companies', 'Companies'),
        type: 'select',
        options: selectedCompanyIds.map((id) => ({ value: id, label: companyLabels.get(id) ?? id })),
      },
    ]
  }, [rows, selectedCompanyIds, selectedPersonIds, t])
  const associationFilterTree = React.useMemo<AdvancedFilterTree>(() => {
    const rules: Array<{ field: string; operator: 'is_any_of'; value: string[] }> = []
    if (selectedPersonIds.length) rules.push({ field: 'people', operator: 'is_any_of', value: selectedPersonIds })
    if (selectedCompanyIds.length) rules.push({ field: 'companies', operator: 'is_any_of', value: selectedCompanyIds })
    return rules.length ? makeMultiRuleTree(rules) : createEmptyTree()
  }, [selectedCompanyIds, selectedPersonIds])
  const handleAssociationFilterRemove = React.useCallback((nodeId: string) => {
    const node = associationFilterTree.root.children.find((child) => child.id === nodeId)
    if (!node || node.type !== 'rule') return
    if (node.field === 'people') setSelectedPersonIds([])
    if (node.field === 'companies') setSelectedCompanyIds([])
    setPage(1)
  }, [associationFilterTree.root.children])

  const dealsPresets = React.useMemo<FilterPreset[]>(() => makeDealsPresets(), [])

  return (
    <Page>
      <PageBody>
        <DealsViewTabsRow active="list" className="mb-4" />
        {vocabularyError ? (
          <ErrorMessage label={t('customers.settings.dealStatusVocabulary.errorLoad', 'Failed to load deal status vocabulary.')} />
        ) : null}
        <DealsKpiStrip
          ownerNames={ownerNames}
          stageDictionary={dictionaryMaps['pipeline-stages'] ?? {}}
          pipelineCount={Object.keys(pipelineNames).length}
          scopeVersion={scopeVersion}
          reloadToken={reloadToken}
          onNeedsAttentionClick={handleNeedsAttentionFilter}
          className="mb-4"
        />
        <DataTable<DealRow>
          stickyFirstColumn
          stickyActionsColumn
          actionsColumnAlign="center"
          title={t('customers.deals.list.title')}
          titleHeadingLevel={1}
          actions={injectedFilters.length > 0 || canManageDeals ? (
            <div className="flex flex-wrap items-center gap-2">
              {injectedFilters.map((filter) => {
                const selectId = `deals-injected-filter-${filter.id}`
                const currentValue = typeof injectedFilterValues[filter.id] === 'string'
                  ? injectedFilterValues[filter.id] as string
                  : ''
                const allLabel = t('customers.deals.kanban.filter.all', 'All')
                return (
                  <div key={filter.id} className="flex items-center gap-2">
                    <Label htmlFor={selectId} className="shrink-0">
                      {filter.label}
                    </Label>
                    <Select
                      value={currentValue || INJECTED_FILTER_ALL_VALUE}
                      onValueChange={(value) => {
                        setInjectedFilterValues((values) => ({
                          ...values,
                          [filter.id]: value === INJECTED_FILTER_ALL_VALUE ? '' : value,
                        }))
                        setPage(1)
                      }}
                    >
                      <SelectTrigger id={selectId} className="w-auto min-w-40">
                        <SelectValue placeholder={allLabel} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={INJECTED_FILTER_ALL_VALUE}>
                          {allLabel}
                        </SelectItem>
                        {(filter.options ?? []).map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )
              })}
              {canManageDeals ? (
                <Button asChild>
                  <Link href="/backend/customers/deals/create">
                    {t('customers.deals.list.actions.new', 'New deal')}
                  </Link>
                </Button>
              ) : null}
            </div>
          ) : undefined}
          columns={columns}
          columnChooser={{ auto: true }}
          data={rows}
          onRowClick={(row) => {
            router.push(`/backend/customers/deals/${row.id}`)
          }}
          rowActions={(row) => {
            const isDeleting = pendingDeleteId === row.id
            const isDuplicating = pendingDuplicateId === row.id
            return (
              <RowActions
                items={[
                  {
                    id: 'edit',
                    label: t('customers.deals.list.actions.edit', 'Edit'),
                    onSelect: () => { router.push(`/backend/customers/deals/${row.id}`) },
                  },
                  {
                    id: 'open-new-tab',
                    label: t('customers.deals.list.actions.openInNewTab', 'Open in new tab'),
                    onSelect: () => {
                      if (typeof window !== 'undefined') {
                        window.open(`/backend/customers/deals/${row.id}`, '_blank', 'noopener')
                      }
                    },
                  },
                  {
                    id: 'duplicate',
                    label: isDuplicating
                      ? t('customers.deals.list.actions.duplicating', 'Duplicating…')
                      : t('customers.deals.list.actions.duplicate', 'Duplicate'),
                    onSelect: () => { void handleDuplicateDeal(row) },
                  },
                  {
                    id: 'delete',
                    label: isDeleting
                      ? t('customers.deals.list.actions.deleting', 'Deleting…')
                      : t('customers.deals.list.actions.delete', 'Delete'),
                    destructive: true,
                    onSelect: () => handleDeleteDeal(row.id),
                  },
                ]}
              />
            )
          }}
          sortable
          sorting={sorting}
          onSortingChange={setSorting}
          bulkActions={[
            {
              id: 'reassign-owner',
              label: t('customers.deals.list.actions.reassignOwner', 'Reassign owner'),
              icon: UserCircle2,
              onExecute: handleBulkReassignOwner,
            },
            {
              id: 'delete',
              label: t('customers.deals.list.actions.delete', 'Delete'),
              destructive: true,
              onExecute: handleBulkDelete,
            },
          ]}
          searchValue={search}
          onSearchChange={handleSearchChange}
          searchPlaceholder={t('customers.deals.list.searchPlaceholder')}
          pagination={{
            page,
            pageSize,
            total,
            totalPages,
            totalIsCapped,
            onPageChange: (nextPage) => setPage(nextPage),
            pageSizeOptions: [10, 25, 50, 100],
            onPageSizeChange: handlePageSizeChange,
            cacheStatus,
          }}
          error={loadFailed ? t('customers.deals.list.error.load') : null}
          isLoading={isLoading || customFieldDefsLoading}
          refreshButton={{
            label: t('customers.deals.list.refresh'),
            onRefresh: handleRefresh,
          }}
          exporter={exportConfig}
          entityId={E.customers.customer_deal}
          perspective={{ tableId: extensionPoints.hosts.dealsTable.tableId }}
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
              {needsAttentionOnly || hasExpectedCloseAt !== null ? (
                <div
                  className="flex items-center gap-2 overflow-x-auto border-b border-border bg-background px-4 py-2"
                  data-testid="active-filter-chips"
                >
                  {needsAttentionOnly ? (
                    <div
                      className="inline-flex items-center gap-1"
                      data-testid="active-filter-chip"
                      aria-label={t('customers.deals.list.filters.needsAttention')}
                    >
                      <Tag variant="warning" dot>{t('customers.deals.list.filters.needsAttention')}</Tag>
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-label={t('customers.deals.list.filters.needsAttentionRemove')}
                        onClick={handleNeedsAttentionClear}
                      >
                        <X className="size-3" />
                      </IconButton>
                    </div>
                  ) : null}
                  {hasExpectedCloseAt !== null ? (
                    <div
                      className="inline-flex items-center gap-1"
                      data-testid="active-filter-chip-close-date-presence"
                      aria-label={closeDatePresenceLabel}
                    >
                      <Tag variant="neutral">{closeDatePresenceLabel}</Tag>
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-label={t('customers.deals.list.filters.closeDatePresenceRemove', 'Remove the close date filter')}
                        onClick={handleCloseDatePresenceClear}
                      >
                        <X className="size-3" />
                      </IconButton>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <ActiveFilterChips
                tree={associationFilterTree}
                fields={associationFilterFields}
                popoverOpen={filtersOpen}
                onRemoveNode={handleAssociationFilterRemove}
                onOpen={() => setFiltersOpen(true)}
              />
              <ActiveFilterChips
                tree={filterPanel.appliedTree}
                fields={advancedFilterFields}
                popoverOpen={filtersOpen}
                onRemoveNode={(id) => filterPanel.dispatch({ type: 'removeNode', nodeId: id })}
                onOpen={() => setFiltersOpen(true)}
              />
            </>
          )}
          filterAwareEmptyState={{
            active: injectedParams.length > 0 || needsAttentionOnly || hasExpectedCloseAt !== null || associationFilterTree.root.children.length > 0 || advancedFilterState.root.children.length > 0,
            entityNamePlural: t('customers.deals.entityPlural', 'deals'),
            canRemoveLast: injectedParams.length > 0 || needsAttentionOnly || hasExpectedCloseAt !== null || associationFilterTree.root.children.length > 0 || filterPanel.tree.root.children.length > 0,
            onClearAll: () => {
              setInjectedFilterValues({})
              handleAdvancedFilterClear()
              setSelectedPersonIds([])
              setSelectedCompanyIds([])
              setNeedsAttentionOnly(false)
              setHasExpectedCloseAt(null)
            },
            onRemoveLast: () => {
              if (needsAttentionOnly) {
                handleNeedsAttentionClear()
                return
              }
              if (hasExpectedCloseAt !== null) {
                handleCloseDatePresenceClear()
                return
              }
              if (selectedCompanyIds.length > 0) {
                setSelectedCompanyIds([])
                setPage(1)
                return
              }
              if (selectedPersonIds.length > 0) {
                setSelectedPersonIds([])
                setPage(1)
                return
              }
              if (injectedParams.length > 0) {
                setInjectedFilterValues({})
                setPage(1)
                return
              }
              filterPanel.dispatch({ type: 'removeLast' })
            },
          }}
          emptyState={(
            <ListEmptyState
              entityName={t('customers.deals.entityPlural', 'deals')}
              createHref={canManageDeals ? '/backend/customers/deals/create' : undefined}
              createLabel={t('customers.deals.list.actions.new', 'New deal')}
            />
          )}
          virtualized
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
          presets={dealsPresets}
          open={filtersOpen}
          onOpenChange={setFiltersOpen}
          triggerRef={filtersTriggerRef}
          savedFilterStorageKey="customers.deals.list"
        />
      </PageBody>
      <ReassignOwnerDialog
        open={reassignOwnerOpen}
        selectedCount={reassignOwnerRows.length}
        isSubmitting={isReassigningOwner}
        onClose={handleReassignOwnerCancel}
        onConfirm={(userId) => { void handleReassignOwnerConfirm(userId) }}
      />
      {ConfirmDialogElement}
    </Page>
  )
}

function mapDeal(item: Record<string, unknown>): DealRow | null {
  const id = typeof item.id === 'string' ? item.id : null
  if (!id) return null
  const title = typeof item.title === 'string' ? item.title : ''
  const status = typeof item.status === 'string' ? item.status : null
  const dealType = typeof item.deal_type === 'string' ? item.deal_type : null
  const pipelineStage = typeof item.pipeline_stage === 'string' ? item.pipeline_stage : null
  const pipelineStageId = typeof item.pipeline_stage_id === 'string' ? item.pipeline_stage_id : null
  const pipelineId = typeof item.pipeline_id === 'string' ? item.pipeline_id : null
  const valueAmountRaw = item.value_amount
  const valueAmount =
    typeof valueAmountRaw === 'number'
      ? valueAmountRaw
      : typeof valueAmountRaw === 'string' && valueAmountRaw.trim()
        ? valueAmountRaw.trim()
        : null
  const valueCurrency =
    typeof item.value_currency === 'string' && item.value_currency.trim().length
      ? item.value_currency.trim().toUpperCase()
      : null
  const probabilityRaw = item.probability
  const probability =
    typeof probabilityRaw === 'number'
      ? probabilityRaw
      : typeof probabilityRaw === 'string' && probabilityRaw.trim().length
        ? Number(probabilityRaw)
        : null
  const expectedCloseAt = typeof item.expected_close_at === 'string' ? item.expected_close_at : null
  const createdAt = typeof item.created_at === 'string' ? item.created_at : null
  const updatedAt = typeof item.updated_at === 'string' ? item.updated_at : null
  const ownerUserId = typeof item.owner_user_id === 'string' ? item.owner_user_id : null
  const peopleRaw = Array.isArray(item.people) ? item.people : []
  const companiesRaw = Array.isArray(item.companies) ? item.companies : []
  const people = peopleRaw
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const data = entry as Record<string, unknown>
      const pid = typeof data.id === 'string' ? data.id : null
      if (!pid) return null
      const label = typeof data.label === 'string' ? data.label : ''
      return { id: pid, label }
    })
    .filter((entry): entry is { id: string; label: string } => !!entry)
  const companies = companiesRaw
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      const data = entry as Record<string, unknown>
      const cid = typeof data.id === 'string' ? data.id : null
      if (!cid) return null
      const label = typeof data.label === 'string' ? data.label : ''
      return { id: cid, label }
    })
    .filter((entry): entry is { id: string; label: string } => !!entry)
  const customFields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(item)) {
    if (key.startsWith('cf_')) customFields[key] = value
  }
  return withDataTableNamespaces({
    id,
    title,
    status,
    dealType,
    pipelineStage,
    pipelineStageId,
    pipelineId,
    valueAmount,
    valueCurrency,
    probability,
    expectedCloseAt,
    ...(typeof item.last_contacted_at === 'string' || item.last_contacted_at === null
      ? { last_contacted_at: item.last_contacted_at }
      : {}),
    createdAt,
    updatedAt,
    ownerUserId,
    people,
    companies,
    ...customFields,
  }, item)
}
