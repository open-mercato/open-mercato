"use client"

import * as React from 'react'
import { ComboboxInput, type ComboboxOption } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Label } from '@open-mercato/ui/primitives/label'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { CustomFieldProps } from '@open-mercato/shared/modules/widgets/injection'

const logger = createLogger('customer_groups').child({ component: 'GroupPickerField' })

type RemoteGroup = Record<string, unknown>

type LookupState =
  | { id: string; status: 'found'; group: RemoteGroup }
  | { id: string; status: 'unknown' }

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
  const [lookupState, setLookupState] = React.useState<LookupState | null>(null)
  const [knownGroups, setKnownGroups] = React.useState<Record<string, RemoteGroup>>({})

  const cachedGroup =
    currentId && lookupState?.id !== currentId
      ? knownGroups[currentId] ?? null
      : null
  const isLoading = Boolean(currentId) && lookupState?.id !== currentId && !cachedGroup

  React.useEffect(() => {
    let cancelled = false
    if (!currentId) {
      setLookupState(null)
      return
    }
    const cached = knownGroups[currentId]
    if (cached) {
      setLookupState({ id: currentId, status: 'found', group: cached })
      return
    }
    lookupGroup(currentId).then((group) => {
      if (cancelled) return
      if (group) {
        setKnownGroups((prev) => (prev[currentId] === group ? prev : { ...prev, [currentId]: group }))
        setLookupState({ id: currentId, status: 'found', group })
      } else {
        setLookupState({ id: currentId, status: 'unknown' })
      }
    })
    return () => {
      cancelled = true
    }
  }, [currentId, knownGroups])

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
    if (Object.keys(discovered).length > 0) {
      setKnownGroups((prev) => ({ ...prev, ...discovered }))
    }
    return options
  }, [t])

  const unknownId =
    currentId && lookupState?.id === currentId && lookupState.status === 'unknown'
      ? currentId
      : null

  const unknownGroupLabel = t(
    'customer_groups.widgets.groupPicker.unknownGroupLabel',
    'Deleted or unknown group',
  )

  const seedOptions = React.useMemo<ComboboxOption[] | undefined>(() => {
    if (!currentId || isLoading) return undefined
    const resolvedGroup =
      lookupState?.id === currentId && lookupState.status === 'found'
        ? lookupState.group
        : cachedGroup
    if (resolvedGroup) {
      const mapped = mapGroup(resolvedGroup, t)
      if (mapped) return [mapped]
    }
    if (unknownId) {
      return [{ value: unknownId, label: unknownGroupLabel }]
    }
    return undefined
  }, [cachedGroup, currentId, isLoading, lookupState, t, unknownGroupLabel, unknownId])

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
