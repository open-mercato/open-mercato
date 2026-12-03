"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { QuoteViewTrackerApi } from './types'

export type QuoteViewTrackingNoticeChannel = 'public_link' | 'portal'

export type QuoteViewTrackingNoticeProps = {
  tracker: QuoteViewTrackerApi
  channel?: QuoteViewTrackingNoticeChannel
}

type NoticeStage = 'hidden' | 'linkInvalid' | 'objected' | 'undecided' | 'on' | 'declined'

type DialogAction = { label: string; run: () => void }

function resolveStage(tracker: QuoteViewTrackerApi): NoticeStage {
  const block = tracker.viewTracking
  if (tracker.linkInvalid) return 'linkInvalid'
  if (!block || block.mode === 'off') return 'hidden'
  if (block.objected || tracker.decision === 'objected') return 'objected'
  if (tracker.decision === 'allowed' || tracker.decision === 'acknowledged') return 'on'
  if (tracker.decision === 'declined') return 'declined'
  return 'undecided'
}

export function QuoteViewTrackingNotice({ tracker, channel = 'public_link' }: QuoteViewTrackingNoticeProps) {
  const t = useT()
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const block = tracker.viewTracking
  const stage = resolveStage(tracker)
  const organization = block?.controllerName ?? ''
  const isPortal = channel === 'portal'
  const mode = block?.mode ?? 'off'

  const runObjection = React.useCallback(async () => {
    const saved = await tracker.object()
    if (saved) setDialogOpen(false)
  }, [tracker])

  const allowFromDialog = React.useCallback(() => {
    tracker.allow()
    setDialogOpen(false)
  }, [tracker])

  const dialogAction = React.useMemo<DialogAction | null>(() => {
    if (stage === 'on') {
      return mode === 'consent'
        ? { label: t('sales.quotes.public.tracking.stopRecording', 'Stop recording'), run: () => void runObjection() }
        : { label: t('sales.quotes.public.tracking.object', "Don't record visits of this quote"), run: () => void runObjection() }
    }
    if (stage === 'declined') {
      return { label: t('sales.quotes.public.tracking.allow', 'Allow'), run: allowFromDialog }
    }
    return null
  }, [allowFromDialog, mode, runObjection, stage, t])

  const handleDialogKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
    if (!dialogAction || tracker.busy) return
    event.preventDefault()
    dialogAction.run()
  }, [dialogAction, tracker.busy])

  if (stage === 'hidden') return null

  const choiceNotSavedMessage = tracker.choiceNotSaved ? (
    <p className="text-xs text-status-error-text" role="alert">
      {t('sales.quotes.public.tracking.choiceNotSaved', 'Your choice may not have been saved, please try again')}
    </p>
  ) : null

  const detailsLink = (
    <LinkButton type="button" size="sm" variant="black" underline="always" onClick={() => setDialogOpen(true)}>
      {t('sales.quotes.public.tracking.details', 'Details')}
    </LinkButton>
  )

  const dialog = (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogContent onKeyDown={handleDialogKeyDown} data-quote-view-tracking-dialog="">
        <DialogHeader>
          <DialogTitle>{t('sales.quotes.public.tracking.detailsTitle', 'View statistics')}</DialogTitle>
          <DialogDescription>
            {t(
              'sales.quotes.public.tracking.detailsText',
              '{{organization}} records when and for how long this quote is viewed, how far it is scrolled and whether it is printed, to follow up on it. No IP address, cookies or device data are stored. This data is kept for {{retentionDays}} days. You can change your choice at any time.',
              { organization, retentionDays: block?.retentionDays ?? 0 },
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {isPortal ? (
            <p>{t('sales.quotes.public.tracking.portalAccount', 'Your visits are linked to your customer account.')}</p>
          ) : null}
          {block?.privacyPolicyUrl ? (
            <p>
              <a
                href={block.privacyPolicyUrl}
                target="_blank"
                rel="noopener noreferrer"
                referrerPolicy="no-referrer"
                className="text-primary underline underline-offset-4"
              >
                {t('sales.quotes.public.tracking.privacyPolicy', 'Privacy policy of {{organization}}', { organization })}
              </a>
            </p>
          ) : null}
          {stage === 'objected' ? (
            <p>
              {t(
                'sales.quotes.public.tracking.askToRecordAgain',
                'Ask {{organization}} if you want visits of this quote to be recorded again.',
                { organization },
              )}
            </p>
          ) : null}
          {stage === 'declined' ? (
            <p>
              {t(
                'sales.quotes.public.tracking.refusalNotRemembered',
                'Nothing is recorded. Your choice is not stored, so you will be asked again the next time you open this quote.',
              )}
            </p>
          ) : null}
          {choiceNotSavedMessage}
        </div>
        {dialogAction ? (
          <DialogFooter>
            <Button type="button" variant="outline" onClick={dialogAction.run} disabled={tracker.busy}>
              {dialogAction.label}
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  )

  if (stage === 'undecided') {
    return (
      <>
        <aside
          className="fixed inset-x-0 bottom-0 z-sticky border-t border-border bg-card text-card-foreground shadow-lg"
          aria-label={t('sales.quotes.public.tracking.regionLabel', 'View statistics notice')}
          data-quote-view-tracking-notice="bar"
        >
          <div className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1 text-sm">
              <p>
                {t(
                  'sales.quotes.public.tracking.bar',
                  '{{organization}} collects view statistics for this quote to follow up on it.',
                  { organization },
                )}
                {isPortal ? ` ${t('sales.quotes.public.tracking.portalSuffix', '(linked to your customer account)')}` : null}{' '}
                {detailsLink}
              </p>
              {choiceNotSavedMessage}
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              {mode === 'consent' ? (
                <>
                  <Button type="button" variant="outline" size="sm" onClick={tracker.allow} disabled={tracker.busy}>
                    {t('sales.quotes.public.tracking.allow', 'Allow')}
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={tracker.decline} disabled={tracker.busy}>
                    {t('sales.quotes.public.tracking.deny', "Don't allow")}
                  </Button>
                </>
              ) : (
                <>
                  <Button type="button" variant="outline" size="sm" onClick={tracker.acknowledge} disabled={tracker.busy}>
                    {t('sales.quotes.public.tracking.acknowledge', 'OK')}
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => void runObjection()} disabled={tracker.busy}>
                    {t('sales.quotes.public.tracking.object', "Don't record visits of this quote")}
                  </Button>
                </>
              )}
            </div>
          </div>
        </aside>
        {dialog}
      </>
    )
  }

  const statusText =
    stage === 'linkInvalid'
      ? t('sales.quotes.public.tracking.linkInvalid', 'This link is no longer valid; nothing is recorded through it.')
      : stage === 'on' && !tracker.recordingStopped
        ? t('sales.quotes.public.tracking.footerOn', 'View statistics: on')
        : stage === 'objected'
          ? t('sales.quotes.public.tracking.objectedFooter', 'View statistics: off')
          : t('sales.quotes.public.tracking.footerOff', 'View statistics: off')

  return (
    <>
      <aside
        className="fixed inset-x-0 bottom-0 z-sticky border-t border-border bg-card text-card-foreground"
        aria-label={t('sales.quotes.public.tracking.regionLabel', 'View statistics notice')}
        data-quote-view-tracking-notice="line"
      >
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-xs text-muted-foreground">
          <span role="status">{statusText}</span>
          {stage === 'objected' ? (
            <span>{t('sales.quotes.public.tracking.objected', 'Visits of this quote will not be recorded.')}</span>
          ) : null}
          {stage === 'declined' ? (
            <span>{t('sales.quotes.public.tracking.askedAgain', 'You will be asked again the next time you open this quote.')}</span>
          ) : null}
          {stage === 'on' || stage === 'declined' ? (
            <LinkButton type="button" size="sm" variant="black" underline="always" onClick={() => setDialogOpen(true)}>
              {t('sales.quotes.public.tracking.change', 'Change')}
            </LinkButton>
          ) : null}
          {stage === 'objected' ? detailsLink : null}
          {choiceNotSavedMessage}
        </div>
      </aside>
      {stage === 'linkInvalid' ? null : dialog}
    </>
  )
}

export default QuoteViewTrackingNotice
