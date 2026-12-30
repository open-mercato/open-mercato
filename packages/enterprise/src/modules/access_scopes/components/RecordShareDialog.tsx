"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { LookupSinglePicker, useLookupLabelMap } from '@open-mercato/ui/backend/inputs/LookupPickers'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Label } from '@open-mercato/ui/primitives/label'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { AccessScopeEffectiveAccessResponse, AccessScopeRecordShareItem } from '../data/validators'
import { RECORD_SHARES_API, readRecordShareError } from '../lib/recordShareContract'
import { SHARE_GRANTEE_KINDS, shareLookupSources, type ShareGranteeKind } from './recordShareLookups'

const EFFECTIVE_ACCESS_API = '/api/access_scopes/effective-access'
const SHARES_PAGE_SIZE = '100'

type ShareAccess = AccessScopeRecordShareItem['access']

type ShareMutationContext = {
  retryLastMutation: () => Promise<boolean>
  entityId: string
  recordId: string
}

type ShareChangeResult = {
  id: string
  granteeKind: ShareGranteeKind
  granteeId: string
  access: ShareAccess
  changed: boolean
  effective: boolean
}

export type GranteeAccessCheck =
  | { status: 'allowed' }
  | { status: 'blocked'; layer: 'feature' | 'companies' | 'relationship' }
  | { status: 'restricted' }

export type RecordShareCheckerConfig = {
  feature: string
  organizationId: string | null
}

export function describeGranteeAccess(report: AccessScopeEffectiveAccessResponse): GranteeAccessCheck {
  if (report.layers.feature.status === 'denied') return { status: 'blocked', layer: 'feature' }
  if (report.layers.companies.status === 'denied') return { status: 'blocked', layer: 'companies' }
  const relationship = report.layers.relationship
  if ('record' in relationship && relationship.record && relationship.record.read === false) {
    return { status: 'blocked', layer: 'relationship' }
  }
  if (report.layers.restrictions.status === 'restricted') return { status: 'restricted' }
  return { status: 'allowed' }
}

export type RecordShareDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  entityId: string
  recordId: string
  recordLabel?: string | null
  canShare: boolean
  currentUserId?: string | null
  checker?: RecordShareCheckerConfig | null
}

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

function useGranteeLabels(shares: readonly AccessScopeRecordShareItem[], canShare: boolean) {
  const serverLabels = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const share of shares) {
      if (share.granteeLabel) map.set(`${share.granteeKind}:${share.granteeId}`, share.granteeLabel)
    }
    return map
  }, [shares])
  const idsOf = (kind: ShareGranteeKind) => (
    canShare
      ? shares.filter((share) => share.granteeKind === kind && !share.granteeLabel).map((share) => share.granteeId)
      : []
  )
  const users = useLookupLabelMap(shareLookupSources.user, idsOf('user'))
  const teams = useLookupLabelMap(shareLookupSources.team, idsOf('team'))
  const roles = useLookupLabelMap(shareLookupSources.role, idsOf('role'))
  return React.useCallback((kind: ShareGranteeKind, id: string) => {
    const fromServer = serverLabels.get(`${kind}:${id}`)
    if (fromServer) return fromServer
    const labels = kind === 'user' ? users : kind === 'team' ? teams : roles
    return labels[id] ?? id
  }, [roles, serverLabels, teams, users])
}

