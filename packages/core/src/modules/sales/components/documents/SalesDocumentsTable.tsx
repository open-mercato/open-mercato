"use client"

import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/sales/extension-points'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { SortingState } from '@tanstack/react-table'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable, type DataTableExportFormat, withDataTableNamespaces } from '@open-mercato/ui/backend/DataTable'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { Button } from '@open-mercato/ui/primitives/button'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { formatDisplayDate, toUtcDateInputValue } from '@open-mercato/ui/primitives/date-format'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { buildCrudExportUrl, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { E } from '#generated/entities.ids.generated'
import {
  DictionaryValue,
  type DictionaryMap,
  createDictionaryMap,
  normalizeDictionaryEntries,
} from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { SALES_DOCUMENT_NUMBER_COLUMN_META } from './salesDocumentsColumns'
import { PriceWithCurrency } from '../PriceWithCurrency'
import { useSalesChannelsEnabled } from '../useSalesChannelsEnabled'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SALES_RECURRENCE_FREQUENCIES, type SalesRecurrenceFrequency } from '../../lib/recurrence'
import { formatRecurrenceFrequency } from '../../lib/recurrenceLabel'

const logger = createLogger('sales')

type SalesDocumentKind = 'order' | 'quote'

type FilterOption = { value: string; label: string; description?: string | null }

type CustomerSnapshot = {
  customer?: {
    displayName?: string | null
    primaryEmail?: string | null
  } | null
  contact?: {
    firstName?: string | null
    lastName?: string | null
    preferredName?: string | null
  } | null
}

type ApiDocument = {
  id: string
  orderNumber?: string | null
  quoteNumber?: string | null
  status?: string | null
  customerEntityId?: string | null
  customerSnapshot?: Record<string, unknown> | null
  contactEmail?: string | null
  channelId?: string | null
  channelName?: string | null
  lineItemCount?: number | null
  grandTotalNetAmount?: number | null
  grandTotalNetAmountExact?: string | null
  grandTotalGrossAmount?: number | null
  grandTotalGrossAmountExact?: string | null
  currencyCode?: string | null
  placedAt?: string | null
  validUntil?: string | null
  validFrom?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  recurrence?: { frequency?: unknown } | null
}

type DocumentsResponse = {
  items?: Array<Record<string, unknown>>
  total?: number
  totalPages?: number
  totalIsCapped?: boolean
}

type SalesDocumentRow = {
  id: string
  number: string
  status?: string | null
  customerName?: string | null
  customerEmail?: string | null
  channelId?: string | null
  channelName?: string | null
  lineItemCount?: number | null
  totalNet?: number | null
  totalNetExact?: string | null
  totalGross?: number | null
  totalGrossExact?: string | null
  currency?: string | null
  date?: string | null
  dateIsPlacedAt: boolean
  updatedAt?: string | null
  recurrenceFrequency: SalesRecurrenceFrequency | null
}

function formatDocumentRowDate(row: Pick<SalesDocumentRow, 'date' | 'dateIsPlacedAt'>, locale: string): string {
  const { date, dateIsPlacedAt } = row
  if (!date) return ''
  return (dateIsPlacedAt
    ? formatDisplayDate(toUtcDateInputValue(date), locale)
    : formatDisplayDate(date, locale)) ?? ''
}

const PAGE_SIZE = 20

// Not a uuid on purpose: the API drops non-uuid entries from channelIds, so a leak of this sentinel
// into the id list narrows the filter instead of erroring.
const UNASSIGNED_CHANNEL_VALUE = '__unassigned__'

// Perspectives persist filterValues, so snapshots saved while this filter was a single-value select
// hold a bare string. Without this the multi-select would read it as an unknown shape and silently
// clear the user's saved filter.
function normalizeChannelSelection(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  return raw
    .map((entry) => (typeof entry === 'string' ? entry.trim() : String(entry || '').trim()))
    .filter((entry) => entry.length > 0)
}

function resolveCustomerName(snapshot: CustomerSnapshot | null | undefined, fallback?: string | null) {
  if (!snapshot) return fallback ?? null
  const base = snapshot.customer?.displayName ?? null
  if (base) return base
  const contact = snapshot.contact
  if (contact) {
    const parts = [contact.preferredName, contact.firstName, contact.lastName].filter(
      (part) => part && part.trim().length
    ) as string[]
    if (parts.length) return parts.join(' ')
  }
  return fallback ?? null
}

