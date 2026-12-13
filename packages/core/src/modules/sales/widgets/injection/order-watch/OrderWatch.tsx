'use client'

import * as React from 'react'
import Link from 'next/link'
import { ArrowLeft, CheckCheck, ChevronDown, ChevronUp, Eye, EyeOff, SlidersHorizontal, Truck } from 'lucide-react'
import type { DashboardWidgetRenderContext } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'
import { Pagination } from '@open-mercato/ui/primitives/pagination'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { TileHeader } from '@open-mercato/ui/backend/charts'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useCurrentOrganization } from '@open-mercato/ui/backend/BackendChromeProvider'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { isOrderWatchGoal, requestedWatchHours, type WatchedOrder } from '@open-mercato/core/modules/dashboards/lib/orderWatch'
import { loadOrderWatch, WATCH_NAME, type OrderWatchReview } from './orderWatchClient'
import { OrderWatchTasks } from './OrderWatchTasks'

export { isOrderWatchGoal }

type Props = {
  mode: 'brief' | 'ask'
  context: DashboardWidgetRenderContext
  refreshToken?: number
  goal?: string
  /** Leaves the ask view; shown as "Back to Brief" next to the other actions. */
  onExit?: () => void
}

type GroupKey = 'matches' | 'new' | 'still' | 'exited'

const PAGE_SIZE = 25

/** Orders that left the watch: a plain list, because follow-up tasks only apply to orders still waiting. */
function OrderRows({ records }: { records: WatchedOrder[] }) {
  const [page, setPage] = React.useState(1)
  const start = (page - 1) * PAGE_SIZE
  return (
    <div className="space-y-3">
      <ul className="grid gap-1 sm:grid-cols-2 xl:grid-cols-3">
        {records.slice(start, start + PAGE_SIZE).map((record) => (
          <li key={record.id} className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm hover:bg-muted/50">
            <LinkButton asChild><Link href={'/backend/sales/orders/' + record.id}>{record.orderNumber}</Link></LinkButton>
          </li>
        ))}
      </ul>
      {records.length > PAGE_SIZE ? <Pagination page={page} pageSize={PAGE_SIZE} total={records.length} onPageChange={setPage} /> : null}
    </div>
  )
}

export function OrderWatch(props: Props) {
  const activeOrganization = useCurrentOrganization()?.id
  if (props.mode === 'ask' && !isOrderWatchGoal(props.goal ?? '')) return null
  return <OrderWatchPanel key={[props.context.tenantId, props.context.organizationId, activeOrganization, props.context.userId, props.goal].join(':')} {...props} />
}