export function RecordShareDialog({ open, onOpenChange, entityId, recordId, recordLabel, canShare, currentUserId = null, checker }: RecordShareDialogProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation<ShareMutationContext>({
    contextId: `access_scopes.record-share:${recordId}`,
  })
  const [shares, setShares] = React.useState<AccessScopeRecordShareItem[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [granteeKind, setGranteeKind] = React.useState<ShareGranteeKind>('user')
  const [granteeId, setGranteeId] = React.useState('')
  const [access, setAccess] = React.useState<ShareAccess>('read')
  const [isSaving, setIsSaving] = React.useState(false)
  const [result, setResult] = React.useState<ShareChangeResult | null>(null)
  const [granteeCheck, setGranteeCheck] = React.useState<GranteeAccessCheck | null>(null)
  const [existing, setExisting] = React.useState<{ shareId: string; access: ShareAccess } | null>(null)
  const [inlineError, setInlineError] = React.useState<string | null>(null)
  const loadSeqRef = React.useRef(0)
  const checkSeqRef = React.useRef(0)
  const granteeLabel = useGranteeLabels(shares, canShare)

  const kindLabel = React.useCallback((kind: ShareGranteeKind) => {
    if (kind === 'team') return t('access_scopes.recordShares.kind.team', 'Team')
    if (kind === 'role') return t('access_scopes.recordShares.kind.role', 'Role')
    return t('access_scopes.recordShares.kind.user', 'User')
  }, [t])
  const levelLabel = React.useCallback((level: ShareAccess) => level === 'edit'
    ? t('access_scopes.recordShares.level.edit', 'Can edit')
    : t('access_scopes.recordShares.level.read', 'Can view'), [t])

  const load = React.useCallback(async () => {
    const seq = loadSeqRef.current + 1
    loadSeqRef.current = seq
    setIsLoading(true)
    setLoadFailed(false)
    const params = new URLSearchParams({ entityId, recordId, pageSize: SHARES_PAGE_SIZE })
    let response: Awaited<ReturnType<typeof apiCall<{ items?: AccessScopeRecordShareItem[] }>>>
    try {
      response = await apiCall<{ items?: AccessScopeRecordShareItem[] }>(`${RECORD_SHARES_API}?${params.toString()}`)
    } catch {
      if (loadSeqRef.current !== seq) return []
      setLoadFailed(true)
      setIsLoading(false)
      return []
    }
    if (loadSeqRef.current !== seq) return []
    if (!response.ok) {
      setLoadFailed(true)
      setIsLoading(false)
      return []
    }
    const items = Array.isArray(response.result?.items) ? response.result.items : []
    setShares(items)
    setIsLoading(false)
    return items
  }, [entityId, recordId])

  React.useEffect(() => {
    loadSeqRef.current += 1
    checkSeqRef.current += 1
    if (!open) return
    setGranteeKind('user')
    setGranteeId('')
    setAccess('read')
    setResult(null)
    setGranteeCheck(null)
    setExisting(null)
    setInlineError(null)
    void load()
  }, [load, open])

  const mutate = React.useCallback(async <TResult,>(
    method: 'POST' | 'PUT' | 'DELETE',
    body: Record<string, unknown>,
    updatedAt: string | null,
  ): Promise<TResult> => {
    let output: TResult | undefined
    await runMutation({
      context: { retryLastMutation, entityId, recordId },
      mutationPayload: { method, ...body },
      operation: async () => {
        const call = () => readApiResultOrThrow<TResult>(RECORD_SHARES_API, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        output = updatedAt ? await withScopedApiRequestHeaders(buildOptimisticLockHeader(updatedAt), call) : await call()
        return output
      },
    })
    return output as TResult
  }, [entityId, recordId, retryLastMutation, runMutation])

  const runGranteeCheck = React.useCallback(async (userId: string) => {
    if (!checker) return
    const seq = checkSeqRef.current + 1
    checkSeqRef.current = seq
    const params = new URLSearchParams({ userId, feature: checker.feature, entityId, recordId })
    if (checker.organizationId) params.set('organizationId', checker.organizationId)
    const response = await apiCall<AccessScopeEffectiveAccessResponse>(`${EFFECTIVE_ACCESS_API}?${params.toString()}`)
    if (checkSeqRef.current !== seq) return
    if (response.ok && response.result) setGranteeCheck(describeGranteeAccess(response.result))
  }, [checker, entityId, recordId])

  const reportFailure = React.useCallback((error: unknown, fallback: string, attempted: ShareAccess) => {
    const shareError = readRecordShareError(error)
    if (shareError?.kind === 'exists') {
      const current = shareError.shareId ? shares.find((share) => share.id === shareError.shareId) : undefined
      if (shareError.shareId) setExisting({ shareId: shareError.shareId, access: attempted })
      if (current) {
        setInlineError(t('access_scopes.recordShares.errors.exists', 'This record is already shared with {grantee} as "{level}".', {
          grantee: granteeLabel(current.granteeKind, current.granteeId),
          level: levelLabel(current.access),
        }))
      } else {
        setInlineError(t('access_scopes.recordShares.errors.existsGeneric', 'This record is already shared with this grantee.'))
      }
      return
    }
    if (shareError?.kind === 'escalation') {
      setInlineError(t('access_scopes.recordShares.errors.escalation', 'You can only give edit access when you can edit this record yourself. Share it as "Can view" instead.'))
      return
    }
    if (shareError?.kind === 'denied') {
      setInlineError(t('access_scopes.recordShares.errors.denied', 'Only the record owner or a user allowed to manage shares can change who this record is shared with.'))
      return
    }
    if (shareError?.kind === 'unsupported') {
      setInlineError(t('access_scopes.recordShares.errors.unsupported', 'This record type cannot be shared.'))
      return
    }
    if (surfaceRecordConflict(error, t, { onRefresh: () => void load() })) return
    flash(readErrorMessage(error) ?? fallback, 'error')
  }, [granteeKind, granteeLabel, kindLabel, levelLabel, load, shares, t])

  const afterChange = React.useCallback(async (change: ShareChangeResult) => {
    setResult(change)
    setGranteeCheck(null)
    if (change.granteeKind === 'user' && change.effective) await runGranteeCheck(change.granteeId)
    await load()
  }, [load, runGranteeCheck])

  const submit = React.useCallback(async () => {
    if (!canShare || !granteeId || isSaving) return
    setIsSaving(true)
    setInlineError(null)
    setExisting(null)
    try {
      const change = await mutate<ShareChangeResult>('POST', { entityId, recordId, granteeKind, granteeId, access }, null)
      flash(t('access_scopes.recordShares.saved', 'Record shared.'), 'success')
      setGranteeId('')
      await afterChange(change)
    } catch (error) {
      reportFailure(error, t('access_scopes.recordShares.errors.save', 'Could not share the record.'), access)
    } finally {
      setIsSaving(false)
    }
  }, [access, afterChange, canShare, entityId, granteeId, granteeKind, isSaving, mutate, recordId, reportFailure, t])

  const changeLevel = React.useCallback(async (shareId: string, level: ShareAccess) => {
    setIsSaving(true)
    setInlineError(null)
    try {
      const current = shares.find((share) => share.id === shareId) ?? (await load()).find((share) => share.id === shareId)
      if (!current) throw new Error('[internal] share not found')
      const change = await mutate<ShareChangeResult>('PUT', { id: shareId, access: level, updatedAt: current.updatedAt }, current.updatedAt)
      setExisting(null)
      setGranteeId('')
      flash(t('access_scopes.recordShares.updated', 'Share updated.'), 'success')
      await afterChange(change)
    } catch (error) {
      reportFailure(error, t('access_scopes.recordShares.errors.update', 'Could not change the share.'), level)
    } finally {
      setIsSaving(false)
    }
  }, [afterChange, load, mutate, reportFailure, shares, t])

  const revoke = React.useCallback(async (share: AccessScopeRecordShareItem) => {
    const confirmed = await confirm({
      title: t('access_scopes.recordShares.revokeConfirm.title', 'Revoke share?'),
      text: t('access_scopes.recordShares.revokeConfirm.text', 'Remove access for {grantee}?', {
        grantee: granteeLabel(share.granteeKind, share.granteeId),
      }),
      variant: 'destructive',
    })
    if (!confirmed) return
    setIsSaving(true)
    setInlineError(null)
    try {
      await mutate('DELETE', { id: share.id, updatedAt: share.updatedAt }, share.updatedAt)
      flash(t('access_scopes.recordShares.revoked', 'Share revoked.'), 'success')
      setResult(null)
      setGranteeCheck(null)
      await load()
    } catch (error) {
      reportFailure(error, t('access_scopes.recordShares.errors.revoke', 'Could not revoke the share.'), share.access)
    } finally {
      setIsSaving(false)
    }
  }, [confirm, granteeLabel, load, mutate, reportFailure, t])

  const checkMessage = (check: GranteeAccessCheck): { status: 'success' | 'warning'; text: string } => {
    if (check.status === 'allowed') {
      return { status: 'success', text: t('access_scopes.recordShares.check.allowed', 'The user can now open this record.') }
    }
    if (check.status === 'restricted') {
      return { status: 'warning', text: t('access_scopes.recordShares.check.restricted', 'The share is saved, but restrictions on the user\'s access may still hide this record. Check the effective access page.') }
    }
    if (check.layer === 'feature') {
      return { status: 'warning', text: t('access_scopes.recordShares.check.feature', 'The share is saved, but the user has no permission to view this record type, so the share has no effect yet.') }
    }
    if (check.layer === 'companies') {
      return { status: 'warning', text: t('access_scopes.recordShares.check.companies', 'The share is saved, but the user has no access to the company of this record, so the share has no effect yet.') }
    }
    return { status: 'warning', text: t('access_scopes.recordShares.check.relationship', 'The share is saved, but the user still cannot open this record.') }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => { if (!isSaving) onOpenChange(next) }}>
      <DialogContent
        className="sm:max-w-xl"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            void submit()
          }
        }}
        data-testid="access-scopes-record-share-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {recordLabel
              ? t('access_scopes.recordShares.titleNamed', 'Share "{record}"', { record: recordLabel })
              : t('access_scopes.recordShares.title', 'Share record')}
          </DialogTitle>
          <DialogDescription>
            {t('access_scopes.recordShares.description', 'A share lets a user, team or role see or edit this one record. They still need permission for this record type in its company, and restrictions still apply.')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {canShare ? (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault()
                void submit()
              }}
            >
              <div className="space-y-1">
                <Label>{t('access_scopes.recordShares.granteeKind', 'Share with')}</Label>
                <SegmentedControl
                  size="sm"
                  value={granteeKind}
                  onValueChange={(next) => {
                    const kind = SHARE_GRANTEE_KINDS.find((candidate) => candidate === next) ?? 'user'
                    setGranteeKind(kind)
                    setGranteeId('')
                  }}
                  disabled={isSaving}
                  aria-label={t('access_scopes.recordShares.granteeKind', 'Share with')}
                >
                  {SHARE_GRANTEE_KINDS.map((kind) => (
                    <SegmentedControlItem key={kind} value={kind} data-testid={`record-share-kind-${kind}`}>{kindLabel(kind)}</SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>
              <div className="space-y-1" data-testid="record-share-grantee">
                <LookupSinglePicker
                  key={granteeKind}
                  source={shareLookupSources[granteeKind]}
                  value={granteeId}
                  onChange={(next) => {
                    setGranteeId(next)
                    setExisting(null)
                    setInlineError(null)
                  }}
                  placeholder={granteeKind === 'team'
                    ? t('access_scopes.recordShares.searchTeam', 'Search teams')
                    : granteeKind === 'role'
                      ? t('access_scopes.recordShares.searchRole', 'Search roles')
                      : t('access_scopes.recordShares.searchUser', 'Search users')}
                  disabled={isSaving}
                />
              </div>
              <div className="space-y-1">
                <Label>{t('access_scopes.recordShares.levelLabel', 'Access')}</Label>
                <SegmentedControl
                  size="sm"
                  value={access}
                  onValueChange={(next) => setAccess(next === 'edit' ? 'edit' : 'read')}
                  disabled={isSaving}
                  aria-label={t('access_scopes.recordShares.levelLabel', 'Access')}
                >
                  <SegmentedControlItem value="read" data-testid="record-share-level-read">{levelLabel('read')}</SegmentedControlItem>
                  <SegmentedControlItem value="edit" data-testid="record-share-level-edit">{levelLabel('edit')}</SegmentedControlItem>
                </SegmentedControl>
              </div>
              {inlineError ? (
                <Alert status="error" data-testid="record-share-error">
                  <AlertDescription>
                    <span>{inlineError}</span>
                    {existing ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="ml-2"
                        onClick={() => void changeLevel(existing.shareId, existing.access)}
                        disabled={isSaving}
                        data-testid="record-share-update-existing"
                      >
                        {t('access_scopes.recordShares.updateExisting', 'Change it to "{level}"', { level: levelLabel(existing.access) })}
                      </Button>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}
            </form>
          ) : (
            <p className="text-sm text-muted-foreground" data-testid="record-share-read-only">
              {t('access_scopes.recordShares.readOnly', 'You can see who this record is shared with, but you cannot change it.')}
            </p>
          )}
          {result ? (
            <div className="space-y-2" data-testid="record-share-result">
              {result.effective ? null : (
                <Alert status="information" data-testid="record-share-not-effective">
                  <AlertDescription>
                    {t('access_scopes.recordShares.notEffective', 'Everyone who can view this record type already sees all records, so the share is saved but changes nothing until record visibility is restricted.')}
                  </AlertDescription>
                </Alert>
              )}
              {result.effective && result.granteeKind !== 'user' ? (
                <p className="text-sm text-muted-foreground" data-testid="record-share-group-note">
                  {t('access_scopes.recordShares.groupNote', 'Members still need permission for this record type in its company, and restrictions still apply.')}
                </p>
              ) : null}
              {granteeCheck ? (
                <Alert status={checkMessage(granteeCheck).status} data-testid={`record-share-check-${granteeCheck.status}`}>
                  <AlertDescription>{checkMessage(granteeCheck).text}</AlertDescription>
                </Alert>
              ) : null}
            </div>
          ) : null}
          <div className="space-y-2">
            <p className="text-sm font-medium">{t('access_scopes.recordShares.currentTitle', 'Shared with')}</p>
            {isLoading ? (
              <LoadingMessage label={t('access_scopes.recordShares.loading', 'Loading shares…')} />
            ) : loadFailed ? (
              <ErrorMessage label={t('access_scopes.recordShares.errors.load', 'Could not load the shares of this record.')} />
            ) : shares.length === 0 ? (
              <div data-testid="record-share-empty">
                <EmptyState size="sm" title={t('access_scopes.recordShares.empty', 'This record is not shared with anyone.')} />
              </div>
            ) : (
              <ul className="divide-y divide-border" data-testid="record-share-list">
                {shares.map((share) => (
                  <li key={share.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2" data-testid="record-share-item">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge variant="neutral">{kindLabel(share.granteeKind)}</StatusBadge>
                      <span className="text-sm">{granteeLabel(share.granteeKind, share.granteeId)}</span>
                      {share.source === 'integration' ? (
                        <StatusBadge variant="info">{t('access_scopes.recordShares.source.integration', 'Integration')}</StatusBadge>
                      ) : null}
                    </div>
                    {canShare ? (
                      <div className="flex items-center gap-2">
                        <SegmentedControl
                          size="sm"
                          value={share.access}
                          onValueChange={(next) => {
                            const level: ShareAccess = next === 'edit' ? 'edit' : 'read'
                            if (level !== share.access) void changeLevel(share.id, level)
                          }}
                          disabled={isSaving}
                          aria-label={t('access_scopes.recordShares.levelLabel', 'Access')}
                        >
                          <SegmentedControlItem value="read" data-testid={`record-share-item-read-${share.id}`}>{levelLabel('read')}</SegmentedControlItem>
                          <SegmentedControlItem value="edit" data-testid={`record-share-item-edit-${share.id}`}>{levelLabel('edit')}</SegmentedControlItem>
                        </SegmentedControl>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => void revoke(share)}
                          disabled={isSaving}
                          data-testid={`record-share-revoke-${share.id}`}
                        >
                          {t('access_scopes.recordShares.revoke', 'Revoke')}
                        </Button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <StatusBadge variant={share.access === 'edit' ? 'info' : 'neutral'}>{levelLabel(share.access)}</StatusBadge>
                        {currentUserId && share.granteeKind === 'user' && share.granteeId === currentUserId ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => void revoke(share)}
                            disabled={isSaving}
                            data-testid={`record-share-revoke-${share.id}`}
                          >
                            {t('access_scopes.recordShares.revoke', 'Revoke')}
                          </Button>
                        ) : null}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={isSaving} data-testid="record-share-close">
            {t('access_scopes.recordShares.close', 'Close')}
          </Button>
          {canShare ? (
            <Button type="button" onClick={() => void submit()} disabled={!granteeId || isSaving} data-testid="record-share-submit">
              {t('access_scopes.recordShares.submit', 'Share')}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
      </Dialog>
      {ConfirmDialogElement}
    </>
  )
}

export default RecordShareDialog
