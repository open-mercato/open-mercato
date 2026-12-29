'use client'

import * as React from 'react'
import Link from 'next/link'
import { ClipboardCheck, ClipboardPlus } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'
import { Pagination } from '@open-mercato/ui/primitives/pagination'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { DealOwnerSelect } from '@open-mercato/core/modules/customers/components/detail/DealOwnerSelect'

type Order = { id: string; orderNumber: string; customerId?: string | null }
type Assignment = { taskId: string; orderId: string; owner: string | null; dueDate: string | null; allDay?: boolean }
type AssignmentPage = { canCreate: boolean; orderIds: string[]; assignments: Assignment[] }
const pageSize = 25

function formatDueDate(item: Assignment, locale: string): string {
  if (!item.dueDate) return ''
  if (item.allDay && /^\d{4}-\d{2}-\d{2}$/.test(item.dueDate)) {
    return new Date(`${item.dueDate}T00:00:00.000Z`).toLocaleDateString(locale, { timeZone: 'UTC' })
  }
  return new Date(item.dueDate).toLocaleDateString(locale)
}

export function OrderWatchTasks({ orders, fallback = null }: { orders: Order[]; fallback?: React.ReactNode }) {
  const organizationId = useCurrentOrganization()?.id ?? ''
  const customersEnabled = useModuleEnabled('customers') === true
  if (!orders.length) return null
  if (!customersEnabled) return <>{fallback}</>
  return <OrderAssignments key={organizationId} orders={orders} />
}