function OrderWatchPanel({ mode, goal, refreshToken, onExit }: Props) {
  const t = useT()
  const [hours, setHours] = React.useState<number | null>(mode === 'ask' ? requestedWatchHours(goal ?? '') : null)
  const [draft, setDraft] = React.useState('')
  const [editing, setEditing] = React.useState(false)
  const [loaded, setLoaded] = React.useState<OrderWatchReview | null>(null)
  const [busy, setBusy] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [failure, setFailure] = React.useState<'load' | 'large' | 'write' | null>(null)
  const [revision, reload] = React.useReducer((value: number) => value + 1, 0)
  const [groupKey, setGroupKey] = React.useState<GroupKey | null>(null)
  const [listOpen, setListOpen] = React.useState(mode === 'ask')
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'dashboard-order-watch' })
  React.useEffect(() => {
    const abort = new AbortController()
    setBusy(true)
    setFailure(null)
    setLoaded(null)
    loadOrderWatch(mode === 'brief', hours, abort.signal).then((result) => {
      if (!abort.signal.aborted) setLoaded(result)
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return
      const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : null
      if (mode === 'brief' && (status === 403 || status === 404)) return
      setFailure(status === 422 ? 'large' : 'load')
    }).finally(() => { if (!abort.signal.aborted) setBusy(false) })
    return () => abort.abort()
  }, [hours, mode, refreshToken, revision])

  const persist = async (stop: boolean) => {
    if (!loaded || saving) return
    setSaving(true)
    setFailure(null)
    const { saved, records, tableId, endpoint } = loaded
    const payload = {
      perspectiveId: saved?.id, name: WATCH_NAME,
      settings: { recordWatch: { hours: loaded.hours, reviewedIds: records.map((record) => record.id) } },
    }
    try {
      await runMutation({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(saved?.updatedAt ?? null), () =>
          apiCallOrThrow(stop ? endpoint + '/' + saved?.id : endpoint, stop ? { method: 'DELETE' } : {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
          })),
        context: { formId: 'dashboard-order-watch', resourceKind: 'perspectives.perspective', resourceId: saved?.id ?? tableId, retryLastMutation },
        mutationPayload: stop ? {} : payload,
      })
      setEditing(false)
      reload()
    } catch (error) {
      if (!surfaceRecordConflict(error, t)) setFailure('write')
    } finally {
      setSaving(false)
    }
  }

  const backButton = onExit ? (
    <Button type="button" variant="outline" onClick={onExit}>
      <ArrowLeft className="size-4" aria-hidden="true" />
      {t('dashboards.widgets.ask.backToBrief')}
    </Button>
  ) : null
  if (busy) return mode === 'brief' ? null : <div className="mx-auto w-full max-w-6xl space-y-5">{backButton}<LoadingMessage label={t('dashboards.watch.loading')} /></div>
  if (!loaded) {
    if (!failure) return null
    return (
      <div className={mode === 'ask' ? 'mx-auto w-full max-w-6xl space-y-5' : undefined}>
        {backButton}
        <ErrorMessage label={t(`dashboards.watch.${failure}`)} action={<Button type="button" variant="outline" onClick={reload}>{t('dashboards.watch.retry')}</Button>} />
      </div>
    )
  }
  const sameRule = loaded.saved?.settings.recordWatch?.hours === loaded.hours
  const canPreview = Number.isInteger(Number(draft)) && Number(draft) >= 1 && Number(draft) <= 8760
  const groups: Array<{ key: GroupKey; label: string; records: WatchedOrder[] }> = sameRule
    ? [
        { key: 'new', label: t('dashboards.watch.new'), records: loaded.added },
        { key: 'still', label: t('dashboards.watch.still'), records: loaded.still },
        { key: 'exited', label: t('dashboards.watch.exited'), records: loaded.exited },
      ]
    : [{ key: 'matches', label: t('dashboards.watch.matches'), records: loaded.records }]
  const active = groups.find((group) => group.key === groupKey) ?? groups.find((group) => group.records.length > 0) ?? groups[0]
  const title = t('dashboards.watch.title')
  const rule = t('dashboards.watch.rule', { hours: loaded.hours })
  const confirmStop = async () => {
    const confirmed = await confirm({
      title: t('dashboards.watch.stopConfirm.title'),
      text: t('dashboards.watch.stopConfirm.text'),
      confirmText: t('dashboards.watch.stop'),
      cancelText: t('dashboards.watch.cancel'),
      variant: 'destructive',
    })
    if (confirmed) void persist(true)
  }

  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" disabled={saving || editing} onClick={() => { setDraft(String(loaded.hours)); setEditing(true) }}>
        <SlidersHorizontal className="size-4" aria-hidden="true" />
        {t('dashboards.watch.edit')}
      </Button>
      {loaded.saved ? (
        <Button type="button" variant="outline" disabled={saving} onClick={() => void confirmStop()}>
          <EyeOff className="size-4" aria-hidden="true" />
          {t('dashboards.watch.stop')}
        </Button>
      ) : null}
      <Button type="button" disabled={saving || editing} onClick={() => void persist(false)}>
        {sameRule ? <CheckCheck className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
        {t(sameRule ? 'dashboards.watch.review' : 'dashboards.watch.save')}
      </Button>
    </div>
  )

  const list = active.records.length === 0
    ? <p className="rounded-xl bg-muted/50 px-4 py-6 text-center text-sm text-muted-foreground">{t('dashboards.watch.empty')}</p>
    : active.key === 'exited'
      ? <OrderRows key={active.key} records={active.records} />
      : <OrderWatchTasks key={active.key} orders={active.records} fallback={<OrderRows records={active.records} />} />

  const body = (
    <>
      {editing ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault()
          if (canPreview) { setHours(Number(draft)); setEditing(false) }
        }}>
          <div className="space-y-1.5">
            <Label htmlFor="order-watch-hours">{t('dashboards.watch.hours')}</Label>
            <Input id="order-watch-hours" className="w-40" type="number" min={1} max={8760} step={1} required autoFocus value={draft} onChange={(event) => setDraft(event.target.value)} />
          </div>
          <Button type="submit" disabled={!canPreview}>{t('dashboards.watch.preview')}</Button>
          <Button type="button" variant="outline" onClick={() => setEditing(false)}>{t('dashboards.watch.cancel')}</Button>
        </form>
      ) : null}
      {failure === 'write' ? <ErrorMessage label={t('dashboards.watch.write')} action={<Button type="button" size="sm" variant="outline" onClick={reload}>{t('dashboards.watch.retry')}</Button>} /> : null}
      <div className="flex flex-wrap items-center gap-3">
        {sameRule ? (
          <SegmentedControl value={active.key} onValueChange={(value) => { setGroupKey(value as GroupKey); setListOpen(true) }} aria-label={t('dashboards.watch.since')}>
            {groups.map((group) => (
              <SegmentedControlItem key={group.key} value={group.key} aria-label={`${group.label} (${group.records.length})`} className="gap-2">
                {group.label}
                <Tag variant={group.key === 'new' && group.records.length > 0 ? 'warning' : 'neutral'}>{group.records.length}</Tag>
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        ) : (
          <p className="flex items-center gap-2 text-base text-muted-foreground">
            {active.label}
            <Tag variant="neutral">{active.records.length}</Tag>
          </p>
        )}
        {mode === 'brief' ? (
          <Button type="button" variant="outline" className="ml-auto" aria-expanded={listOpen} onClick={() => setListOpen((open) => !open)}>
            {listOpen ? <ChevronUp className="size-4" aria-hidden="true" /> : <ChevronDown className="size-4" aria-hidden="true" />}
            {t(listOpen ? 'dashboards.watch.hideList' : 'dashboards.watch.showList')}
          </Button>
        ) : null}
      </div>
      {listOpen ? list : null}
    </>
  )

  if (mode === 'brief') {
    return (
      <section aria-label={title} className="space-y-4 rounded-2xl bg-card p-5 shadow-xs" data-slot="order-watch">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 space-y-2">
            <TileHeader as="h2" title={title} icon={<Truck />} />
            <p className="text-base text-foreground">{rule}</p>
          </div>
          {actions}
        </div>
        {body}
        {ConfirmDialogElement}
      </section>
    )
  }

  return (
    <section aria-label={title} className="mx-auto w-full max-w-6xl space-y-5" data-slot="order-watch">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {backButton}
        {actions}
      </div>
      <div className="space-y-2">
        <h2 className="text-balance text-3xl leading-tight tracking-tight text-foreground">{title}</h2>
        <p className="text-sm text-muted-foreground">{rule}</p>
      </div>
      <div className="space-y-4 rounded-2xl bg-card p-5 shadow-xs">{body}</div>
      {ConfirmDialogElement}
    </section>
  )
}
