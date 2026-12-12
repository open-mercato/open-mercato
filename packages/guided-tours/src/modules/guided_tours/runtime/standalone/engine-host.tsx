"use client"

import * as React from 'react'
import { SkipForward } from 'lucide-react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import type { GuidedTourStepResponse } from '../../data/validators'
import { TourRuntimeHost } from '../core/runtime-host'
import type { TourEngine } from './engine'
import { CenteredTourPanel, StepFooter, StepProgress } from './panels'

export type StandaloneTourHostProps = {
  engine: TourEngine
  translate: TranslateFn
  container: Element
}

type EventAdvanceProps = {
  event: string
  stepKey: string
  onAdvance: (stepKey: string) => void
}

function EventAdvance({ event, stepKey, onAdvance }: EventAdvanceProps) {
  useAppEvent(event, () => onAdvance(stepKey), [event, stepKey])
  return null
}

function waitingHintKey(step: GuidedTourStepResponse): string | null {
  switch (step.advanceOn.type) {
    case 'click':
      return 'guided_tours.standalone.waiting.click'
    case 'route':
      return 'guided_tours.standalone.waiting.route'
    case 'event':
      return 'guided_tours.standalone.waiting.event'
    case 'next':
      return null
  }
}

const WAITING_FALLBACKS: Record<string, string> = {
  'guided_tours.standalone.waiting.click': 'Waiting for you to click it',
  'guided_tours.standalone.waiting.route': 'Waiting for you to open it',
  'guided_tours.standalone.waiting.event': 'Waiting for the action to finish',
}

export function StandaloneTourHost({ engine, translate: t, container }: StandaloneTourHostProps) {
  const view = React.useSyncExternalStore(engine.subscribe, engine.getView, engine.getView)
  const { engine: state, rect } = view
  const tour = state.tour
  const step = tour && state.status === 'running' ? tour.steps[state.stepIndex] ?? null : null
  const total = tour?.steps.length ?? 0
  const isLast = state.stepIndex >= total - 1
  const endTourLabel = t('guided_tours.standalone.endTour', 'End tour')
  const dispatch = engine.dispatch
  const advanceOnNext = step?.advanceOn.type === 'next' && state.anchor === 'found'

  React.useEffect(() => {
    if (!advanceOnNext) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
      event.preventDefault()
      dispatch({ type: 'next' })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [advanceOnNext, dispatch])

  const onAdvance = React.useCallback((stepKey: string) => dispatch({ type: 'advance', stepKey }), [dispatch])
  const onDismiss = React.useCallback(() => dispatch({ type: 'dismiss' }), [dispatch])

  if (state.status === 'completed') {
    const close = () => dispatch({ type: 'close' })
    return (
      <CenteredTourPanel
        slot="guided-tour-completed"
        title={t('guided_tours.standalone.completed.title', 'Tour completed')}
        closeLabel={t('guided_tours.standalone.close', 'Close')}
        onClose={close}
        container={container}
        footer={
          <>
            <span />
            <Button type="button" size="sm" onClick={close}>
              {t('guided_tours.standalone.completed.done', 'Done')}
            </Button>
          </>
        }
      >
        {t('guided_tours.standalone.completed.body', 'You are all set. You can replay this tour any time from the help menu.')}
      </CenteredTourPanel>
    )
  }

  if (!step) return null

  const progress = {
    current: state.stepIndex + 1,
    total,
    label: t('guided_tours.standalone.stepOf', 'Step {current} of {total}', {
      current: state.stepIndex + 1,
      total,
    }),
  }
  const eventListener =
    step.advanceOn.type === 'event' ? (
      <EventAdvance event={step.advanceOn.event} stepKey={step.key} onAdvance={onAdvance} />
    ) : null

  if (state.anchor === 'missing') {
    return (
      <>
        {eventListener}
        <CenteredTourPanel
          slot="guided-tour-anchor-missing"
          title={t('guided_tours.standalone.anchorMissing.title', "We can't find this element")}
          closeLabel={endTourLabel}
          onClose={onDismiss}
          container={container}
          footer={
            <>
              <StepProgress {...progress} />
              <div className="flex items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>
                  {endTourLabel}
                </Button>
                <Button type="button" size="sm" onClick={() => dispatch({ type: 'skip' })}>
                  <SkipForward className="size-4" aria-hidden="true" />
                  {t('guided_tours.standalone.skipStep', 'Skip step')}
                </Button>
              </div>
            </>
          }
        >
          <Alert status="warning">
            {t(
              'guided_tours.standalone.anchorMissing.body',
              "This element isn't visible on this page. It may need a permission you don't have.",
            )}
          </Alert>
        </CenteredTourPanel>
      </>
    )
  }

  const hintKey = waitingHintKey(step)
  const footer = (
    <StepFooter
      progress={progress}
      waitingHint={hintKey ? t(hintKey, WAITING_FALLBACKS[hintKey]) : null}
      backLabel={t('guided_tours.standalone.back', 'Back')}
      nextLabel={isLast ? t('guided_tours.standalone.finish', 'Finish') : t('guided_tours.standalone.next', 'Next')}
      canGoBack={state.stepIndex > 0}
      onBack={() => dispatch({ type: 'back' })}
      onNext={() => dispatch({ type: 'next' })}
    />
  )

  return (
    <>
      {eventListener}
      {rect && state.anchor === 'found' ? (
        <TourRuntimeHost
          container={container}
          onDismiss={onDismiss}
          labels={{ close: endTourLabel }}
          highlight={{
            anchor: step.anchor,
            params: step.anchorParams,
            rect,
            title: t(step.titleKey),
            body: step.bodyKey ? t(step.bodyKey) : undefined,
            placement: step.placement ?? 'auto',
            block: 'none',
            variant: 'spotlight',
            footer,
          }}
        />
      ) : null}
    </>
  )
}