function OrderAssignments({ orders }: { orders: Order[] }) {
  const t = useT()
  const locale = useLocale()
  const [offset, setOffset] = React.useState(0)
  const start = Math.min(offset, Math.floor((orders.length - 1) / pageSize) * pageSize)
  const page = orders.slice(start, start + pageSize)
  const ids = page.map(order => order.id).join(',')
  const [revision, setRevision] = React.useState(0)
  const [lookup, setLookup] = React.useState<{ ids: string; result: AssignmentPage | null; error?: boolean } | null>(null)
  const [selected, setSelected] = React.useState<string[]>([])
  const [draft, setDraft] = React.useState<{ id: string; orders: Order[] } | null>(null)
  const [owner, setOwner] = React.useState<string | null>(null)
  const [title, setTitle] = React.useState('')
  const [date, setDate] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const busy = React.useRef(false)
  const [error, setError] = React.useState('')
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'dashboards.orderWatchTasks' })
  const formRef = React.useRef<HTMLFormElement>(null)

  React.useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const result = await apiCall<AssignmentPage>(`/api/sales/order-follow-ups?orderIds=${encodeURIComponent(ids)}`, { signal: controller.signal })
        if (!controller.signal.aborted) {
          setLookup({ ids, result: result.ok ? result.result ?? null : null, error: !result.ok && ![403, 404].includes(result.status) })
        }
      } catch {
        if (!controller.signal.aborted) setLookup({ ids, result: null, error: true })
      }
    }
    void load()
    return () => controller.abort()
  }, [ids, revision])

  const data = lookup?.ids === ids ? lookup.result : null
  const available = new Set(data?.orderIds)
  const assigned = new Set(data?.assignments.map(assignment => assignment.orderId))
  const selectedOrders = page.filter(order => selected.includes(order.id) && available.has(order.id) && order.customerId && !assigned.has(order.id))
  const selectedCustomer = selectedOrders[0]?.customerId

  function openDraft() {
    if (!selectedOrders.length) return
    setDraft({ id: crypto.randomUUID(), orders: selectedOrders })
    setTitle(t('dashboards.watchTasks.defaultTitle'))
    setOwner(null)
    setDate('')
    setError('')
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!draft || busy.current || !date || !owner || !title.trim()) return
    busy.current = true
    setSaving(true)
    setError('')
    const payload = { id: draft.id, orderIds: draft.orders.map(order => order.id), ownerUserId: owner, dueDate: date, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, title: title.trim() }
    try {
      await runMutation({
        mutationPayload: payload,
        context: { entityId: 'customers:customer_interaction', retryLastMutation },
        operation: () => createCrud('sales/order-follow-ups', payload, { headers: { 'Idempotency-Key': draft.id } }),
      })
      setDraft(null)
      setSelected([])
      setRevision(previous => previous + 1)
    } catch {
      setError(t('dashboards.watchTasks.saveError'))
      setRevision(previous => previous + 1)
    } finally {
      busy.current = false
      setSaving(false)
    }
  }

  const loadFailed = lookup?.ids === ids && lookup.error
  const canCreate = data?.canCreate ?? false

  return (
    <section className="space-y-3" data-slot="order-watch-tasks">
      {loadFailed ? <ErrorMessage label={t('dashboards.watchTasks.loadError')} action={<Button type="button" variant="outline" onClick={() => setRevision(value => value + 1)}>{t('dashboards.watch.retry')}</Button>} /> : null}
      <ul className="grid gap-1 sm:grid-cols-2 xl:grid-cols-3">
        {page.map(order => {
          const links = data?.assignments.filter(item => item.orderId === order.id) ?? []
          const disabled = !available.has(order.id) || !!links.length || !order.customerId || (!!selectedCustomer && selectedCustomer !== order.customerId)
          return (
            <li key={order.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-3 py-2 text-sm hover:bg-muted/50">
              {canCreate && <Checkbox aria-label={order.orderNumber} checked={selectedOrders.some(item => item.id === order.id)} disabled={disabled} onCheckedChange={checked => setSelected(previous => checked ? [...previous, order.id] : previous.filter(id => id !== order.id))} />}
              <LinkButton asChild><Link href={`/backend/sales/orders/${order.id}`}>{order.orderNumber}</Link></LinkButton>
              {data && !available.has(order.id) && <span className="text-muted-foreground">{t('dashboards.watchTasks.scope')}</span>}
              {data && available.has(order.id) && !order.customerId && <span className="text-muted-foreground">{t('dashboards.watchTasks.noCustomer')}</span>}
              {links.map(item => (
                <Tag key={item.taskId} variant="info">
                  <ClipboardCheck className="size-3" aria-hidden="true" />
                  <span>{item.owner ?? t('dashboards.watchTasks.open')}</span>
                  {item.dueDate && <time dateTime={item.dueDate}>{formatDueDate(item, locale)}</time>}
                </Tag>
              ))}
            </li>
          )
        })}
      </ul>
      {orders.length > pageSize ? (
        <Pagination page={start / pageSize + 1} pageSize={pageSize} total={orders.length} onPageChange={(next) => { setSelected([]); setOffset((next - 1) * pageSize) }} />
      ) : null}
      {canCreate && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" disabled={!selectedOrders.length} onClick={openDraft}>
            <ClipboardPlus className="size-4" aria-hidden="true" />
            {t('dashboards.watchTasks.create')}
          </Button>
          {selectedCustomer && <p className="text-sm text-muted-foreground">{t('dashboards.watchTasks.sameCustomer')}</p>}
        </div>
      )}
      <Dialog open={Boolean(draft)} onOpenChange={open => { if (!open && !busy.current) setDraft(null) }}>
        <DialogContent onKeyDown={event => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); formRef.current?.requestSubmit() }
        }}>
          <DialogHeader><DialogTitle>{t('dashboards.watchTasks.create')}</DialogTitle><DialogDescription>{t('dashboards.watchTasks.sameCustomer')}</DialogDescription></DialogHeader>
          <form ref={formRef} onSubmit={submit} className="space-y-4">
            <div className="space-y-1"><Label htmlFor="watch-task-title">{t('dashboards.watchTasks.title')}</Label><Input id="watch-task-title" required maxLength={500} value={title} onChange={event => setTitle(event.target.value)} /></div>
            <div className="space-y-1"><Label>{t('dashboards.watchTasks.assignee')}</Label><DealOwnerSelect value={owner} onChange={setOwner} disabled={saving} /></div>
            <div className="space-y-1"><Label htmlFor="watch-task-date">{t('dashboards.watchTasks.due')}</Label><Input id="watch-task-date" type="date" required value={date} onChange={event => setDate(event.target.value)} /></div>
            <ul>{draft?.orders.map(order => <li key={order.id}><LinkButton asChild><Link href={`/backend/sales/orders/${order.id}`} target="_blank">{order.orderNumber}</Link></LinkButton></li>)}</ul>
            {error && <ErrorMessage label={error} />}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={saving} onClick={() => setDraft(null)}>{t('dashboards.watch.cancel')}</Button>
              <Button type="submit" disabled={saving || !owner || !date || !title.trim()}>{t('dashboards.watchTasks.create')}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  )
}
