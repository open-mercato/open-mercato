"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { LookupSelect, type LookupSelectItem } from '@open-mercato/ui/backend/inputs/LookupSelect'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'

const COMPANIES_LOOKUP_PATH = '/api/customers/companies'
const LOOKUP_PAGE_SIZE = 20

export type ChosenCompany = { entityId: string; displayName: string }

type CompanyListItem = {
  id?: unknown
  display_name?: unknown
  displayName?: unknown
  domain?: unknown
}

function toLookupItem(item: CompanyListItem): LookupSelectItem | null {
  if (typeof item.id !== 'string') return null
  const title = typeof item.displayName === 'string' && item.displayName.trim()
    ? item.displayName.trim()
    : typeof item.display_name === 'string' && item.display_name.trim()
      ? item.display_name.trim()
      : null
  if (!title) return null
  return { id: item.id, title, subtitle: typeof item.domain === 'string' ? item.domain : null }
}

export function ChooseCompanyDialog({
  open,
  contactLabel,
  onCancel,
  onSelect,
}: {
  open: boolean
  contactLabel: string | null
  onCancel: () => void
  onSelect: (company: ChosenCompany) => void
}) {
  const t = useT()
  const customersEnabled = useModuleEnabled('customers')
  const [value, setValue] = React.useState<string | null>(null)
  const valueRef = React.useRef<string | null>(null)
  const itemsRef = React.useRef<Map<string, LookupSelectItem>>(new Map())

  const handleValueChange = React.useCallback((next: string | null) => {
    valueRef.current = next
    setValue(next)
  }, [])

  React.useEffect(() => {
    if (open) handleValueChange(null)
  }, [handleValueChange, open])

  const fetchItems = React.useCallback(async (query: string): Promise<LookupSelectItem[]> => {
    if (customersEnabled === false) return []
    const params = new URLSearchParams({
      page: '1',
      pageSize: String(LOOKUP_PAGE_SIZE),
      sortField: 'name',
      sortDir: 'asc',
    })
    if (query.trim()) params.set('search', query.trim())
    const call = await apiCall<{ items?: CompanyListItem[]; error?: string }>(`${COMPANIES_LOOKUP_PATH}?${params.toString()}`)
    if (!call.ok) {
      throw new Error(call.result?.error ?? t('channel_ms365.contactsImport.chooseCompany.loadError', 'Could not load companies.'))
    }
    const items = (call.result?.items ?? [])
      .map(toLookupItem)
      .filter((item): item is LookupSelectItem => item !== null)
    for (const item of items) itemsRef.current.set(item.id, item)
    return items
  }, [customersEnabled, t])

  const confirm = React.useCallback(() => {
    const current = valueRef.current
    if (!current) return
    const item = itemsRef.current.get(current)
    onSelect({ entityId: current, displayName: item?.title ?? current })
  }, [onSelect])

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel() }}>
      <DialogContent
        className="sm:max-w-lg"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            confirm()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {contactLabel
              ? t('channel_ms365.contactsImport.chooseCompany.titleFor', 'Choose a company for {name}', { name: contactLabel })
              : t('channel_ms365.contactsImport.chooseCompany.title', 'Choose a company')}
          </DialogTitle>
        </DialogHeader>
        <LookupSelect
          value={value}
          onChange={handleValueChange}
          fetchItems={fetchItems}
          minQuery={0}
          defaultOpen
          searchPlaceholder={t('channel_ms365.contactsImport.chooseCompany.search', 'Search companies')}
        />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            {t('channel_ms365.contactsImport.actions.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={confirm} disabled={!value}>
            {t('channel_ms365.contactsImport.chooseCompany.confirm', 'Use this company')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
