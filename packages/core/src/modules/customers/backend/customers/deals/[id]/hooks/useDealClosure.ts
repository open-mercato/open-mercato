import * as React from 'react'
import { DEFAULT_DEAL_STATUS_VOCABULARY, type DealStatusVocabulary } from '../../../../../lib/dealStatus'
import { updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import type { DealStatsPayload, GuardedMutationRunner } from './types'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('customers')

type UseDealClosureOptions = {
  vocabulary?: DealStatusVocabulary
  currentDealId: string | null
  dealUpdatedAt: string | null
  runMutationWithContext: GuardedMutationRunner
  confirmDiscardIfDirty: () => Promise<boolean>
  onClosed: () => Promise<void>
}

type UseDealClosureResult = {
  lostDialogOpen: boolean
  wonPopupOpen: boolean
  lostPopupOpen: boolean
  wonStats: DealStatsPayload | null
  lostStats: DealStatsPayload | null
  openLostDialog: () => void
  closeLostDialog: () => void
  closeWonPopup: () => void
  closeLostPopup: () => void
  handleWon: () => Promise<void>
  handleLostConfirm: (input: { lossReasonId: string; lossNotes?: string }) => Promise<void>
}

export function useDealClosure({
  vocabulary = DEFAULT_DEAL_STATUS_VOCABULARY,
  currentDealId,
  dealUpdatedAt,
  runMutationWithContext,
  confirmDiscardIfDirty,
  onClosed,
}: UseDealClosureOptions): UseDealClosureResult {
  const t = useT()
  const [lostDialogOpen, setLostDialogOpen] = React.useState(false)
  const [wonPopupOpen, setWonPopupOpen] = React.useState(false)
  const [lostPopupOpen, setLostPopupOpen] = React.useState(false)
  const [wonStats, setWonStats] = React.useState<DealStatsPayload | null>(null)
  const [lostStats, setLostStats] = React.useState<DealStatsPayload | null>(null)

  const fetchDealStats = React.useCallback(async (): Promise<DealStatsPayload | null> => {
    if (!currentDealId) return null
    try {
      return await readApiResultOrThrow<DealStatsPayload>(
        `/api/customers/deals/${encodeURIComponent(currentDealId)}/stats`,
      )
    } catch (statsError) {
      logger.error('customers.deals.detail.stats failed', { statsError })
      return null
    }
  }, [currentDealId])

  const handleWon = React.useCallback(async () => {
    if (!currentDealId) return
    const scopeVersion = getCurrentOrganizationScopeVersion()
    if (!(await confirmDiscardIfDirty())) return
    if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
    try {
      await runMutationWithContext(
        () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(dealUpdatedAt),
          () => updateCrud('customers/deals', { id: currentDealId, closureOutcome: 'won', status: vocabulary.won[0] }),
        ),
        { id: currentDealId, closureOutcome: 'won', status: vocabulary.won[0], operation: 'closeWon' },
      )
    } catch (err) {
      if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
      if (!surfaceRecordConflict(err, t, { onRefresh: () => { void onClosed() } })) {
        flash(t('customers.deals.detail.closeWonError', 'Failed to mark deal as won.'), 'error')
      }
      return
    }
    if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
    const stats = await fetchDealStats()
    if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
    setWonStats(stats)
    setWonPopupOpen(true)
    await onClosed()
  }, [confirmDiscardIfDirty, currentDealId, dealUpdatedAt, fetchDealStats, onClosed, runMutationWithContext, t, vocabulary])

  const handleLostConfirm = React.useCallback(
    async (input: { lossReasonId: string; lossNotes?: string }) => {
      if (!currentDealId) return
      const scopeVersion = getCurrentOrganizationScopeVersion()
      if (!(await confirmDiscardIfDirty())) return
      if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
      const lossPayload = {
        id: currentDealId,
        closureOutcome: 'lost' as const,
        status: vocabulary.lost[0],
        lossReasonId: input.lossReasonId,
        ...(input.lossNotes ? { lossNotes: input.lossNotes } : {}),
      }
      try {
        await runMutationWithContext(
          () => withScopedApiRequestHeaders(
            buildOptimisticLockHeader(dealUpdatedAt),
            () => updateCrud('customers/deals', lossPayload),
          ),
          {
            ...lossPayload,
            operation: 'closeLost',
          },
        )
      } catch (err) {
        if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
        if (!surfaceRecordConflict(err, t, { onRefresh: () => { void onClosed() } })) {
          flash(t('customers.deals.detail.closeLostError', 'Failed to mark deal as lost.'), 'error')
        }
        return
      }
      if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
      setLostDialogOpen(false)
      const stats = await fetchDealStats()
      if (getCurrentOrganizationScopeVersion() !== scopeVersion) return
      setLostStats(stats)
      setLostPopupOpen(true)
      await onClosed()
    },
    [confirmDiscardIfDirty, currentDealId, dealUpdatedAt, fetchDealStats, onClosed, runMutationWithContext, t, vocabulary],
  )

  const openLostDialog = React.useCallback(() => setLostDialogOpen(true), [])
  const closeLostDialog = React.useCallback(() => setLostDialogOpen(false), [])
  const closeWonPopup = React.useCallback(() => setWonPopupOpen(false), [])
  const closeLostPopup = React.useCallback(() => setLostPopupOpen(false), [])

  return {
    lostDialogOpen,
    wonPopupOpen,
    lostPopupOpen,
    wonStats,
    lostStats,
    openLostDialog,
    closeLostDialog,
    closeWonPopup,
    closeLostPopup,
    handleWon,
    handleLostConfirm,
  }
}
