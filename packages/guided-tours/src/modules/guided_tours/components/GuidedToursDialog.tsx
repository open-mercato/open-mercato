"use client"

import * as React from 'react'
import { Map, Play, RotateCcw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Kbd } from '@open-mercato/ui/primitives/kbd'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { ErrorMessage } from '@open-mercato/ui/backend/detail/ErrorMessage'
import { LoadingMessage } from '@open-mercato/ui/backend/detail/LoadingMessage'
import { guidedTourListResponseSchema, type GuidedTourListItem } from '../data/validators'
import { startGuidedTour } from '../runtime/standalone/start-event'

export const GUIDED_TOURS_LIST_PATH = '/api/guided_tours/tours'

type TourAction = 'start' | 'continue' | 'restart'

type TourView = {
  tour: GuidedTourListItem
  action: TourAction
  currentStep: number
}

export function resolveTourView(tour: GuidedTourListItem): TourView {
  const state = tour.state
  if (!state || state.tourVersion !== tour.version) return { tour, action: 'start', currentStep: 0 }
  if (state.status === 'in_progress') {
    const index = tour.steps.findIndex((step) => step.key === state.stepKey)
    return { tour, action: 'continue', currentStep: index >= 0 ? index + 1 : 1 }
  }
  return { tour, action: 'restart', currentStep: 0 }
}

type LoadState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; tours: GuidedTourListItem[] }

export type GuidedToursDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: React.ComponentProps<typeof DialogContent>['onCloseAutoFocus']
}

export default function GuidedToursDialog({ open, onOpenChange, onCloseAutoFocus }: GuidedToursDialogProps) {
  const t = useT()
  const orgScopeVersion = useOrganizationScopeVersion()
  const [load, setLoad] = React.useState<LoadState>({ status: 'loading' })

  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoad({ status: 'loading' })
    const run = async () => {
      try {
        const call = await apiCall<unknown>(GUIDED_TOURS_LIST_PATH, { cache: 'no-store' })
        if (cancelled) return
        if (call.status === 404) {
          setLoad({ status: 'ready', tours: [] })
          return
        }
        const parsed = call.ok ? guidedTourListResponseSchema.safeParse(call.result) : null
        if (!parsed || !parsed.success) {
          setLoad({ status: 'error' })
          return
        }
        setLoad({ status: 'ready', tours: parsed.data.items })
      } catch {
        if (!cancelled) setLoad({ status: 'error' })
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [open, orgScopeVersion])

  const views = React.useMemo(
    () => (load.status === 'ready' ? load.tours.map(resolveTourView) : []),
    [load],
  )

  const launch = React.useCallback(
    (view: TourView) => {
      onOpenChange(false)
      if (view.action === 'restart') startGuidedTour(view.tour.id, { restart: true })
      else startGuidedTour(view.tour.id)
    },
    [onOpenChange],
  )

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      const first = views[0]
      if (!first) return
      event.preventDefault()
      launch(first)
    }
  }

  const actionLabel = (action: TourAction) => {
    if (action === 'continue') return t('guided_tours.dialog.action.continue', 'Continue')
    if (action === 'restart') return t('guided_tours.dialog.action.restart', 'Restart')
    return t('guided_tours.dialog.action.start', 'Start')
  }

  const renderStatus = (view: TourView) => {
    const { tour } = view
    if (view.action === 'continue') {
      return (
        <>
          <StatusBadge variant="info">{t('guided_tours.dialog.status.inProgress', 'In progress')}</StatusBadge>
          <span className="text-xs text-muted-foreground">
            {t('guided_tours.dialog.stepOf', 'Step {current} of {total}', {
              current: view.currentStep,
              total: tour.stepCount,
            })}
          </span>
        </>
      )
    }
    if (view.action === 'restart') {
      return (
        <>
          <StatusBadge variant="success">{t('guided_tours.dialog.status.completed', 'Completed')}</StatusBadge>
          <span className="text-xs text-muted-foreground">
            {t('guided_tours.dialog.steps', '{count} steps', { count: tour.stepCount })}
          </span>
        </>
      )
    }
    return (
      <>
        <StatusBadge variant="neutral">{t('guided_tours.dialog.status.new', 'New')}</StatusBadge>
        <span className="text-xs text-muted-foreground">
          {t('guided_tours.dialog.steps', '{count} steps', { count: tour.stepCount })}
        </span>
      </>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus} onKeyDown={handleKeyDown} data-testid="guided-tours-dialog">
        <DialogHeader>
          <DialogTitle>{t('guided_tours.title', 'Guided tours')}</DialogTitle>
          <DialogDescription>
            {t(
              'guided_tours.dialog.description',
              'Short walkthroughs of the screens you use. You can leave at any time.',
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {load.status === 'loading' ? (
            <LoadingMessage label={t('guided_tours.dialog.loading', 'Loading guided tours...')} />
          ) : null}
          {load.status === 'error' ? (
            <ErrorMessage label={t('guided_tours.dialog.error', 'Could not load guided tours.')} />
          ) : null}
          {load.status === 'ready' && views.length === 0 ? (
            <EmptyState
              icon={<Map className="size-5" aria-hidden="true" />}
              title={t('guided_tours.dialog.empty.title', 'No tours for your role yet')}
              description={t(
                'guided_tours.dialog.empty.description',
                'Tours appear here when an administrator enables them for screens you can access.',
              )}
            />
          ) : null}
          {views.map((view) => (
            <div
              key={view.tour.id}
              className="flex items-center gap-3 rounded-lg border border-border p-3"
              data-testid={`guided-tour-${view.tour.id}`}
            >
              <div className="flex size-10 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <Map className="size-5" aria-hidden="true" />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate text-sm font-medium text-foreground">
                  {t(view.tour.titleKey, view.tour.titleKey)}
                </span>
                <div className="flex items-center gap-2">{renderStatus(view)}</div>
                {view.action === 'continue' ? (
                  <Progress value={view.currentStep - 1} max={Math.max(view.tour.stepCount, 1)} size="sm" />
                ) : null}
              </div>
              <Button
                type="button"
                size="sm"
                variant={view.action === 'continue' ? 'default' : view.action === 'restart' ? 'ghost' : 'outline'}
                onClick={() => launch(view)}
              >
                {view.action === 'restart' ? (
                  <RotateCcw className="size-4" aria-hidden="true" />
                ) : (
                  <Play className="size-4" aria-hidden="true" />
                )}
                {actionLabel(view.action)}
              </Button>
            </div>
          ))}
        </div>
        <DialogFooter className="items-center sm:justify-between">
          <span className="text-xs text-muted-foreground">
            <Kbd>Esc</Kbd> {t('guided_tours.dialog.hint.close', 'close')} · <Kbd>⌘/Ctrl</Kbd>+<Kbd>Enter</Kbd>{' '}
            {t('guided_tours.dialog.hint.start', 'start the first tour')}
          </span>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('guided_tours.dialog.close', 'Close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