function resolveCustomerEmail(snapshot: CustomerSnapshot | null | undefined) {
  if (!snapshot) return null
  if (snapshot.customer?.primaryEmail) return snapshot.customer.primaryEmail
  return null
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isNaN(value) ? null : value
  if (typeof value === 'string' && value.trim().length) {
    const parsed = Number(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

function mergeOptions(existing: FilterOption[], next: FilterOption[]): FilterOption[] {
  const map = new Map<string, FilterOption>()
  existing.forEach((opt) => map.set(opt.value, opt))
  next.forEach((opt) => map.set(opt.value, opt))
  return Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label))
}

function readRecurrenceFrequency(recurrence: ApiDocument['recurrence']): SalesRecurrenceFrequency | null {
  const frequency = recurrence?.frequency
  return typeof frequency === 'string' && (SALES_RECURRENCE_FREQUENCIES as readonly string[]).includes(frequency)
    ? (frequency as SalesRecurrenceFrequency)
    : null
}

function normalizeNumberInput(value: unknown): number | null {
  if (typeof value === 'number') return Number.isNaN(value) ? null : value
  if (typeof value === 'string' && value.trim().length) {
    const parsed = Number(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

export function SalesDocumentsTable({ kind, placedAt }: { kind: SalesDocumentKind; placedAt?: { from?: string; to?: string } }) {
  const t = useT()
  const locale = useLocale()
  const { enabled: channelsEnabled } = useSalesChannelsEnabled()
  const customersEnabled = useModuleEnabled('customers') === true
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [rows, setRows] = React.useState<SalesDocumentRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [sorting, setSorting] = React.useState<SortingState>([{ id: 'createdAt', desc: true }])
  const [search, setSearch] = useUrlSearchState()
  const [filterValues, setFilterValues] = React.useState<FilterValues>(() => placedAt ? { placedAt } : {})
  const [isLoading, setLoading] = React.useState(false)
  const [cacheStatus, setCacheStatus] = React.useState<'hit' | 'miss' | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [channelOptions, setChannelOptions] = React.useState<FilterOption[]>([])
  const [tagOptions, setTagOptions] = React.useState<FilterOption[]>([])
  const [customerOptions, setCustomerOptions] = React.useState<FilterOption[]>([])
  const [statusMap, setStatusMap] = React.useState<DictionaryMap>({})

  const resource = kind === 'order' ? 'orders' : 'quotes'
  const entityId = kind === 'order' ? E.sales.sales_order : E.sales.sales_quote
  const title = kind === 'order'
    ? t('sales.documents.list.ordersTitle', 'Sales orders')
    : t('sales.documents.list.quotesTitle', 'Sales quotes')
  const subtitle = t(
    'sales.documents.list.subtitle',
    'Review documents with customer context, totals, and channels.'
  )

  const fetchChannelOptionsBy = React.useCallback(async (params: URLSearchParams): Promise<FilterOption[]> => {
    try {
      const call = await apiCall<{ items?: unknown[] }>(`/api/sales/channels?${params.toString()}`)
      if (!call.ok) return []
      const items = Array.isArray(call.result?.items) ? call.result!.items : []
      return items
        .map((item: any): FilterOption | null => {
          const id = typeof item?.id === 'string' ? item.id : null
          const name = typeof item?.name === 'string' ? item.name : null
          if (!id || !name) return null
          return { value: id, label: name }
        })
        .filter((opt): opt is FilterOption => opt !== null)
    } catch {
      return []
    }
  }, [])

  const fetchChannelOptions = React.useCallback(
    (query?: string) => {
      const params = new URLSearchParams({ page: '1', pageSize: '50' })
      if (query && query.trim()) params.set('search', query.trim())
      return fetchChannelOptionsBy(params)
    },
    [fetchChannelOptionsBy]
  )

  // A selected channel outside the first options page — restored from a perspective, or simply the
  // 51st channel — would otherwise render as a bare uuid in the filter chip and the selected tag,
  // which is the same defect this change removes from the column. The route supports `ids=`, so
  // fetch exactly the selected ones and merge them in. See
  // `.ai/lessons/async-edit-selects-must-be-hydrated-as-value-plus.md`.
  const seedChannelOptionsForIds = React.useCallback(
    async (ids: string[]) => {
      const missing = ids.filter((id) => id !== UNASSIGNED_CHANNEL_VALUE)
      if (!missing.length) return
      const params = new URLSearchParams({ page: '1', pageSize: String(missing.length) })
      params.set('ids', missing.join(','))
      const opts = await fetchChannelOptionsBy(params)
      if (opts.length) setChannelOptions((prev) => mergeOptions(prev, opts))
    },
    [fetchChannelOptionsBy]
  )

  const fetchTagOptions = React.useCallback(async (query?: string): Promise<FilterOption[]> => {
    const params = new URLSearchParams({ page: '1', pageSize: '50' })
    if (query && query.trim()) params.set('search', query.trim())
    try {
      const call = await apiCall<{ items?: unknown[] }>(`/api/sales/tags?${params.toString()}`)
      if (!call.ok) return []
      const items = Array.isArray(call.result?.items) ? call.result!.items : []
      return items
        .map((item: any): FilterOption | null => {
          const id = typeof item?.id === 'string' ? item.id : null
          const label = typeof item?.label === 'string' ? item.label : null
          if (!id || !label) return null
          const description = typeof item?.description === 'string' ? item.description : null
          return { value: id, label, description }
        })
        .filter((opt): opt is FilterOption => opt !== null)
    } catch {
      return []
    }
  }, [])

  const fetchCustomerOptions = React.useCallback(async (query?: string): Promise<FilterOption[]> => {
    if (!customersEnabled) return []
    const params = new URLSearchParams({ page: '1', pageSize: '20' })
    if (query && query.trim().length) params.set('search', query.trim())
    try {
      const [people, companies] = await Promise.all([
        apiCall<{ items?: unknown[] }>(`/api/customers/people?${params.toString()}`),
        apiCall<{ items?: unknown[] }>(`/api/customers/companies?${params.toString()}`),
      ])
      const peopleItems = Array.isArray(people.result?.items) ? people.result?.items ?? [] : []
      const companyItems = Array.isArray(companies.result?.items) ? companies.result?.items ?? [] : []
      const parseOption = (item: any, kind: 'person' | 'company'): FilterOption | null => {
        const id = typeof item?.id === 'string' ? item.id : null
        if (!id) return null
        const name =
          typeof item?.display_name === 'string' && item.display_name.trim().length
            ? item.display_name
            : typeof item?.name === 'string' && item.name.trim().length
              ? item.name
              : id
        const email =
          typeof item?.primary_email === 'string' && item.primary_email.trim().length
            ? item.primary_email.trim()
            : null
        const label = email ? `${name} (${email})` : name
        return { value: id, label }
      }
      const options = [...peopleItems.map((i) => parseOption(i, 'person')), ...companyItems.map((i) => parseOption(i, 'company'))]
        .filter((opt): opt is FilterOption => !!opt)
      return options
    } catch {
      return []
    }
  }, [customersEnabled])

  const loadStatusMap = React.useCallback(async () => {
    try {
      const params = new URLSearchParams({ page: '1', pageSize: '100' })
      const response = await apiCall<{ items?: Array<Record<string, unknown>> }>(
        `/api/sales/order-statuses?${params.toString()}`,
        undefined,
        { fallback: { items: [] } }
      )
      const entries = normalizeDictionaryEntries(response.result?.items ?? [], { sort: false })
      setStatusMap(createDictionaryMap(entries))
    } catch (err) {
      logger.error('sales.documents.statuses.load', { err })
      setStatusMap({})
    }
  }, [])

  const loadChannelOptions = React.useCallback(
    async (query?: string) => {
      const opts = await fetchChannelOptions(query)
      if (opts.length) setChannelOptions((prev) => mergeOptions(prev, opts))
      return opts
    },
    [fetchChannelOptions]
  )

  const unassignedChannelOption = React.useMemo<FilterOption>(
    () => ({
      value: UNASSIGNED_CHANNEL_VALUE,
      label: t('sales.documents.list.filters.channelUnassigned', '(No channel)'),
    }),
    [t]
  )

  // The sentinel is offered alongside the real channels so "these channels or unassigned" is one
  // selection. It is stripped back out when the query is built — the API takes it as a separate
  // channelIdsEmpty flag, not as an id.
  const channelFilterOptions = React.useMemo<FilterOption[]>(
    () => [unassignedChannelOption, ...channelOptions],
    [channelOptions, unassignedChannelOption]
  )

  const loadChannelFilterOptions = React.useCallback(
    async (query?: string) => {
      const opts = await loadChannelOptions(query)
      // Only offer the sentinel when the user is browsing rather than searching — typing "web"
      // should not suggest "(No channel)".
      return query && query.trim() ? opts : [unassignedChannelOption, ...opts]
    },
    [loadChannelOptions, unassignedChannelOption]
  )

  const loadTagOptions = React.useCallback(
    async (query?: string) => {
      const opts = await fetchTagOptions(query)
      if (opts.length) setTagOptions((prev) => mergeOptions(prev, opts))
      return opts
    },
    [fetchTagOptions]
  )

  const loadCustomerOptions = React.useCallback(
    async (query?: string) => {
      const opts = await fetchCustomerOptions(query)
      if (opts.length) setCustomerOptions((prev) => mergeOptions(prev, opts))
      return opts
    },
    [fetchCustomerOptions]
  )

  React.useEffect(() => {
    if (channelsEnabled) loadChannelOptions().catch(() => {})
    loadTagOptions().catch(() => {})
    loadCustomerOptions().catch(() => {})
    loadStatusMap().catch(() => setStatusMap({}))
  }, [channelsEnabled, loadChannelOptions, loadCustomerOptions, loadStatusMap, loadTagOptions, scopeVersion])

  const filters = React.useMemo<FilterDef[]>(() => [
    ...(channelsEnabled ? [{
      id: 'channelId',
      label: t('sales.documents.list.filters.channel', 'Channel'),
      type: 'tags',
      options: channelFilterOptions,
      loadOptions: loadChannelFilterOptions,
      placeholder: t('sales.documents.list.filters.channelPlaceholder', 'Search channels'),
      formatValue: (val: string) =>
        val === UNASSIGNED_CHANNEL_VALUE
          ? t('sales.documents.list.filters.channelUnassigned', '(No channel)')
          : channelOptions.find((opt) => opt.value === val)?.label ?? val,
    } satisfies FilterDef] : []),
    ...(kind === 'order' ? [{ id: 'placedAt', label: t('sales.documents.history.fields.placedAt'), type: 'dateRange' } satisfies FilterDef] : []),
    {
      id: 'date',
      label: t('sales.documents.list.filters.date', 'Date'),
      type: 'dateRange',
    },
    {
      id: 'lineItemCountMin',
      label: t('sales.documents.list.filters.itemsMin', 'Min items'),
      type: 'text',
    },
    {
      id: 'lineItemCountMax',
      label: t('sales.documents.list.filters.itemsMax', 'Max items'),
      type: 'text',
    },
    {
      id: 'totalNetMin',
      label: t('sales.documents.list.filters.totalNetMin', 'Min total (net)'),
      type: 'text',
    },
    {
      id: 'totalNetMax',
      label: t('sales.documents.list.filters.totalNetMax', 'Max total (net)'),
      type: 'text',
    },
    {
      id: 'totalGrossMin',
      label: t('sales.documents.list.filters.totalGrossMin', 'Min total (gross)'),
      type: 'text',
    },
    {
      id: 'totalGrossMax',
      label: t('sales.documents.list.filters.totalGrossMax', 'Max total (gross)'),
      type: 'text',
    },
    ...(customersEnabled ? [{
      id: 'customerId',
      label: t('sales.documents.list.filters.customer', 'Customer'),
      type: 'tags',
      options: customerOptions,
      loadOptions: loadCustomerOptions,
      placeholder: t('sales.documents.list.filters.customerPlaceholder', 'Search customers'),
      formatValue: (val: string) => {
        const match = customerOptions.find((opt) => opt.value === val)
        return match?.label ?? val
      },
    } satisfies FilterDef] : []),
    {
      id: 'recurring',
      label: t('sales.documents.list.filters.recurringOnly', 'Recurring only'),
      type: 'checkbox',
    },
    {
      id: 'tagIds',
      label: t('sales.documents.list.filters.tags', 'Tags'),
      type: 'tags',
      options: tagOptions,
      loadOptions: loadTagOptions,
      formatValue: (val: string) => tagOptions.find((o) => o.value === val)?.label ?? val,
      formatDescription: (val: string) => tagOptions.find((o) => o.value === val)?.description ?? null,
    },
  ], [kind, channelsEnabled, channelFilterOptions, channelOptions, loadChannelFilterOptions, customersEnabled, customerOptions, loadCustomerOptions, loadTagOptions, tagOptions, t])

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(PAGE_SIZE))
    if (search.trim()) params.set('search', search.trim())
    const sort = sorting[0]
    if (sort?.id) {
      params.set('sortField', sort.id === 'createdAt' ? 'documentDate' : sort.id)
      params.set('sortDir', sort.desc ? 'desc' : 'asc')
    }
    const channelSelection = normalizeChannelSelection(filterValues.channelId)
    const channelIds = channelSelection.filter((value) => value !== UNASSIGNED_CHANNEL_VALUE)
    if (channelIds.length > 0) params.set('channelIds', channelIds.join(','))
    if (channelSelection.includes(UNASSIGNED_CHANNEL_VALUE)) params.set('channelIdsEmpty', 'true')
    const customerIds = Array.isArray(filterValues.customerId)
      ? filterValues.customerId
          .map((value) => (typeof value === 'string' ? value.trim() : String(value || '').trim()))
          .filter((value) => value.length > 0)
      : []
    if (customerIds.length > 0) {
      params.set('customerId', customerIds[0])
    }
    const placedAt = filterValues.placedAt
    if (placedAt && typeof placedAt === 'object' && !Array.isArray(placedAt)) {
      if (placedAt.from) params.set('placedAtFrom', placedAt.from)
      if (placedAt.to) params.set('placedAtTo', placedAt.to)
    }
    const date = filterValues.date
    if (date && typeof date === 'object') {
      if (date.from) params.set('dateFrom', date.from)
      if (date.to) params.set('dateTo', date.to)
    }
    const numberFilters: Array<[keyof FilterValues, string]> = [
      ['lineItemCountMin', 'lineItemCountMin'],
      ['lineItemCountMax', 'lineItemCountMax'],
      ['totalNetMin', 'totalNetMin'],
      ['totalNetMax', 'totalNetMax'],
      ['totalGrossMin', 'totalGrossMin'],
      ['totalGrossMax', 'totalGrossMax'],
    ]
    numberFilters.forEach(([key, queryKey]) => {
      const value = normalizeNumberInput((filterValues as any)[key])
      if (value != null) params.set(queryKey, String(value))
    })
    const tagIds = Array.isArray(filterValues.tagIds)
      ? filterValues.tagIds.map((value) => (typeof value === 'string' ? value.trim() : String(value || '').trim())).filter((v) => v.length > 0)
      : []
    if (tagIds.length > 0) {
      params.set('tagIds', tagIds.join(','))
    }
    if (filterValues.recurring === true) params.set('recurring', 'true')
    Object.entries(filterValues).forEach(([key, value]) => {
      if (!key.startsWith('cf_') || value == null) return
      if (Array.isArray(value)) {
        const normalized = value
          .map((item) => {
            if (item == null) return ''
            if (typeof item === 'string') return item.trim()
            return String(item).trim()
          })
          .filter((item) => item.length > 0)
        if (normalized.length) params.set(key, normalized.join(','))
      } else if (typeof value === 'object') {
        return
      } else if (value !== '') {
        const stringValue = typeof value === 'string' ? value.trim() : String(value)
        if (stringValue) params.set(key, stringValue)
      }
    })
    return params.toString()
  }, [filterValues, page, search, sorting])

  const currentParams = React.useMemo(() => Object.fromEntries(new URLSearchParams(queryParams)), [queryParams])

  const exportConfig = React.useMemo(() => ({
    view: {
      getUrl: (format: DataTableExportFormat) =>
        buildCrudExportUrl(`sales/${resource}`, { ...currentParams, exportScope: 'view' }, format),
    },
    full: {
      getUrl: (format: DataTableExportFormat) =>
        buildCrudExportUrl(`sales/${resource}`, { ...currentParams, exportScope: 'full', all: 'true' }, format),
    },
  }), [currentParams, resource])

  const mapApiDocument = React.useCallback(
    (item: Record<string, unknown>): SalesDocumentRow => {
      const doc = item as ApiDocument
      const id = typeof doc.id === 'string' ? doc.id : ''
      const number = kind === 'order'
        ? doc.orderNumber ?? (item as any)?.order_number ?? id
        : doc.quoteNumber ?? (item as any)?.quote_number ?? id
      const customerSnapshot = (doc.customerSnapshot ?? null) as CustomerSnapshot | null
      const customerName = resolveCustomerName(customerSnapshot, doc.customerEntityId ?? null)
      const customerEmail = doc.contactEmail ?? resolveCustomerEmail(customerSnapshot)
      const totalNet = toNumber(doc.grandTotalNetAmount)
      const totalGross = toNumber(doc.grandTotalGrossAmount)
      const placedAt = doc.placedAt ?? null
      const validUntil = doc.validUntil ?? null
      const createdAt = doc.createdAt ?? null
      const date = placedAt ?? validUntil ?? createdAt ?? null
      return withDataTableNamespaces({
        id,
        number,
        status: doc.status ?? null,
        customerName,
        customerEmail,
        channelId: doc.channelId ?? null,
        channelName: doc.channelName ?? null,
        lineItemCount: doc.lineItemCount ?? null,
        totalNet,
        totalNetExact: doc.grandTotalNetAmountExact,
        totalGross,
        totalGrossExact: doc.grandTotalGrossAmountExact,
        currency: doc.currencyCode ?? null,
        date,
        dateIsPlacedAt: placedAt !== null,
        updatedAt: doc.updatedAt ?? null,
        recurrenceFrequency: readRecurrenceFrequency(doc.recurrence),
      }, item)
    },
    [kind]
  )

  const loadDocuments = React.useCallback(async () => {
    setLoading(true)
    setCacheStatus(null)
    try {
      const call = await apiCall<DocumentsResponse>(`/api/sales/${resource}?${queryParams}`)
      if (!call.ok) {
        flash(t('sales.documents.list.errors.load', 'Failed to load documents.'), 'error')
        setRows([])
        setTotal(0)
        setTotalPages(1)
        setTotalIsCapped(false)
        return
      }
      const payload = call.result ?? {}
      const items = Array.isArray(payload.items) ? payload.items : []
      setRows(items.map((item) => mapApiDocument(item)))
      const count = typeof payload.total === 'number' ? payload.total : items.length
      setTotal(count)
      const pages = typeof payload.totalPages === 'number'
        ? payload.totalPages
        : Math.max(1, Math.ceil(count / PAGE_SIZE))
      setTotalPages(pages)
      setTotalIsCapped(payload.totalIsCapped === true)
      setCacheStatus(call.cacheStatus ?? null)
    } catch (err) {
      logger.error('sales.documents.list', { err })
      flash(t('sales.documents.list.errors.load', 'Failed to load documents.'), 'error')
    } finally {
      setLoading(false)
    }
  }, [mapApiDocument, queryParams, resource, t])

  React.useEffect(() => {
    void loadDocuments()
  }, [loadDocuments, reloadToken, scopeVersion])

  // Normalize at the hydration boundary, not only where the query string is built: a perspective
  // saved while this filter was a single-value select restores `channelId` as a bare string, and
  // the `tags` control renders nothing for a non-array value. Storing the normalized shape keeps
  // the control, the active-filter chip and the query builder all reading one shape — otherwise the
  // list is filtered while the field looks empty, and the next channel the user picks replaces the
  // restored one instead of joining it.
  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    if (values.channelId === undefined) {
      setFilterValues(values)
    } else {
      const channelSelection = normalizeChannelSelection(values.channelId)
      setFilterValues({ ...values, channelId: channelSelection })
      void seedChannelOptionsForIds(channelSelection)
    }
    setPage(1)
  }, [seedChannelOptionsForIds])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const handleSearchChange = React.useCallback((value: string) => {
    setSearch(value)
    setPage(1)
  }, [])

  const handleSortingChange = React.useCallback((nextSorting: SortingState) => {
    setSorting(nextSorting)
    setPage(1)
  }, [])

  const handleRefresh = React.useCallback(() => {
    setReloadToken((token) => token + 1)
  }, [])

  const handleDelete = React.useCallback(
    async (row: SalesDocumentRow) => {
      const confirmMessage =
        kind === 'order'
          ? t(
              'sales.documents.list.table.deleteOrderConfirm',
              'Delete this sales order? Related shipments, payments, addresses, and items will be removed.'
            )
          : t(
              'sales.documents.list.table.deleteQuoteConfirm',
              'Delete this sales quote? Related addresses, comments, and items will be removed.'
            )
      const confirmed = await confirm({
        title: confirmMessage,
        variant: 'destructive',
      })
      if (!confirmed) return
      try {
        const result = await withScopedApiRequestHeaders(
          buildOptimisticLockHeader(row.updatedAt),
          () =>
            deleteCrud(`sales/${resource}`, row.id, {
              errorMessage: t('sales.documents.list.table.deleteError', 'Failed to delete document.'),
            }),
        )
        if (result.ok) {
          flash(
            kind === 'order'
              ? t('sales.documents.list.table.orderDeleted', 'Sales order deleted.')
              : t('sales.documents.list.table.quoteDeleted', 'Sales quote deleted.'),
            'success'
          )
          handleRefresh()
        }
      } catch (err) {
        logger.error('sales.documents.delete', { err })
        flash(t('sales.documents.list.table.deleteError', 'Failed to delete document.'), 'error')
      }
    },
    [confirm, handleRefresh, kind, resource, t]
  )

  const handleRowClick = React.useCallback((row: SalesDocumentRow) => {
    router.push(`/backend/sales/${resource}/${row.id}?kind=${kind}`)
  }, [kind, resource, router])

  const columns = React.useMemo<ColumnDef<SalesDocumentRow>[]>(() => [
    {
      id: 'number',
      accessorKey: 'number',
      header: kind === 'order'
        ? t('sales.documents.list.table.order', 'Order')
        : t('sales.documents.list.table.quote', 'Quote'),
      cell: ({ row }) => (
        <div className="flex flex-col">
          <span className="font-semibold">{row.original.number}</span>
          {row.original.status ? (
            <DictionaryValue
              value={row.original.status}
              map={statusMap}
              appearance="dot"
              fallback={<span className="text-xs text-muted-foreground">{row.original.status}</span>}
              className="text-xs text-muted-foreground font-medium"
              iconWrapperClassName="inline-flex h-5 w-5 items-center justify-center rounded bg-muted text-muted-foreground"
              iconClassName="h-3.5 w-3.5"
              colorClassName="h-3 w-3 rounded-full border border-border/70"
            />
          ) : null}
        </div>
      ),
      meta: SALES_DOCUMENT_NUMBER_COLUMN_META,
    },
    {
      accessorKey: 'customerName',
      header: t('sales.documents.list.table.customer', 'Customer'),
      cell: ({ row }) => (
        <div className="flex flex-col">
          <span className="text-sm font-medium">
            {row.original.customerName ?? t('sales.documents.list.table.noCustomer', 'No customer')}
          </span>
          <span className="text-xs text-muted-foreground">
            {row.original.customerEmail ?? t('sales.documents.list.table.noEmail', 'No email')}
          </span>
        </div>
      ),
      enableSorting: false,
    },
    ...(channelsEnabled ? [{
      accessorKey: 'channelId',
      header: t('sales.documents.list.table.channel', 'Channel'),
      cell: ({ row }) => {
        const channelId = row.original.channelId
        if (!channelId) return <span className="text-xs text-muted-foreground">{t('sales.documents.list.table.unassigned', 'Unassigned')}</span>
        // Server-resolved, so this no longer depends on the channel being inside the options page.
        // The uuid remains only for a channel the list response could not resolve.
        return (
          <span className="text-sm">{row.original.channelName ?? channelId}</span>
        )
      },
      enableSorting: false,
    } satisfies ColumnDef<SalesDocumentRow>] : []),
    {
      id: 'recurrence',
      accessorKey: 'recurrenceFrequency',
      header: t('sales.documents.list.table.recurring', 'Recurring'),
      cell: ({ row }) => {
        const frequency = row.original.recurrenceFrequency
        return frequency ? (
          <Badge variant="outline" className="text-xs">{formatRecurrenceFrequency(frequency, t)}</Badge>
        ) : null
      },
      enableSorting: false,
    },
    {
      id: 'lineItemCount',
      accessorKey: 'lineItemCount',
      header: t('sales.documents.list.table.items', 'Items'),
      cell: ({ row }) => (
        <span className="text-sm font-semibold">{typeof row.original.lineItemCount === 'number' ? row.original.lineItemCount : '—'}</span>
      ),
    },
    {
      id: 'grandTotalNetAmount',
      accessorKey: 'totalNet',
      header: t('sales.documents.list.table.totalNet', 'Total (net)'),
      meta: { truncate: false },
      cell: ({ row }) => (
        <PriceWithCurrency amount={row.original.totalNetExact ?? row.original.totalNet} currency={row.original.currency} className="font-sans wrap-anywhere" />
      ),
    },
    {
      id: 'grandTotalGrossAmount',
      accessorKey: 'totalGross',
      header: t('sales.documents.list.table.totalGross', 'Total (gross)'),
      meta: { truncate: false },
      cell: ({ row }) => (
        <PriceWithCurrency amount={row.original.totalGrossExact ?? row.original.totalGross} currency={row.original.currency} className="font-sans wrap-anywhere" />
      ),
    },
    {
      id: 'createdAt',
      accessorKey: 'date',
      header: t('sales.documents.list.table.date', 'Date'),
      meta: {
        tooltipContent: (row: SalesDocumentRow) => formatDocumentRowDate(row, locale) || undefined,
      },
      cell: ({ row }) => {
        const displayDate = formatDocumentRowDate(row.original, locale)
        return <span className="text-xs text-muted-foreground">{displayDate || '—'}</span>
      },
    },
  ], [channelsEnabled, kind, locale, statusMap, t])

  const emptyLabel = kind === 'order'
    ? t('sales.documents.list.table.emptyOrders', 'No orders yet.')
    : t('sales.documents.list.table.emptyQuotes', 'No quotes yet.')

  return (
    <Page>
      <PageBody>
        <DataTable<SalesDocumentRow>
          stickyFirstColumn
          stickyActionsColumn
          title={(
            <div className="flex flex-col">
              <h1 className="text-base font-semibold">{title}</h1>
              <p className="text-sm font-normal text-muted-foreground">{subtitle}</p>
            </div>
          )}
          actions={(
            <Button asChild>
              <Link href={`/backend/sales/documents/create?kind=${kind}`}>
                {t('sales.documents.create.title', 'Create sales document')}
              </Link>
            </Button>
          )}
          columns={columns}
          data={rows}
          sortable
          manualSorting
          sorting={sorting}
          onSortingChange={handleSortingChange}
          isLoading={isLoading}
          searchValue={search}
          onSearchChange={handleSearchChange}
          searchPlaceholder={
            kind === 'order'
              ? t('sales.documents.list.search.orders', 'Search orders…')
              : t('sales.documents.list.search.quotes', 'Search quotes…')
          }
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={handleFiltersClear}
          entityId={entityId}
          exporter={exportConfig}
          pagination={{
            page,
            pageSize: PAGE_SIZE,
            total,
            totalPages,
            totalIsCapped,
            onPageChange: setPage,
            cacheStatus,
          }}
          refreshButton={{
            label: t('sales.documents.list.table.refresh', 'Refresh'),
            onRefresh: handleRefresh,
            isRefreshing: isLoading,
          }}
          rowActions={(row) => (
            <RowActions
              items={[
                {
                  id: 'open',
                  label: t('sales.documents.list.table.open', 'Open'),
                  href: `/backend/sales/${resource}/${row.id}?kind=${kind}`,
                },
                {
                  id: 'delete',
                  label:
                    kind === 'order'
                      ? t('sales.documents.list.table.deleteOrder', 'Delete order')
                      : t('sales.documents.list.table.deleteQuote', 'Delete quote'),
                  onSelect: () => handleDelete(row),
                },
              ]}
            />
          )}
          extensionTableId={kind === 'order' ? extensionPoints.hosts.ordersTable.tableId : extensionPoints.hosts.quotesTable.tableId}
          perspective={placedAt ? undefined : {
            tableId: kind === 'order'
              ? extensionPoints.hosts.ordersTable.tableId
              : extensionPoints.hosts.quotesTable.tableId,
          }}
          onRowClick={handleRowClick}
          emptyState={
            <div className="py-10 text-center text-sm text-muted-foreground">
              {emptyLabel}
            </div>
          }
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}

export default SalesDocumentsTable
