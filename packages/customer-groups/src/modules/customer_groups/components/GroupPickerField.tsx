"use client"

import * as React from 'react'
import { ComboboxInput, type ComboboxOption } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Label } from '@open-mercato/ui/primitives/label'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CustomFieldProps } from '@open-mercato/shared/modules/widgets/injection'

const logger = createLogger('customer_groups').child({ component: 'GroupPickerField' })

type RemoteGroup = Record<string, unknown>
type ResolvedGroupEntry = RemoteGroup | 'unknown'

function pickString(item: RemoteGroup, ...keys: string[]): string {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.length) return value
  }
  return ''
}

function pickNumber(item: RemoteGroup, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function mapGroup(item: RemoteGroup, t: TranslateFn): ComboboxOption | null {
  const id = pickString(item, 'id')
  if (!id) return null
  const code = pickString(item, 'code')
  const name = pickString(item, 'name') || id
  const priority = pickNumber(item, 'priority')
  return {
    value: id,
    label: code ? `${name} (${code})` : name,
    description: priority !== null
      ? t('customer_groups.widgets.groupPicker.priority', 'Priority {priority}', { priority })
      : null,
  }
}

async function loadGroupItems(query: string | undefined, pageSize: string): Promise<RemoteGroup[]> {
  try {
    const params = new URLSearchParams({ pageSize, sortField: 'priority', sortDir: 'asc' })
    const trimmed = (query ?? '').trim()
    if (trimmed) params.set('search', trimmed)
    const payload = await readApiResultOrThrow<{ items?: RemoteGroup[] }>(
      `/api/customer_groups/customer-groups?${params.toString()}`,
      undefined,
      { fallback: { items: [] } },
    )
    return Array.isArray(payload.items) ? payload.items : []
  } catch (err) {
    logger.error('customer_groups.groupPicker.load failed', { err })
    reportTelemetryError(err, { module: 'customer_groups', code: 'customer_groups.group_picker_load_failed' })
    return []
  }
}

async function lookupGroup(id: string): Promise<RemoteGroup | null> {
  try {
    const payload = await readApiResultOrThrow<{ items?: RemoteGroup[] }>(
      `/api/customer_groups/customer-groups?ids=${encodeURIComponent(id)}&pageSize=1`,
      undefined,
      { fallback: { items: [] } },
    )
    const items = Array.isArray(payload.items) ? payload.items : []
    return items[0] ?? null
  } catch (err) {
    logger.error('customer_groups.groupPicker.lookup failed', { err, id })
    reportTelemetryError(err, { module: 'customer_groups', code: 'customer_groups.group_picker_lookup_failed' })
    return null
  }
}

/**
 * Injected `crud-form:<entityId>:fields` custom field — replaces the free-text
 * `customerGroupId` UUID input on the catalog price editor with a searchable
 * picker sourced from `/api/customer_groups/customer-groups`.
 *
 * A stored value that does not resolve to any group is never silently hidden —
 * it renders a translated label in the picker alongside an explicit
 * "Unknown group (<uuid>)" chip so the gap stays visible (spec §7.3: "it is not hidden")
 * and can be cleared cleanly.
 */
export function GroupPickerField({
  value,
  onChange,
  disabled,
  clearable = true,
}: CustomFieldProps & { clearable?: boolean }) {
  const t = useT()
  const labelId = React.useId()
  const currentId = typeof value === 'string' ? value.trim() : ''
  const [resolvedGroups, setResolvedGroups] = React.useState<Record<string, ResolvedGroupEntry>>({})

  const resolvedEntry = currentId ? resolvedGroups[currentId] : undefined
  const isLoading = Boolean(currentId) && resolvedEntry === undefined
  const resolvedGroup = resolvedEntry && resolvedEntry !== 'unknown' ? resolvedEntry : null
  const unknownId = resolvedEntry === 'unknown' ? currentId : null

  React.useEffect(() => {
    if (!currentId || resolvedEntry !== undefined) return
    let cancelled = false
    lookupGroup(currentId).then((group) => {
      if (cancelled) return
      setResolvedGroups((prev) => {
        const nextEntry: ResolvedGroupEntry = group ?? 'unknown'
        if (prev[currentId] === nextEntry) return prev
        return { ...prev, [currentId]: nextEntry }
      })
    })
    return () => {
      cancelled = true
    }
  }, [currentId, resolvedEntry])

  const loadSuggestions = React.useCallback(async (query?: string): Promise<ComboboxOption[]> => {
    const items = await loadGroupItems(query, '20')
    const options: ComboboxOption[] = []
    const discovered: Record<string, RemoteGroup> = {}
    for (const item of items) {
      const option = mapGroup(item, t)
      if (!option) continue
      discovered[option.value] = item
      options.push(option)
    }
    const discoveredEntries = Object.entries(discovered)
    if (discoveredEntries.length > 0) {
      setResolvedGroups((prev) => {
        let changed = false
        for (const [id, group] of discoveredEntries) {
          const existing = prev[id]
          if (existing === undefined || existing === 'unknown') {
            changed = true
            break
          }
        }
        return changed ? { ...prev, ...discovered } : prev
      })
    }
    return options
  }, [t])

  const unknownGroupLabel = t(
    'customer_groups.widgets.groupPicker.unknownGroupLabel',
    'Deleted or unknown group',
  )

  const seedOptions = React.useMemo<ComboboxOption[] | undefined>(() => {
    if (!currentId || isLoading) return undefined
    if (resolvedGroup) {
      const mapped = mapGroup(resolvedGroup, t)
      if (mapped) return [mapped]
    }
    if (unknownId) {
      return [{ value: unknownId, label: unknownGroupLabel }]
    }
    return undefined
  }, [currentId, isLoading, resolvedGroup, t, unknownGroupLabel, unknownId])

  return (
    <div className="space-y-2" data-crud-field-id="customerGroupId" role="group" aria-labelledby={labelId}>
      <Label id={labelId}>
        {t('customer_groups.widgets.groupPicker.label', 'Customer group')}
      </Label>
      <ComboboxInput
        value={isLoading ? '' : currentId}
        onChange={(next) => onChange(next || null)}
        disabled={disabled || isLoading}
        allowCustomValues={false}
        clearable={clearable}
        placeholder={t('customer_groups.widgets.groupPicker.placeholder', 'Search customer groups…')}
        seedOptions={seedOptions}
        loadSuggestions={loadSuggestions}
      />
      {unknownId ? (
        <Tag variant="error" dot>
          {t('customer_groups.widgets.groupPicker.unknownGroup', 'Unknown group ({id})', { id: unknownId })}
        </Tag>
      ) : null}
    </div>
  )
}

export function SalesTaxRateGroupPickerField(props: CustomFieldProps) {
  return <GroupPickerField {...props} clearable />
}

export default GroupPickerField
