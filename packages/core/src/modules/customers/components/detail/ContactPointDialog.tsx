'use client'

import * as React from 'react'
import { infiniteQueryOptions, useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useLocale } from '@open-mercato/shared/lib/i18n/context'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { ErrorMessage } from '@open-mercato/ui/backend/detail/ErrorMessage'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { listContactPointTypeOptions, type ContactPointItem, type ContactPointValues } from './contactPointsApi'

type ContactPointDialogProps = {
  entityId: string
  row: ContactPointItem | null
  notice: string | null
  onClose: () => void
  onSubmit: (values: ContactPointValues) => Promise<void>
  t: TranslateWithFallbackFn
}

type TypeOptionsPage = Awaited<ReturnType<typeof listContactPointTypeOptions>>

function typeOptionsForSearch(pages: TypeOptionsPage[], search: string) {
  const query = search.toLowerCase()
  return pages.flatMap((page) => page.items.map(({ value, label }) => ({
    value,
    label: query && !label.toLowerCase().includes(query) && value.toLowerCase().includes(query)
      ? `${label} (${value})`
      : label,
  })))
}

export function ContactPointDialog({ entityId, row, notice, onClose, onSubmit, t }: ContactPointDialogProps) {
  const demotionHintId = React.useId()
  const scopeVersion = useOrganizationScopeVersion()
  const locale = useLocale()
  const client = useQueryClient()
  const [search, setSearch] = React.useState('')
  const typeQuery = React.useCallback((query: string) => infiniteQueryOptions({
    queryKey: ['customers.contactPoints.typeOptions', scopeVersion, entityId, locale, query],
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) => listContactPointTypeOptions({ entityId, q: query, page: pageParam, signal }),
    getNextPageParam: ({ page, pageSize, total }) => page * pageSize < total ? page + 1 : undefined,
    staleTime: 30_000,
  }), [entityId, locale, scopeVersion])
  const { data, isError, isFetching, hasNextPage, fetchNextPage, refetch } = useInfiniteQuery({
    ...typeQuery(search),
    enabled: false,
  })
  const loadTypes = React.useCallback(async (query?: string) => {
    if (query === undefined) return []
    setSearch(query)
    const result = await client.fetchInfiniteQuery(typeQuery(query))
    return typeOptionsForSearch(result.pages, query)
  }, [client, typeQuery])
  const options = React.useMemo(() => typeOptionsForSearch(data?.pages ?? [], search), [data, search])
  const seedOptions = React.useMemo(
    () => row?.type ? [{ value: row.type, label: row.typeEntry?.label ?? row.type }] : [],
    [row],
  )
  const initialValues = React.useMemo(() => ({
    kind: row?.kind ?? 'email',
    type: row?.type ?? null,
    value: row?.value ?? '',
    isPrimary: row?.isPrimary ?? false,
    ...(row && { id: row.id, updatedAt: row.updatedAt }),
  }), [row])
  const fields = React.useMemo<CrudField[]>(() => {
    const formFields: CrudField[] = []
    if (!row) {
      formFields.push({
        id: 'kind', type: 'select', label: t('customers.contactPoints.fields.kind', 'Kind'), required: true,
        options: [
          { value: 'email', label: t('customers.contactPoints.kinds.email', 'Email') },
          { value: 'phone', label: t('customers.contactPoints.kinds.phone', 'Phone') },
        ],
      })
    }
    return [
      ...formFields,
      {
        id: 'type',
        type: 'combobox',
        label: t('customers.contactPoints.fields.type', 'Type'),
        allowCustomValues: false,
        loadOptions: loadTypes,
        seedOptions,
        options,
        description: isError ? (
          <ErrorMessage
            label={t('ui.forms.select.loadOptionsError', 'Unable to load options. Check your access and try again.')}
            action={(
              <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
                {t('ui.forms.select.retryOptions', 'Retry')}
              </Button>
            )}
          />
        ) : hasNextPage ? (
          <Button
            type="button" size="2xs" variant="link" className="absolute end-0 top-0" disabled={isFetching}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              const field = event.currentTarget.closest('[data-crud-field-id]')
              field?.querySelector<HTMLInputElement>('[role="combobox"]')?.focus()
              void fetchNextPage()
            }}
          >
            {t('loadMore', 'Load more')}
          </Button>
        ) : undefined,
      },
      { id: 'value', type: 'text', label: t('customers.contactPoints.fields.value', 'Value'), required: true },
      {
        id: 'isPrimary', type: 'custom', label: t('customers.contactPoints.fields.isPrimary', 'Primary'),
        component: ({ value, setValue, labelId, disabled }) => (
          <>
            <Switch
              checked={value === true} onCheckedChange={setValue} disabled={disabled} aria-labelledby={labelId}
              aria-describedby={row?.isPrimary && !value ? demotionHintId : undefined}
            />
            {row?.isPrimary && !value && (
              <p id={demotionHintId} className="text-sm text-muted-foreground" role="status">
                {t('customers.contactPoints.dialog.demote', 'Removing primary status leaves this record without a default destination for this kind.')}
              </p>
            )}
          </>
        ),
      },
    ]
  }, [demotionHintId, fetchNextPage, hasNextPage, isError, isFetching, loadTypes, options, refetch, row, seedOptions, t])

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        className="[&_[data-crud-field-id=type]]:relative"
        aria-describedby={undefined}
        onKeyDownCapture={(event) => {
          if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
          if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return
          event.preventDefault()
          event.stopPropagation()
          event.currentTarget.querySelector('form')?.requestSubmit()
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {row
              ? t('customers.contactPoints.actions.edit', 'Edit contact point')
              : t('customers.contactPoints.actions.add', 'Add contact point')}
          </DialogTitle>
        </DialogHeader>
        {notice && <Alert status="warning"><AlertDescription>{notice}</AlertDescription></Alert>}
        <CrudForm<ContactPointValues>
          embedded
          density="compact"
          fields={fields}
          initialValues={initialValues}
          resourceKind="customers.contact_point"
          resourceId={row?.id}
          injectionSpotId="crud-form:customers.contact_point"
          submitLabel={t('ui.forms.actions.save', 'Save')}
          extraActions={<Button type="button" variant="outline" onClick={onClose}>{t('ui.forms.actions.cancel', 'Cancel')}</Button>}
          onSubmit={({ kind, type, value, isPrimary }) => onSubmit({ kind, type: type || null, value, isPrimary })}
        />
      </DialogContent>
    </Dialog>
  )
}
